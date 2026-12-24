import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";
import type { FixturePerform } from "./usage-reset-fixture.ts";

afterEach(closeProtocolPeers);

const RESET_FIXTURE = { OTHERSIDE_ACP_USAGE_RESET_FIXTURE: "1" };
const QUOTA_RESET_FIXTURE = { ...RESET_FIXTURE, OTHERSIDE_ACP_QUOTA_FIXTURE: "1" };
const FIXTURE_RESETS = {
  available: 3,
  offers: [
    {
      id: "fixture-five-hour",
      label: "5-hour reset",
      refills: "5-hour limit",
      cost: { kind: "counted" },
      left: 2,
      expiresAt: "2099-03-04T00:00:00.000Z",
      usable: true,
    },
    {
      id: "fixture-weekly",
      label: "weekly reset",
      refills: "5-hour and weekly limits",
      cost: { kind: "counted" },
      left: 1,
      usable: false,
      note: "Usable once you reach a limit it refills.",
    },
  ],
  checkedAt: expect.any(String),
};
const MESSAGES = {
  reset: "Limits refilled. Send your message to continue.",
  already_used: "That reset was already used. Nothing was spent just now.",
  not_needed: "You are not at a limit this reset refills. Nothing was spent.",
  unavailable: "That reset is no longer available. Nothing was spent.",
  unconfirmed:
    "The reset could not be confirmed. Check your usage in a moment before trying again.",
  sign_in: "Sign in again to use a reset.",
};

function requests(peer: ProtocolPeer, operation: string): Frame[] {
  return peer.providerRequests.filter((request) => request.operation === operation);
}

async function untilRequests(peer: ProtocolPeer, operation: string, count = 1): Promise<void> {
  await peer.wait(() => requests(peer, operation).length >= count);
}

/** Sets what the fixture's perform answers; with nothing to set, waits until every earlier report arrived. */
async function script(peer: ProtocolPeer, perform?: FixturePerform): Promise<void> {
  const before = requests(peer, "usage-reset-script").length;
  peer.child.send({ kind: "usage-reset-fixture", ...(perform && { perform }) });
  await untilRequests(peer, "usage-reset-script", before + 1);
}

function xaiEntry(usage: unknown): Frame {
  if (!isRecord(usage) || !Array.isArray(usage.providers)) throw new Error("Missing usage");
  const entry = usage.providers.find((provider) => isRecord(provider) && provider.id === "xai");
  if (!isRecord(entry)) throw new Error("Missing xai usage entry");
  return entry;
}

function changesCarryingResets(peer: ProtocolPeer): Frame[] {
  return peer.frames.filter(
    (frame) =>
      frame.method === "_otherside/usage_changed" &&
      Object.hasOwn(xaiEntry(frame.params), "resets"),
  );
}

async function resetPeer(environment: Record<string, string> = RESET_FIXTURE) {
  const peer = new ProtocolPeer({}, environment);
  await peer.initialize(2);
  return peer;
}

/** The idle state that ends this prompt, not an earlier one. */
async function quotaStop(peer: ProtocolPeer, sessionId: string, text: string): Promise<Frame> {
  const start = peer.frames.length;
  expect((await peer.prompt(sessionId, text)).error).toBeUndefined();
  const frame = await peer.wait(
    (frame) =>
      peer.frames.indexOf(frame) >= start &&
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.state === "idle",
  );
  if (!isRecord(frame.params) || !isRecord(frame.params.update)) throw new Error("Invalid idle");
  return frame.params.update;
}

