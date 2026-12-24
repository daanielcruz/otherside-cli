import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const STANDARD_KEY = "test-api-key";
const ENTRY_KEY = "fixture-extra-key-31415";
const RENEWED_KEY = "fixture-extra-key-27182";
const BEDROCK_KEY = "fixture-extra-bedrock-16180";
const accountEnvironment = { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1", OTHERSIDE_USE_BEDROCK: undefined };
const repo = resolve(import.meta.dir, "../../../..");
const holders: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill();
    await holder.exited;
  }
  await closeProtocolPeers();
});

function providerMeta(catalog: unknown, provider: string): Frame {
  const groups = isRecord(catalog) && Array.isArray(catalog.models) ? catalog.models : [];
  for (const group of groups) {
    const meta =
      isRecord(group) && isRecord(group._meta) ? group._meta["otherside/provider"] : undefined;
    if (isRecord(meta) && meta.id === provider) return meta;
  }
  throw new Error(`Missing provider ${provider}`);
}

function extraSignIns(catalog: unknown, provider = "anthropic"): Frame {
  const listed = providerMeta(catalog, provider).extraSignIns;
  if (!isRecord(listed)) throw new Error("Missing extra sign-ins");
  return listed;
}

function credentials(peer: ProtocolPeer): Frame {
  const bundle: unknown = JSON.parse(
    readFileSync(join(peer.root, "config/credentials.json"), "utf8"),
  );
  if (!isRecord(bundle)) throw new Error("Missing credentials");
  return bundle;
}

function storedEntries(peer: ProtocolPeer): Record<string, Frame> {
  const all = credentials(peer).extraSignIns;
  const anthropic = isRecord(all) ? all.anthropic : undefined;
  return isRecord(anthropic) && isRecord(anthropic.entries)
    ? (anthropic.entries as Record<string, Frame>)
    : {};
}

/** Starts a sign-in, submits its form and returns the closing notification. */
async function signIn(peer: ProtocolPeer, start: Frame, fields: Frame): Promise<Frame> {
  const started = await peer.result("_otherside/sign_in", { provider: "anthropic", ...start });
  await peer.result("_otherside/sign_in_submit", { flowId: started.flowId, fields });
  const closing = await peer.wait(
    (frame) =>
      frame.method === "_otherside/sign_in_changed" &&
      isRecord(frame.params) &&
      frame.params.flowId === started.flowId &&
      frame.params.status !== "verification_required",
  );
  if (!isRecord(closing.params)) throw new Error("Missing notification");
  return closing.params;
}

async function catalogAfter(peer: ProtocolPeer, reply: Frame, accept: (f: Frame) => boolean) {
  return peer.wait((frame) => {
    if (frame.method !== "_otherside/catalog_changed") return false;
    if (peer.frames.indexOf(frame) < peer.frames.indexOf(reply)) return false;
    return accept(extraSignIns(frame.params));
  });
}

async function holdSession(peer: ProtocolPeer, sessionId: string, signIns: Frame): Promise<void> {
  const holder = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "sign-in-holder-fixture.ts"),
      sessionId,
      JSON.stringify(signIns),
    ],
    {
      cwd: repo,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        HOME: peer.root,
        OTHERSIDE_CONFIG_DIR: join(peer.root, "config"),
        OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(peer.root, "sessions"),
      },
    },
  );
  holders.push(holder);
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(value).trim()).toBe("claimed");
}

