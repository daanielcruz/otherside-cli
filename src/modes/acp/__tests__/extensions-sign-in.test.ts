import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type FixtureAuthorizationServer,
  startAuthorizationServer,
} from "@/kernel/mcp/__tests__/authorization-server.fixture.ts";
import {
  type LoopbackMcpServer,
  startLoopbackMcpServer,
} from "@/kernel/mcp/__tests__/loopback-server.fixture.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const ELEVEN_MINUTES = 11 * 60 * 1000;

interface SignInScene {
  peer: ProtocolPeer;
  auth: FixtureAuthorizationServer;
  server: LoopbackMcpServer;
  rowId: string;
}

const stops: Array<() => Promise<void>> = [];

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function rows(list: Frame): Frame[] {
  return Array.isArray(list.rows) ? list.rows.filter(isRecord) : [];
}

function operationFrame(peer: ProtocolPeer, id: unknown, status: string): Promise<Frame> {
  return peer
    .wait(
      (frame) =>
        frame.method === "_otherside/ext_operation_changed" &&
        isRecord(frame.params) &&
        isRecord(frame.params.operation) &&
        frame.params.operation.id === id &&
        frame.params.operation.status === status,
    )
    .then((frame) => (frame.params as { operation: Frame }).operation);
}

async function row(peer: ProtocolPeer, id: string): Promise<Frame> {
  const listed = await peer.result("_otherside/ext_list", { area: "mcp" });
  const found = rows(listed).find((candidate) => candidate.id === id);
  if (!found) throw new Error("Missing row");
  return found;
}

/**
 * A remote server behind the fixture authorization server, checked once so it reads "Needs sign-in"
 * unless `checked` is false.
 */
async function sceneNeedingSignIn(checked = true): Promise<SignInScene> {
  const auth = startAuthorizationServer();
  const server = startLoopbackMcpServer({
    signIn: { token: auth.accessToken, resourceMetadataUrl: auth.resourceMetadataUrl },
  });
  auth.protect(server.url);
  stops.push(
    () => auth.stop(),
    () => server.stop(),
  );
  const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_MCP_SIGN_IN_FIXTURE: "1" });
  writeJson(join(peer.root, "config", "mcp.json"), {
    mcpServers: { docs: { type: "http", url: server.url } },
  });
  await peer.initialize();
  const [listed] = rows(await peer.result("_otherside/ext_list", { area: "mcp" }));
  const rowId = String(listed?.id);
  if (!checked) return { peer, auth, server, rowId };
  const started = await peer.result("_otherside/ext_action", {
    area: "mcp",
    action: "check",
    id: rowId,
  });
  await operationFrame(peer, (started.operation as Frame).id, "succeeded");
  expect((await row(peer, rowId)).state).toMatchObject({ label: "Needs sign-in" });
  return { peer, auth, server, rowId };
}

/** Confirms `sign_in` and returns the operation once it waits on the browser. */
async function startSignIn(scene: SignInScene, firstStep?: string): Promise<Frame> {
  const request = { area: "mcp", action: "sign_in", id: scene.rowId };
  const asked = await scene.peer.result("_otherside/ext_action", request);
  expect(asked.outcome).toBe("confirm");
  const token = (asked.confirmation as Frame).token;
  const started = await scene.peer.result("_otherside/ext_action", { ...request, confirm: token });
  expect(started).toMatchObject({
    outcome: "started",
    operation: { action: "sign_in", title: "Signing in to docs", status: "running" },
  });
  if (firstStep) expect((started.operation as Frame).step).toBe(firstStep);
  return operationFrame(scene.peer, (started.operation as Frame).id, "waiting");
}

/** Follows the sign-in address to the authorization server, as a browser would, up to its redirect. */
async function redirectAddress(waiting: Frame): Promise<string> {
  const wait = waiting.wait as Frame;
  const response = await fetch(String(wait.url), { redirect: "manual" });
  return response.headers.get("Location") ?? "";
}

