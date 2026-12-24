import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const MESSAGE =
  "OTHERSIDE_USE_BEDROCK chooses the Anthropic sign-in for this session. Unset it to switch here.";
const BEDROCK_METHODS = ["bedrock_sso", "bedrock_api_key", "bedrock_access_key"];
const overridden = { error: { code: -32602, message: MESSAGE, data: { reason: "overridden" } } };

function providerMeta(catalog: unknown, provider: string): Frame {
  const groups = isRecord(catalog) && Array.isArray(catalog.models) ? catalog.models : [];
  for (const group of groups) {
    const meta =
      isRecord(group) && isRecord(group._meta) ? group._meta["otherside/provider"] : undefined;
    if (isRecord(meta) && meta.id === provider) return meta;
  }
  throw new Error(`Missing provider ${provider}`);
}

function overriddenPeer(value: string): ProtocolPeer {
  return new ProtocolPeer({}, { OTHERSIDE_ACP_ACCOUNT_FIXTURE: "1", OTHERSIDE_USE_BEDROCK: value });
}

describe("ACP sign-in while OTHERSIDE_USE_BEDROCK holds the Anthropic sign-in", () => {
  afterEach(closeProtocolPeers);

  test("names the held lane and refuses every direct sign-in and switch before any request", async () => {
    const peer = overriddenPeer("1");
    await peer.initialize(2);
    const catalog = await peer.result("_otherside/catalog");
    const anthropic = providerMeta(catalog, "anthropic");
    expect(anthropic.signInOverride).toEqual({
      lane: "bedrock",
      message: MESSAGE,
      methods: BEDROCK_METHODS,
    });
    expect(anthropic.authStatus).toBe("unauthenticated");
    expect(anthropic.storedSignIns).toEqual([
      { id: "api_key", label: "Anthropic API key", inUse: false },
    ]);
    expect(providerMeta(catalog, "kimi")).not.toHaveProperty("signInOverride");

    for (const method of ["oauth", "api_key"])
      expect(
        await peer.request("_otherside/sign_in", { provider: "anthropic", method }),
      ).toMatchObject(overridden);
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "api_key" }),
    ).toMatchObject(overridden);

    const started = await peer.result("_otherside/sign_in", {
      provider: "anthropic",
      method: "bedrock_api_key",
    });
    await peer.result("_otherside/sign_in_submit", {
      flowId: started.flowId,
      fields: { apiKey: "fixture-bedrock-key-0000", region: "us-east-1" },
    });
    await peer.wait((frame) => isRecord(frame.params) && frame.params.status === "succeeded");
    const signedIn = providerMeta(await peer.result("_otherside/catalog"), "anthropic");
    expect(signedIn.authStatus).toBe("authenticated");
    expect(signedIn.storedSignIns).toEqual([
      { id: "api_key", label: "Anthropic API key", inUse: false },
      { id: "bedrock", label: expect.stringContaining("Amazon Bedrock"), inUse: true },
    ]);
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "bedrock" }),
    ).toMatchObject({ result: {} });
    expect(
      await peer.request("_otherside/sign_in_use", { provider: "anthropic", id: "api_key" }),
    ).toMatchObject(overridden);
    expect(peer.providerRequests).toEqual([]);
  });

  test("holding the direct lane refuses every Bedrock form and keeps the API key", async () => {
    const peer = overriddenPeer("0");
    await peer.initialize(1);
    const anthropic = providerMeta(await peer.result("_otherside/catalog"), "anthropic");
    expect(anthropic.signInOverride).toEqual({
      lane: "direct",
      message: MESSAGE,
      methods: ["oauth", "api_key"],
    });
    expect(anthropic.storedSignIns).toEqual([
      { id: "api_key", label: "Anthropic API key", inUse: true },
    ]);
    for (const method of BEDROCK_METHODS)
      expect(
        await peer.request("_otherside/sign_in", { provider: "anthropic", method }),
      ).toMatchObject(overridden);
    const started = await peer.result("_otherside/sign_in", {
      provider: "anthropic",
      method: "api_key",
    });
    await peer.result("_otherside/sign_in_cancel", { flowId: started.flowId });
    expect(peer.providerRequests).toEqual([]);
  });
});