describe("ACP usage resets", () => {
  for (const version of [1, 2]) {
    test(`v${version} announces usage resets`, async () => {
      const peer = new ProtocolPeer();
      const result = await peer.initialize(version);
      const capabilities = version === 2 ? result.capabilities : result.agentCapabilities;
      expect(isRecord(capabilities) && capabilities._meta).toMatchObject({
        "otherside/usageResets": true,
      });
    });
  }

  test("the usage reply omits resets until the status is known, then carries them", async () => {
    const peer = await resetPeer();
    expect(Object.hasOwn(xaiEntry(await peer.result("_otherside/usage")), "resets")).toBe(false);
    expect(requests(peer, "usage-reset-status")).toEqual([]);

    const refreshed = await peer.result("_otherside/usage", { refresh: true });
    expect(xaiEntry(refreshed).resets).toEqual(FIXTURE_RESETS);
    expect(requests(peer, "usage-reset-status")).toEqual([
      expect.objectContaining({ atLimit: false }),
    ]);
    expect(xaiEntry(await peer.result("_otherside/usage")).resets).toEqual(FIXTURE_RESETS);
  });

  test("a quota stop reads the status and announces it, with the stop's data unchanged", async () => {
    const peer = await resetPeer(QUOTA_RESET_FIXTURE);
    const sessionId = await peer.session();
    const idle = await quotaStop(peer, sessionId, "quota-reset");
    expect(isRecord(idle.error) && idle.error.data).toEqual({
      reason: "quota",
      provider: "xai",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });
    await peer.wait(() => changesCarryingResets(peer).length > 0);
    expect(xaiEntry(changesCarryingResets(peer)[0]?.params).resets).toEqual(FIXTURE_RESETS);
    expect(requests(peer, "usage-reset-status")).toEqual([
      expect.objectContaining({ atLimit: true }),
    ]);
    expect(requests(peer, "usage-reset-perform")).toEqual([]);
  });

  test("a second stop for the same reset instant does not ask again", async () => {
    const peer = await resetPeer(QUOTA_RESET_FIXTURE);
    const sessionId = await peer.session();
    await quotaStop(peer, sessionId, "quota-reset");
    await untilRequests(peer, "usage-reset-status");
    await quotaStop(peer, sessionId, "quota-reset");
    await script(peer);
    expect(requests(peer, "usage-reset-status")).toHaveLength(1);
  });

  test("a delegated agent's quota stop reads nothing", async () => {
    const peer = new ProtocolPeer(
      {},
      { ...RESET_FIXTURE, OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" },
    );
    await peer.initialize(2);
    const sessionId = await peer.session();
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
    await peer.prompt(sessionId, "activity-quota");
    await peer.idle(sessionId);
    await peer.wait((frame) => JSON.stringify(frame).includes('"resetEpochMs":4000000000000'));
    await script(peer);
    expect(requests(peer, "usage-reset-status")).toEqual([]);
    expect(changesCarryingResets(peer)).toEqual([]);
  });

  for (const [outcome, message] of Object.entries(MESSAGES))
    test(`answers ${outcome} with the snapshot after the attempt`, async () => {
      const peer = await resetPeer();
      await script(peer, outcome as FixturePerform);
      const reply = await peer.result("_otherside/usage_reset", {
        provider: "xai",
        offer: "fixture-five-hour",
      });
      expect(reply).toEqual({ outcome, message, usage: expect.any(Object) });
      expect(xaiEntry(reply.usage).resets).toEqual(FIXTURE_RESETS);
      expect(requests(peer, "usage-reset-perform")).toEqual([
        expect.objectContaining({ id: "fixture-five-hour", attempt: expect.any(String) }),
      ]);
      await script(peer);
      expect(requests(peer, "usage")).toHaveLength(outcome === "reset" ? 1 : 0);
      await peer.wait(() => changesCarryingResets(peer).length > 0);
    });

  test("repeats the same attempt after one whose answer was lost", async () => {
    const peer = await resetPeer();
    await script(peer, "throw");
    const params = { provider: "xai", offer: "fixture-five-hour" };
    expect((await peer.result("_otherside/usage_reset", params)).outcome).toBe("unconfirmed");
    await script(peer, "reset");
    expect((await peer.result("_otherside/usage_reset", params)).outcome).toBe("reset");
    const [first, second] = requests(peer, "usage-reset-perform");
    expect(second?.attempt).toBe(first?.attempt ?? "");
  });

  test("an unknown provider or offer spends nothing and returns the snapshot", async () => {
    const peer = await resetPeer();
    for (const params of [
      { provider: "not-a-provider", offer: "fixture-five-hour" },
      { provider: "anthropic", offer: "fixture-five-hour" },
      { provider: "xai", offer: "fixture-gone" },
      { provider: "xai", offer: "fixture-weekly" },
    ])
      expect(await peer.result("_otherside/usage_reset", params)).toEqual({
        outcome: "unavailable",
        message: MESSAGES.unavailable,
        usage: expect.objectContaining({ providers: expect.any(Array) }),
      });
    await script(peer);
    expect(requests(peer, "usage-reset-perform")).toEqual([]);
  });

  test("refuses a second reset while one is in flight", async () => {
    const peer = await resetPeer();
    await script(peer, "hold");
    const params = { provider: "xai", offer: "fixture-five-hour" };
    const first = peer.result("_otherside/usage_reset", params);
    await untilRequests(peer, "usage-reset-perform");
    expect(await peer.result("_otherside/usage_reset", params)).toMatchObject({
      outcome: "unavailable",
      message: "A reset is already in progress.",
    });
    peer.child.send({ kind: "usage-reset-fixture", action: "release" });
    expect((await first).outcome).toBe("reset");
    expect(requests(peer, "usage-reset-perform")).toHaveLength(1);
  });

  test("rejects invalid parameters", async () => {
    const peer = await resetPeer();
    for (const params of [
      undefined,
      {},
      { provider: "xai" },
      { provider: "", offer: "fixture-five-hour" },
      { provider: "xai", offer: "" },
      { provider: "xai", offer: 1 },
      { provider: "xai", offer: "fixture-five-hour", confirm: true },
    ]) {
      const reply = await peer.request("_otherside/usage_reset", params);
      expect(isRecord(reply.error) && reply.error.code).toBe(-32602);
    }
    await script(peer);
    expect(requests(peer, "usage-reset-status")).toEqual([]);
  });

  test("an older client that never asks for a reset sees the quota stop it knew", async () => {
    const peer = new ProtocolPeer({}, QUOTA_RESET_FIXTURE);
    await peer.initialize(1);
    const sessionId = await peer.session();
    const reply = await peer.prompt(sessionId, "quota");
    expect(isRecord(reply.error) && reply.error.code).toBe(-32004);
    expect(isRecord(reply.error) && reply.error.data).toEqual({ reason: "quota", provider: "xai" });
    await script(peer);
    expect(requests(peer, "usage-reset-perform")).toEqual([]);
  });
});