describe("ACP extra sign-ins", () => {
  test("adds, refuses a stored account, renames, renews and removes an extra sign-in", async () => {
    const peer = new ProtocolPeer({}, accountEnvironment);
    const initialized = await peer.initialize(2);
    expect(initialized.capabilities).toMatchObject({ _meta: { "otherside/extraSignIns": true } });

    const empty = extraSignIns(await peer.result("_otherside/catalog"));
    expect(empty).toEqual({
      standardLabel: "Standard",
      removedLabel: "Removed sign-in",
      entries: [],
      canAdd: true,
      addMethods: ["oauth", "api_key", "bedrock_sso", "bedrock_api_key", "bedrock_access_key"],
    });
    expect(extraSignIns(await peer.result("_otherside/catalog"), "openai")).toMatchObject({
      entries: [],
      canAdd: false,
      addRefusal: "Extra sign-ins of OpenAI Custom are not available yet.",
    });

    const standardBefore = credentials(peer).anthropic;
    const added = await signIn(
      peer,
      { method: "api_key", extra: "add", label: "Work" },
      { apiKey: ENTRY_KEY },
    );
    expect(added).toMatchObject({
      status: "succeeded",
      extra: { id: "x1", number: 2, label: "Work" },
    });
    expect(credentials(peer).anthropic).toEqual(standardBefore);
    expect(storedEntries(peer).x1).toMatchObject({
      kind: "api_key",
      label: "Work",
      credential: { apiKey: ENTRY_KEY },
      install: { deviceId: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });

    const again = await signIn(peer, { method: "api_key", extra: "add" }, { apiKey: ENTRY_KEY });
    expect(again).toMatchObject({ status: "failed", reason: "already_stored" });
    expect(again).not.toHaveProperty("extra");
    const standard = await signIn(
      peer,
      { method: "api_key", extra: "add" },
      { apiKey: STANDARD_KEY },
    );
    expect(standard).toMatchObject({ status: "failed", reason: "already_stored" });
    expect(Object.keys(storedEntries(peer))).toEqual(["x1"]);

    const bedrock = await signIn(
      peer,
      { method: "bedrock_api_key", extra: "add" },
      { apiKey: BEDROCK_KEY, region: "us-west-2" },
    );
    expect(bedrock).toMatchObject({
      status: "succeeded",
      extra: { id: "x2", number: 3, label: "Amazon Bedrock 3" },
    });
    expect(credentials(peer).anthropicSignIn).toBeUndefined();
    expect(credentials(peer).anthropicBedrock).toBeUndefined();

    const listed = extraSignIns(await peer.result("_otherside/catalog"));
    const standardModels = (await peer.result("_otherside/catalog")).models;
    const anthropicModels = Array.isArray(standardModels)
      ? standardModels
          .filter((group) => isRecord(group) && group.groupId === "anthropic")
          .flatMap((group) =>
            isRecord(group) && Array.isArray(group.options) ? group.options : [],
          )
          .map((option) => (isRecord(option) ? option.value : null))
      : [];
    expect(anthropicModels.length).toBeGreaterThan(0);
    expect(listed.entries).toEqual([
      {
        id: "x1",
        number: 2,
        ownLabel: true,
        models: anthropicModels,
        label: "Work",
        kind: "api_key",
        kindLabel: "API key",
        identity: "key ending 1415",
        usable: true,
        sessions: 0,
      },
      {
        id: "x2",
        number: 3,
        ownLabel: false,
        models: expect.any(Array),
        label: "Amazon Bedrock 3",
        kind: "bedrock",
        kindLabel: "Amazon Bedrock",
        identity: expect.stringContaining("us-west-2"),
        usable: true,
        sessions: 0,
      },
    ]);

    const renamed = await peer.request("_otherside/sign_in_update", {
      provider: "anthropic",
      id: "x1",
      label: "Client",
    });
    expect(renamed).toMatchObject({ result: {} });
    await catalogAfter(peer, renamed, (listing) =>
      JSON.stringify(listing.entries).includes('"label":"Client"'),
    );
    const reset = await peer.request("_otherside/sign_in_update", {
      provider: "anthropic",
      id: "x1",
      label: null,
    });
    expect(reset).toMatchObject({ result: {} });
    await catalogAfter(peer, reset, (listing) =>
      JSON.stringify(listing.entries).includes('"label":"API key 2"'),
    );
    expect(
      await peer.request("_otherside/sign_in_update", {
        provider: "anthropic",
        id: "x1",
        label: "a\nb",
      }),
    ).toMatchObject({ error: { code: -32602, data: { reason: "label", field: "label" } } });

    const deviceId = storedEntries(peer).x1?.install;
    const renewed = await signIn(
      peer,
      { method: "api_key", extra: { renew: "x1" } },
      { apiKey: RENEWED_KEY },
    );
    expect(renewed).toMatchObject({
      status: "succeeded",
      extra: { id: "x1", number: 2, label: "API key 2" },
    });
    expect(storedEntries(peer).x1).toMatchObject({
      credential: { apiKey: RENEWED_KEY },
      install: deviceId,
    });

    const removed = await peer.request("_otherside/sign_out", { provider: "anthropic", id: "x2" });
    expect(removed).toMatchObject({ result: { sessions: 0 } });
    await catalogAfter(peer, removed, (listing) => !JSON.stringify(listing).includes('"x2"'));
    expect(Object.keys(storedEntries(peer))).toEqual(["x1"]);
    expect(credentials(peer).anthropic).toEqual(standardBefore);
    expect(
      await peer.request("_otherside/sign_out", { provider: "anthropic", id: "x2" }),
    ).toMatchObject({ error: { code: -32602, data: { reason: "not_stored" } } });

    const wire = peer.wireFrames.join("\n");
    for (const secret of [ENTRY_KEY, RENEWED_KEY, BEDROCK_KEY, STANDARD_KEY])
      expect(wire).not.toContain(secret);
    const install = storedEntries(peer).x1?.install;
    expect(isRecord(install) && typeof install.deviceId === "string").toBe(true);
    if (isRecord(install)) expect(wire).not.toContain(String(install.deviceId));
    expect(peer.providerRequests).toEqual([]);
  });

  test("refuses what the contract refuses, and a client without extra signs in as today", async () => {
    const peer = new ProtocolPeer({}, accountEnvironment);
    await peer.initialize(2);
    expect(
      await peer.request("_otherside/sign_in", {
        provider: "openai",
        method: "api_key",
        extra: "add",
      }),
    ).toMatchObject({
      error: {
        code: -32602,
        message: "Extra sign-ins of OpenAI Custom are not available yet.",
        data: { reason: "cannot_add" },
      },
    });
    expect(
      await peer.request("_otherside/sign_in", {
        provider: "anthropic",
        method: "api_key",
        extra: { renew: "x9" },
      }),
    ).toMatchObject({ error: { code: -32602, data: { reason: "not_stored" } } });
    expect(
      await peer.request("_otherside/sign_in", {
        provider: "anthropic",
        method: "api_key",
        extra: "add",
        label: "x".repeat(41),
      }),
    ).toMatchObject({ error: { code: -32602, data: { reason: "label", field: "label" } } });

    const today = await signIn(peer, { method: "api_key" }, { apiKey: ENTRY_KEY });
    expect(today).toEqual({
      flowId: expect.any(String),
      status: "succeeded",
      message: "Sign-in completed.",
    });
    expect(credentials(peer).anthropic).toEqual({ apiKey: ENTRY_KEY });
    expect(credentials(peer).extraSignIns).toBeUndefined();
  });

  test("counts the sessions another process opens on an entry when the client asks", async () => {
    const peer = new ProtocolPeer({}, accountEnvironment);
    await peer.initialize(2);
    await signIn(peer, { method: "api_key", extra: "add" }, { apiKey: ENTRY_KEY });
    const before = extraSignIns(await peer.result("_otherside/catalog"));
    expect(before.entries).toMatchObject([{ id: "x1", sessions: 0 }]);

    await holdSession(peer, "00000000-0000-4000-8000-00000000a001", { anthropic: "x1" });
    await holdSession(peer, "00000000-0000-4000-8000-00000000a002", {});
    const after = extraSignIns(await peer.result("_otherside/catalog"));
    expect(after.entries).toMatchObject([{ id: "x1", sessions: 1 }]);

    expect(
      await peer.request("_otherside/sign_out", { provider: "anthropic", id: "x1" }),
    ).toMatchObject({ result: { sessions: 1 } });
  });
});