function storedSignIn(peer: ProtocolPeer): string {
  const path = join(peer.root, "config", "credentials.json");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function expectNoBrowserAndNoSecret(scene: SignInScene): void {
  expect(scene.peer.providerRequests.map((request) => request.operation)).not.toContain(
    "browser-open",
  );
  const wire = scene.peer.wireFrames.join("\n");
  for (const secret of [
    scene.auth.accessToken,
    scene.auth.refreshToken,
    scene.auth.clientSecret,
    scene.auth.code,
  ])
    expect(wire).not.toContain(secret);
}

describe("ACP MCP sign-in", () => {
  afterEach(async () => {
    await closeProtocolPeers();
    for (const stop of stops.splice(0)) await stop();
  });

  test("the redirect reaching the agent's listener signs in, then the server connects", async () => {
    const scene = await sceneNeedingSignIn();
    const request = { area: "mcp", action: "sign_in", id: scene.rowId };
    const asked = await scene.peer.result("_otherside/ext_action", request);
    expect(asked.confirmation).toMatchObject({
      title: 'Sign in to "docs"?',
      effect: "execute",
      runs: [
        { kind: "address", label: "Opens this address in your browser", text: scene.server.url },
      ],
      warnings: ["The agent will be able to act with that account through this server's tools."],
      confirmLabel: "Sign in",
      danger: false,
    });
    const started = await scene.peer.result("_otherside/ext_action", {
      ...request,
      confirm: (asked.confirmation as Frame).token,
    });
    const waiting = await operationFrame(scene.peer, (started.operation as Frame).id, "waiting");
    expect(waiting.wait).toMatchObject({ kind: "browser", supportsPaste: true });
    expect(String((waiting.wait as Frame).url)).toStartWith(`${scene.auth.issuer}/authorize?`);
    expect(waiting.cancellable).toBe(true);

    const landed = await fetch(await redirectAddress(waiting));
    expect(landed.status).toBe(200);
    const final = await operationFrame(scene.peer, waiting.id, "succeeded");
    expect(final).toMatchObject({ message: "Signed in to docs.", reload: true });
    const signedIn = await row(scene.peer, scene.rowId);
    expect(signedIn.state).toMatchObject({ tone: "ok", label: "Connected" });
    expect(signedIn.tags).toEqual(["http", "1 tool", "signed in"]);
    expect((signedIn.actions as Frame[]).map((action) => action.label)).toContain("Sign in again");
    expect(storedSignIn(scene.peer)).toContain(scene.auth.accessToken);
    expectNoBrowserAndNoSecret(scene);
  });

  test("a pasted redirect signs in, and a wrong paste is refused while the sign-in waits", async () => {
    const scene = await sceneNeedingSignIn();
    const waiting = await startSignIn(scene);
    const redirect = await redirectAddress(waiting);
    for (const input of ["fixture-authorization-code-0000", "https://example.test/oauth/callback"])
      expect(
        (
          await scene.peer.request("_otherside/ext_operation_submit", {
            operationId: waiting.id,
            input,
          })
        ).error,
      ).toEqual({
        code: -32602,
        message: "Paste the full address your browser ended on.",
        data: { reason: "field", field: "input" },
      });
    const operations = await scene.peer.result("_otherside/ext_operations", {});
    expect(
      (operations.operations as Frame[]).find((operation) => operation.id === waiting.id),
    ).toMatchObject({ status: "waiting", wait: waiting.wait });

    expect(
      await scene.peer.result("_otherside/ext_operation_submit", {
        operationId: waiting.id,
        input: redirect,
      }),
    ).toEqual({});
    await operationFrame(scene.peer, waiting.id, "succeeded");
    expect((await row(scene.peer, scene.rowId)).tags).toContain("signed in");
    expectNoBrowserAndNoSecret(scene);
  });

  test("a paste after the deadline finds the sign-in expired and its listener closed", async () => {
    const scene = await sceneNeedingSignIn();
    const waiting = await startSignIn(scene);
    const redirect = await redirectAddress(waiting);
    scene.peer.child.send({ kind: "advance-clock", ms: ELEVEN_MINUTES });
    await scene.peer.wait(() =>
      scene.peer.providerRequests.some((request) => request.operation === "clock-advanced"),
    );
    expect(
      (
        await scene.peer.request("_otherside/ext_operation_submit", {
          operationId: waiting.id,
          input: redirect,
        })
      ).error,
    ).toEqual({
      code: -32602,
      message: "This operation is not waiting for input.",
      data: { reason: "not_waiting" },
    });
    const expired = await operationFrame(scene.peer, waiting.id, "expired");
    expect(expired.wait).toBeUndefined();
    expect(
      await fetch(redirect).then(
        () => "answered",
        () => "closed",
      ),
    ).toBe("closed");
    expect(storedSignIn(scene.peer)).not.toContain(scene.auth.accessToken);
    expectNoBrowserAndNoSecret(scene);
  });

  test("cancelling a waiting sign-in closes its listener and stores no sign-in", async () => {
    const scene = await sceneNeedingSignIn();
    const waiting = await startSignIn(scene);
    const redirect = await redirectAddress(waiting);
    expect(
      await scene.peer.result("_otherside/ext_operation_cancel", { operationId: waiting.id }),
    ).toEqual({});
    await operationFrame(scene.peer, waiting.id, "cancelled");
    expect(
      await fetch(redirect).then(
        () => "answered",
        () => "closed",
      ),
    ).toBe("closed");
    expect(scene.auth.tokenRequests).toHaveLength(0);
    expect(storedSignIn(scene.peer)).not.toContain(scene.auth.accessToken);
    expect((await row(scene.peer, scene.rowId)).tags).not.toContain("signed in");
    expectNoBrowserAndNoSecret(scene);
  });

  test("a server not checked on this connection is checked first, after a sign-out and after a restart", async () => {
    const scene = await sceneNeedingSignIn(false);
    expect((await row(scene.peer, scene.rowId)).state).toMatchObject({ label: "Not checked" });
    const first = await startSignIn(scene, "Checking docs…");
    await fetch(await redirectAddress(first));
    await operationFrame(scene.peer, first.id, "succeeded");

    const signOut = { area: "mcp", action: "sign_out", id: scene.rowId };
    const asked = await scene.peer.result("_otherside/ext_action", signOut);
    await scene.peer.result("_otherside/ext_action", {
      ...signOut,
      confirm: (asked.confirmation as Frame).token,
    });
    expect((await row(scene.peer, scene.rowId)).state).toMatchObject({ label: "Not checked" });
    const again = await startSignIn(scene, "Checking docs…");
    await fetch(await redirectAddress(again));
    await operationFrame(scene.peer, again.id, "succeeded");
    expectNoBrowserAndNoSecret(scene);

    const askedAgain = await scene.peer.result("_otherside/ext_action", signOut);
    await scene.peer.result("_otherside/ext_action", {
      ...signOut,
      confirm: (askedAgain.confirmation as Frame).token,
    });
    await scene.peer.close(true);
    const restarted = new ProtocolPeer(
      {},
      { OTHERSIDE_ACP_MCP_SIGN_IN_FIXTURE: "1" },
      scene.peer.root,
    );
    await restarted.initialize();
    const fresh = { ...scene, peer: restarted };
    const afterRestart = await startSignIn(fresh, "Checking docs…");
    await fetch(await redirectAddress(afterRestart));
    await operationFrame(restarted, afterRestart.id, "succeeded");
    expect((await row(restarted, scene.rowId)).tags).toEqual(["http", "1 tool", "signed in"]);
    expectNoBrowserAndNoSecret(fresh);
  });

  test("signing in again after a restart, while the stored sign-in still works, asks the server signed out", async () => {
    const scene = await sceneNeedingSignIn(false);
    const first = await startSignIn(scene, "Checking docs…");
    await fetch(await redirectAddress(first));
    await operationFrame(scene.peer, first.id, "succeeded");
    await scene.peer.close(true);

    const restart = async (): Promise<SignInScene> => {
      const peer = new ProtocolPeer(
        {},
        { OTHERSIDE_ACP_MCP_SIGN_IN_FIXTURE: "1" },
        scene.peer.root,
      );
      await peer.initialize();
      return { ...scene, peer };
    };
    const cancelled = await restart();
    expect((await row(cancelled.peer, scene.rowId)).tags).toEqual(["http", "signed in"]);
    const refusedBefore = scene.server.refusals();
    const waiting = await startSignIn(cancelled, "Checking docs…");
    expect(scene.server.refusals()).toBe(refusedBefore + 1);
    await cancelled.peer.result("_otherside/ext_operation_cancel", { operationId: waiting.id });
    await operationFrame(cancelled.peer, waiting.id, "cancelled");
    expect(scene.auth.tokenRequests).toHaveLength(1);
    const check = await cancelled.peer.result("_otherside/ext_action", {
      area: "mcp",
      action: "check",
      id: scene.rowId,
    });
    await operationFrame(cancelled.peer, (check.operation as Frame).id, "succeeded");
    expect(await row(cancelled.peer, scene.rowId)).toMatchObject({
      state: { label: "Connected" },
      tags: ["http", "1 tool", "signed in"],
    });
    expectNoBrowserAndNoSecret(cancelled);
    await cancelled.peer.close(true);

    const again = await restart();
    const signingIn = await startSignIn(again, "Checking docs…");
    await fetch(await redirectAddress(signingIn));
    expect(await operationFrame(again.peer, signingIn.id, "succeeded")).toMatchObject({
      message: "Signed in to docs.",
    });
    expect(scene.auth.tokenRequests).toHaveLength(2);
    expect((await row(again.peer, scene.rowId)).tags).toEqual(["http", "1 tool", "signed in"]);
    expectNoBrowserAndNoSecret(again);
  });

  test("signing out is confirmed as destructive, revokes the sign-in and forgets it here", async () => {
    const scene = await sceneNeedingSignIn();
    const waiting = await startSignIn(scene);
    await fetch(await redirectAddress(waiting));
    await operationFrame(scene.peer, waiting.id, "succeeded");

    const request = { area: "mcp", action: "sign_out", id: scene.rowId };
    const asked = await scene.peer.result("_otherside/ext_action", request);
    expect(asked.confirmation).toMatchObject({
      title: 'Sign out of "docs"?',
      effect: "change",
      runs: [],
      confirmLabel: "Sign out",
      danger: true,
    });
    const done = await scene.peer.result("_otherside/ext_action", {
      ...request,
      confirm: (asked.confirmation as Frame).token,
    });
    expect(done).toEqual({
      outcome: "done",
      message: "Signed out of docs on the server and removed its authentication here.",
      reload: true,
    });
    expect(scene.auth.revocations.map((form) => form.get("token_type_hint"))).toEqual([
      "refresh_token",
      "access_token",
    ]);
    expect(storedSignIn(scene.peer)).not.toContain(scene.auth.accessToken);
    const detail = await scene.peer.result("_otherside/ext_detail", {
      area: "mcp",
      id: scene.rowId,
    });
    expect((detail.detail as Frame).signIn).toEqual({
      state: "signed_out",
      label: "Not signed in",
    });
    expect((detail.row as Frame).tags).toEqual(["http"]);
    expect(((detail.row as Frame).actions as Frame[]).map((action) => action.id)).not.toContain(
      "sign_out",
    );
    expectNoBrowserAndNoSecret(scene);
  });
});
