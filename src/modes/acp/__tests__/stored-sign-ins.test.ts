import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { anthropicStoredSignIns } from "@/engine/providers/anthropic/stored-sign-ins.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { credentialsPath, saveAnthropicSignIn, saveFor } from "@/kernel/storage/credentials.ts";
import { AcpAccounts } from "@/modes/acp/account.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const BEDROCK_KEY = "fixture-bedrock-key-48213";
const accountEnvironment = { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1", OTHERSIDE_USE_BEDROCK: undefined };

function providerMeta(catalog: unknown, provider: string): Frame {
  const groups = isRecord(catalog) && Array.isArray(catalog.models) ? catalog.models : [];
  for (const group of groups) {
    const meta =
      isRecord(group) && isRecord(group._meta) ? group._meta["otherside/provider"] : undefined;
    if (isRecord(meta) && meta.id === provider) return meta;
  }
  throw new Error(`Missing provider ${provider}`);
}

function storedSignIns(catalog: unknown): unknown {
  return providerMeta(catalog, "anthropic").storedSignIns;
}

function credentials(peer: ProtocolPeer): Frame {
  const bundle: unknown = JSON.parse(
    readFileSync(join(peer.root, "config/credentials.json"), "utf8"),
  );
  if (!isRecord(bundle)) throw new Error("Missing credentials");
  return bundle;
}

/** The labels the terminal's sign-in list shows for the peer's stored sign-ins. */
function terminalLabels(peer: ProtocolPeer): string[] {
  const configDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(peer.root, "config");
  try {
    return anthropicStoredSignIns().map((signIn) => signIn.label);
  } finally {
    restoreEnvVar("OTHERSIDE_CONFIG_DIR", configDir);
  }
}

async function signInToBedrock(peer: ProtocolPeer): Promise<void> {
  const started = await peer.result("_otherside/sign_in", {
    provider: "anthropic",
    method: "bedrock_api_key",
  });
  await peer.result("_otherside/sign_in_submit", {
    flowId: started.flowId,
    fields: { apiKey: BEDROCK_KEY, region: "us-west-2" },
  });
  await peer.wait(
    (frame) =>
      frame.method === "_otherside/sign_in_changed" &&
      isRecord(frame.params) &&
      frame.params.flowId === started.flowId &&
      frame.params.status === "succeeded",
  );
}

/** The first catalog notification after `reply` whose Anthropic sign-in in use is `id`. */
function catalogWithInUse(peer: ProtocolPeer, reply: Frame, id: string): Promise<Frame> {
  return peer.wait((frame) => {
    if (frame.method !== "_otherside/catalog_changed") return false;
    if (peer.frames.indexOf(frame) < peer.frames.indexOf(reply)) return false;
    const listed = storedSignIns(frame.params);
    return (
      Array.isArray(listed) &&
      listed.some((signIn) => isRecord(signIn) && signIn.id === id && signIn.inUse === true)
    );
  });
}

describe("ACP stored sign-in switch in process", () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  let root: string;
  let previousConfig: string | undefined;
  let previousOverride: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "acp-stored-sign-ins-"));
    previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
    previousOverride = process.env.OTHERSIDE_USE_BEDROCK;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    delete process.env.OTHERSIDE_USE_BEDROCK;
    requested.length = 0;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        requested.push(input instanceof Request ? input.url : String(input));
        throw new Error("No request is expected while switching sign-ins.");
      },
      { preconnect: originalFetch.preconnect },
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
    if (previousOverride !== undefined) process.env.OTHERSIDE_USE_BEDROCK = previousOverride;
    removeScratch(root);
  });

  test("sends nothing to any endpoint and writes only the selection", async () => {
    await saveFor("anthropic", { apiKey: "fixture-direct-key-0000" });
    await saveAnthropicSignIn({
      lane: "bedrock",
      credential: { apiKey: BEDROCK_KEY, region: "us-east-1" },
    });
    const before = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    const notified: string[] = [];
    const accounts = new AcpAccounts({
      notify: async (method) => {
        notified.push(method);
      },
      request: async () => ({}),
    });

    expect(await accounts.use({ provider: "anthropic", id: "api_key" })).toEqual({ result: {} });
    const { anthropicSignIn: _selection, ...unchanged } = before;
    expect(JSON.parse(readFileSync(credentialsPath(), "utf8"))).toEqual(unchanged);
    expect(await accounts.use({ provider: "anthropic", id: "bedrock" })).toEqual({ result: {} });
    expect(JSON.parse(readFileSync(credentialsPath(), "utf8"))).toEqual(before);
    expect(requested).toEqual([]);
    expect(notified).toEqual([]);
    await accounts.close();
  });
});

