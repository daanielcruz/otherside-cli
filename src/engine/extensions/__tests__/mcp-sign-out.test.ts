import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ExtActionReply, ExtensionConnection } from "@/engine/extensions/index.ts";
import {
  type FixtureAuthorizationServer,
  startAuthorizationServer,
} from "@/kernel/mcp/__tests__/authorization-server.fixture.ts";
import { startLoopbackMcpServer } from "@/kernel/mcp/__tests__/loopback-server.fixture.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import { loadOAuthToken, patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  type RecordingPort,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

const SERVER_URL = "https://docs.example.test/mcp";

let scratch: ExtensionScratch;
let connection: ExtensionConnection;
let port: RecordingPort;
let auth: FixtureAuthorizationServer;

beforeEach(() => {
  scratch = new ExtensionScratch();
  ({ connection, port } = testConnection());
  auth = startAuthorizationServer();
  writeJson(join(scratch.config, "mcp.json"), {
    mcpServers: { docs: { type: "http", url: SERVER_URL } },
  });
});

afterEach(async () => {
  await closeTestConnections();
  await closeAllClients();
  await auth.stop();
  scratch.restore();
});

async function signedIn(): Promise<string> {
  await patchOAuthRecord(
    "docs",
    {
      client: { clientId: "fixture-registered-client" },
      token: {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        tokenType: "Bearer",
        obtainedAt: Date.now(),
      },
      discovery: {
        tokenEndpoint: `${auth.issuer}/token`,
        authorizationEndpoint: `${auth.issuer}/authorize`,
        revocationEndpoint: `${auth.issuer}/revoke`,
        resource: SERVER_URL,
      },
    },
    SERVER_URL,
  );
  const [row] = (await connection.list({ area: "mcp" })).rows;
  expect(row?.tags).toEqual(["http", "signed in"]);
  expect(row?.actions.map((action) => action.label)).toEqual([
    "Sign in again",
    "Check connection",
    "Sign out",
    "Edit…",
    "Remove…",
    "Show in file",
  ]);
  return row!.id;
}

async function signOut(id: string): Promise<ExtActionReply> {
  const request = { area: "mcp", action: "sign_out", id };
  const { reply } = await connection.action(request);
  if (reply.outcome !== "confirm") throw new Error(`Expected a confirmation, got ${reply.outcome}`);
  return (await connection.action({ ...request, confirm: reply.confirmation.token })).reply;
}

describe("signing out of an MCP server", () => {
  test.each([
    ["revoked", "Signed out of docs on the server and removed its authentication here."],
    ["local", "Authentication cleared for docs."],
    [
      "revocation-failed",
      "Authentication for docs removed from this computer, but signing out on the server failed.",
    ],
  ] as const)("a %s sign-out says where it took effect and forgets the sign-in", async (outcome, message) => {
    auth.refuseRevocation(outcome === "revocation-failed");
    const id = await signedIn();
    if (outcome === "local")
      await patchOAuthRecord(
        "docs",
        {
          discovery: {
            tokenEndpoint: `${auth.issuer}/token`,
            authorizationEndpoint: `${auth.issuer}/authorize`,
            resource: SERVER_URL,
          },
        },
        SERVER_URL,
      );
    expect(await signOut(id)).toEqual({ outcome: "done", message, reload: true });
    expect(loadOAuthToken("docs", SERVER_URL)).toBeNull();
    expect(auth.revocations.length > 0).toBe(outcome !== "local");
    const [row] = (await connection.list({ area: "mcp" })).rows;
    expect(row?.tags).toEqual(["http"]);
    expect(row?.actions.map((action) => action.id)).not.toContain("sign_out");
  });

  test("signing in to a server never checked, that cannot be reached, ends with the check's reason", async () => {
    writeJson(join(scratch.config, "mcp.json"), {
      mcpServers: { docs: { type: "http", url: "http://127.0.0.1:9/mcp" } },
    });
    const [row] = (await connection.list({ area: "mcp" })).rows;
    const request = { area: "mcp", action: "sign_in", id: row!.id };
    const { reply } = await connection.action(request);
    if (reply.outcome !== "confirm")
      throw new Error(`Expected a confirmation, got ${reply.outcome}`);
    const started = await connection.action({ ...request, confirm: reply.confirmation.token });
    expect(started.reply).toMatchObject({ operation: { step: "Checking docs…" } });
    started.afterReply?.();
    if (started.reply.outcome !== "started") throw new Error("Expected an operation");
    const final = await port.finished(started.reply.operation.id);
    const [checked] = (await connection.list({ area: "mcp" })).rows;
    expect(checked?.state.label).toBe("Failed");
    expect(final).toMatchObject({ status: "failed", message: checked?.state.detail });
    expect(port.operations.some((operation) => operation.status === "waiting")).toBe(false);
  });

  test("signing in to a server that answers without a sign-in says there is nothing to sign in to", async () => {
    const server = startLoopbackMcpServer();
    try {
      writeJson(join(scratch.config, "mcp.json"), {
        mcpServers: { docs: { type: "http", url: server.url } },
      });
      const [row] = (await connection.list({ area: "mcp" })).rows;
      const request = { area: "mcp", action: "sign_in", id: row!.id };
      const { reply } = await connection.action(request);
      if (reply.outcome !== "confirm")
        throw new Error(`Expected a confirmation, got ${reply.outcome}`);
      const started = await connection.action({ ...request, confirm: reply.confirmation.token });
      started.afterReply?.();
      if (started.reply.outcome !== "started") throw new Error("Expected an operation");
      expect(await port.finished(started.reply.operation.id)).toMatchObject({
        status: "failed",
        message: "docs answers without a sign-in, so there is nothing to sign in to.",
      });
      expect(port.operations.some((operation) => operation.status === "waiting")).toBe(false);
    } finally {
      await closeAllClients();
      await server.stop();
    }
  });

  test("a server that carries its own Authorization header offers no sign-in", async () => {
    writeJson(join(scratch.config, "mcp.json"), {
      mcpServers: {
        docs: { type: "http", url: SERVER_URL, headers: { Authorization: "${DOCS_KEY}" } },
      },
    });
    const [row] = (await connection.list({ area: "mcp" })).rows;
    expect(row?.actions.map((action) => action.id)).toEqual([
      "check",
      "edit",
      "remove",
      "open_file",
    ]);
    await expect(
      connection.action({ area: "mcp", action: "sign_in", id: row!.id }),
    ).rejects.toMatchObject({ reason: "not_available" });
  });
});