describe("ACP stored sign-ins", () => {
  afterEach(closeProtocolPeers);

  for (const version of [1, 2]) {
    test(`v${version} advertises stored sign-ins and lists them with the terminal's labels`, async () => {
      const peer = new ProtocolPeer({}, accountEnvironment);
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/storedSignIns": true } });

      expect(storedSignIns(await peer.result("_otherside/catalog"))).toEqual([
        { id: "api_key", label: "Anthropic API key", inUse: true },
      ]);
      expect(providerMeta(await peer.result("_otherside/catalog"), "kimi").storedSignIns).toEqual(
        [],
      );

      await signInToBedrock(peer);
      const listed = storedSignIns(await peer.result("_otherside/catalog"));
      const [direct, bedrock] = terminalLabels(peer);
      expect(listed).toEqual([
        { id: "api_key", label: direct, inUse: false },
        { id: "bedrock", label: bedrock, inUse: true },
      ]);
      expect(bedrock).toStartWith("Amazon Bedrock · API key ");
      expect(bedrock).toEndWith(" · us-west-2");
      expect(JSON.stringify(peer.frames)).not.toContain(BEDROCK_KEY);
    });
  }

  test("switches the sign-in in use, writes only the selection and publishes the catalog after", async () => {
    const peer = new ProtocolPeer({}, accountEnvironment);
    await peer.initialize(2);
    await signInToBedrock(peer);
    const before = credentials(peer);
    expect(before.anthropicSignIn).toBe("bedrock");

    const toDirect = await peer.request("_otherside/sign_in_use", {
      provider: "anthropic",
      id: "api_key",
    });
    expect(toDirect).toMatchObject({ result: {} });
    const published = await catalogWithInUse(peer, toDirect, "api_key");
    expect(storedSignIns(published.params)).toEqual([
      { id: "api_key", label: "Anthropic API key", inUse: true },
      { id: "bedrock", label: expect.stringContaining("Amazon Bedrock"), inUse: false },
    ]);
    expect(providerMeta(published.params, "anthropic").authStatus).toBe("authenticated");
    const { anthropicSignIn: _selection, ...unchanged } = before;
    expect(credentials(peer)).toEqual(unchanged);

    const toBedrock = await peer.request("_otherside/sign_in_use", {
      provider: "anthropic",
      id: "bedrock",
    });
    expect(toBedrock).toMatchObject({ result: {} });
    await catalogWithInUse(peer, toBedrock, "bedrock");
    expect(credentials(peer)).toEqual(before);

    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "bedrock" }),
    ).toMatchObject({ result: {} });
    expect(credentials(peer)).toEqual(before);
    expect(peer.providerRequests).toEqual([]);
  });

  test("refuses an id that is not stored, malformed input and a switch during a pending sign-in", async () => {
    const peer = new ProtocolPeer({}, accountEnvironment);
    await peer.initialize(2);
    const notStored = {
      error: {
        code: -32602,
        message: "That sign-in is no longer stored.",
        data: { reason: "not_stored" },
      },
    };
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "bedrock" }),
    ).toMatchObject(notStored);
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "kimi", id: "api_key" }),
    ).toMatchObject(notStored);
    const malformed = await peer.request("_otherside/sign_in_use", { provider: "anthropic" });
    expect(malformed).toMatchObject({
      error: { code: -32602, message: "Invalid account parameters." },
    });
    expect(isRecord(malformed.error) && "data" in malformed.error).toBe(false);

    await signInToBedrock(peer);
    const pending = await peer.result("_otherside/sign_in", {
      provider: "anthropic",
      method: "api_key",
    });
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "api_key" }),
    ).toMatchObject({
      error: { code: -32600, message: "Cancel this provider's pending sign-in before switching." },
    });
    await peer.result("_otherside/sign_in_cancel", { flowId: pending.flowId });
    expect(credentials(peer).anthropicSignIn).toBe("bedrock");
  });
});
