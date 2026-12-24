import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeSessionSignIns,
  openSessionSignIns,
  sessionSignInIds,
} from "@/engine/accounts/session-sign-in.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { liveSessionEntry } from "@/engine/session/registry.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { SessionInventory } from "@/modes/acp/session/index.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const ENTRY_KEY = "fixture-session-entry-key-5150";
const SECOND_ENTRY_KEY = "fixture-session-entry-key-5151";
const DEVICE_ID = "e".repeat(64);
const environment = { OTHERSIDE_USE_BEDROCK: undefined };
const ANTHROPIC_MODEL = "anthropic/acp-test-model";

afterEach(closeProtocolPeers);

/** Writes a standard sign-in and one extra entry into the peer's disposable config root. */
function withEntry(peer: ProtocolPeer): void {
  const path = join(peer.root, "config/credentials.json");
  let bundle: Frame = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(parsed)) bundle = parsed;
  } catch {}
  bundle.extraSignIns = {
    anthropic: {
      next: 2,
      entries: {
        x1: {
          kind: "api_key",
          label: "Work",
          addedAt: "2026-11-12T00:00:00.000Z",
          install: { deviceId: DEVICE_ID },
          credential: { apiKey: ENTRY_KEY },
        },
      },
    },
  };
  writeFileSync(path, JSON.stringify(bundle, null, 2), { mode: 0o600 });
}

/** Adds a second extra entry, as one signed in after the session's own was removed. */
function withSecondEntry(peer: ProtocolPeer): void {
  const path = join(peer.root, "config/credentials.json");
  const bundle: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(bundle) || !isRecord(bundle.extraSignIns))
    throw new Error("Missing extra sign-ins");
  const anthropic = bundle.extraSignIns.anthropic;
  if (!isRecord(anthropic) || !isRecord(anthropic.entries)) throw new Error("Missing entries");
  anthropic.next = 3;
  anthropic.entries.x2 = {
    kind: "api_key",
    label: "Home",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: DEVICE_ID },
    credential: { apiKey: SECOND_ENTRY_KEY },
  };
  writeFileSync(path, JSON.stringify(bundle, null, 2), { mode: 0o600 });
}

async function newSession(peer: ProtocolPeer, signIn?: string): Promise<Frame> {
  return peer.request("session/new", {
    cwd: peer.cwd,
    mcpServers: [],
    _meta: {
      "otherside/model": ANTHROPIC_MODEL,
      ...(signIn !== undefined ? { "otherside/signIn": signIn } : {}),
    },
  });
}

function resultOf(frame: Frame): Frame {
  if (!isRecord(frame.result)) throw new Error(JSON.stringify(frame));
  return frame.result;
}

function sessionId(frame: Frame): string {
  const id = resultOf(frame).sessionId;
  if (typeof id !== "string") throw new Error("Missing session id");
  return id;
}

function detailsOf(frame: Frame): unknown {
  const meta = resultOf(frame)._meta;
  return isRecord(meta) ? meta["otherside/signInDetails"] : undefined;
}

function signInsOf(frame: Frame): unknown {
  const meta = resultOf(frame)._meta;
  return isRecord(meta) ? meta["otherside/signIns"] : undefined;
}

/** Prompts and returns the idle state update that ends this prompt's turn. */
async function turn(peer: ProtocolPeer, id: string, text: string): Promise<Frame> {
  const from = peer.frames.length;
  expect(await peer.prompt(id, text)).toMatchObject({ result: {} });
  const idle = await peer.wait(
    (frame) =>
      peer.frames.indexOf(frame) >= from &&
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === id &&
      isRecord(frame.params.update) &&
      frame.params.update.state === "idle",
  );
  if (!isRecord(idle.params) || !isRecord(idle.params.update)) throw new Error("Missing idle");
  return idle.params.update;
}

async function startedPeer(): Promise<ProtocolPeer> {
  const peer = new ProtocolPeer({}, environment);
  await peer.initialize(2);
  await peer.result("_otherside/catalog");
  withEntry(peer);
  return peer;
}

test("failed ACP selection persistence releases only the opening session's sign-ins", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "acp-opening-"));
  const previousCwd = getTrackedCwd();
  const otherId = uuidv4();
  const inventory = new SessionInventory(() => null);
  const failure = new Error("Cannot persist selection");
  const save = spyOn(inventory, "saveSelection").mockRejectedValueOnce(failure);
  registerAllProviders();
  openSessionSignIns(otherId, { anthropic: "x1" });
  try {
    await expect(inventory.create({ cwd, mcpServers: [] })).rejects.toBe(failure);
    const opened = save.mock.calls[0]?.[0];
    if (!opened) throw new Error("Selection persistence was not attempted");
    const sessionId = opened.session.id;
    expect(inventory.isOpen(sessionId)).toBe(false);
    expect(liveSessionEntry(sessionId)).toBeNull();

    // A leaked standard selection would mask the transcript's extra sign-in.
    const path = sessionPathForCwd(cwd, sessionId);
    const line = serializeRecord(
      { type: "session_meta", ts: new Date().toISOString(), cwd, signIns: { anthropic: "x2" } },
      new SessionChain(),
      { sessionId, cwd },
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${line}\n`);
    expect(sessionSignInIds({ sessionId, cwd })).toEqual({ anthropic: "x2" });
    expect(sessionSignInIds({ sessionId: otherId })).toEqual({ anthropic: "x1" });
  } finally {
    const opened = save.mock.calls[0]?.[0];
    opened?.agent.dispose();
    if (opened) closeSessionSignIns(opened.session.id);
    save.mockRestore();
    closeSessionSignIns(otherId);
    setTrackedCwd(previousCwd);
    removeScratch(cwd);
  }
});

describe("ACP sessions on an extra sign-in", () => {
  test("a session starts on an entry, keeps it in its record and its results, and another stays standard", async () => {
    const peer = await startedPeer();
    const extra = await newSession(peer, "x1");
    const standard = await newSession(peer);
    expect(signInsOf(extra)).toEqual({ anthropic: "x1" });
    expect(detailsOf(extra)).toEqual({ anthropic: { id: "x1", number: 2, label: "Work" } });
    expect(signInsOf(standard)).toBeUndefined();
    expect(detailsOf(standard)).toBeUndefined();
    const extraId = sessionId(extra);
    const standardId = sessionId(standard);

    for (const id of [extraId, standardId, extraId, standardId])
      expect(await turn(peer, id, "Answer the fixture.")).toMatchObject({ stopReason: "end_turn" });
    expect(peer.metadata(extraId).signIns).toEqual({ anthropic: "x1" });
    expect(peer.metadata(standardId).signIns).toBeUndefined();

    const loaded = await peer.request("session/load", {
      sessionId: standardId,
      cwd: peer.cwd,
      mcpServers: [],
    });
    expect(signInsOf(loaded)).toBeUndefined();

    const listed = await peer.result("session/list", { cwd: peer.cwd });
    const sessions = Array.isArray(listed.sessions) ? listed.sessions : [];
    const listedSession = (id: string) => {
      const found = sessions.find((session) => isRecord(session) && session.sessionId === id);
      const meta =
        isRecord(found) && isRecord(found._meta) ? found._meta["otherside/session"] : null;
      return isRecord(meta) ? meta : {};
    };
    expect(listedSession(extraId).signIns).toEqual({
      anthropic: { id: "x1", number: 2, label: "Work" },
    });
    expect(listedSession(standardId)).not.toHaveProperty("signIns");

    const catalog = await peer.result("_otherside/catalog");
    expect(JSON.stringify(catalog)).toContain('"sessions":1');
    const wire = peer.wireFrames.join("\n");
    expect(wire).not.toContain(ENTRY_KEY);
    expect(wire).not.toContain(DEVICE_ID);
  });

  test("refuses an entry that is not stored and a held provider", async () => {
    const peer = new ProtocolPeer({}, { ...environment, OTHERSIDE_USE_BEDROCK: "0" });
    await peer.initialize(2);
    withEntry(peer);
    expect(await newSession(peer, "x9")).toMatchObject({
      error: { code: -32602, data: { reason: "not_stored" } },
    });
    expect(await newSession(peer, "x1")).toMatchObject({
      error: {
        code: -32602,
        message:
          "This process was started with its own Anthropic credential, and this session uses an extra sign-in. Start it without that credential to continue.",
        data: { reason: "held" },
      },
    });
  });

  test("a fork keeps its origin's sign-ins or names another one", async () => {
    const peer = await startedPeer();
    const origin = sessionId(await newSession(peer, "x1"));
    await turn(peer, origin, "Answer the fixture.");
    const params = { sessionId: origin, cwd: peer.cwd, mcpServers: [] };
    const kept = await peer.request("session/fork", params);
    expect(signInsOf(kept)).toEqual({ anthropic: "x1" });
    const named = await peer.request("session/fork", {
      ...params,
      _meta: { "otherside/signIn": "standard" },
    });
    expect(signInsOf(named)).toBeUndefined();
    expect(peer.metadata(sessionId(named)).signIns).toBeUndefined();
    expect(peer.metadata(origin).signIns).toEqual({ anthropic: "x1" });
  });

  test("a removed entry lets the session go on on the standard sign-in", async () => {
    const peer = await startedPeer();
    const id = sessionId(await newSession(peer, "x1"));
    expect(await turn(peer, id, "Answer the fixture.")).toMatchObject({ stopReason: "end_turn" });
    expect(
      await peer.request("_otherside/sign_out", { provider: "anthropic", id: "x1" }),
    ).toMatchObject({ result: { sessions: 1 } });
    expect(peer.metadata(id).signIns).toEqual({ anthropic: "x1" });

    expect(await turn(peer, id, "Answer again.")).toMatchObject({ stopReason: "end_turn" });
    expect(peer.metadata(id).signIns).toBeUndefined();
  });

  test("a resumed session whose entry was removed reports no sign-in", async () => {
    const peer = await startedPeer();
    const id = sessionId(await newSession(peer, "x1"));
    expect(await turn(peer, id, "Answer the fixture.")).toMatchObject({ stopReason: "end_turn" });
    await peer.request("session/close", { sessionId: id });
    expect(
      await peer.request("_otherside/sign_out", { provider: "anthropic", id: "x1" }),
    ).toMatchObject({ result: { sessions: 0 } });

    const resumed = await peer.request("session/resume", {
      sessionId: id,
      cwd: peer.cwd,
      mcpServers: [],
    });
    expect(signInsOf(resumed)).toBeUndefined();
    expect(peer.metadata(id).signIns).toBeUndefined();
  });

  test("the person switches a session's sign-in with its model, as often as they like", async () => {
    const peer = await startedPeer();
    withSecondEntry(peer);
    const id = sessionId(await newSession(peer, "x1"));
    const switchTo = (signIn: string) =>
      peer.request("session/set_config_option", {
        sessionId: id,
        configId: "model",
        value: ANTHROPIC_MODEL,
        _meta: { "otherside/signIn": signIn },
      });

    const second = await switchTo("x2");
    expect(signInsOf(second)).toEqual({ anthropic: "x2" });
    expect(detailsOf(second)).toMatchObject({ anthropic: { id: "x2", label: "Home" } });
    expect(peer.metadata(id).signIns).toEqual({ anthropic: "x2" });
    expect(await turn(peer, id, "Answer on the second sign-in.")).toMatchObject({
      stopReason: "end_turn",
    });
    const standard = await switchTo("standard");
    expect(resultOf(standard)).not.toHaveProperty("_meta");
    expect(peer.metadata(id).signIns).toBeUndefined();
    expect(signInsOf(await switchTo("x1"))).toEqual({ anthropic: "x1" });
    expect(await switchTo("x9")).toMatchObject({
      error: { code: -32602, data: { reason: "not_stored" } },
    });
    expect(peer.metadata(id).signIns).toEqual({ anthropic: "x1" });

    await peer.request("session/close", { sessionId: id });
    const resumed = await peer.request("session/resume", {
      sessionId: id,
      cwd: peer.cwd,
      mcpServers: [],
    });
    expect(signInsOf(resumed)).toEqual({ anthropic: "x1" });
    expect(peer.wireFrames.join("\n")).not.toContain(SECOND_ENTRY_KEY);
  });

  test("a set_model naming a sign-in answers with the session's sign-ins", async () => {
    const peer = await startedPeer();
    withSecondEntry(peer);
    const id = sessionId(await newSession(peer));
    const switched = await peer.request("session/set_model", {
      sessionId: id,
      modelId: ANTHROPIC_MODEL,
      _meta: { "otherside/signIn": "x2" },
    });
    expect(signInsOf(switched)).toEqual({ anthropic: "x2" });
    expect(peer.metadata(id).signIns).toEqual({ anthropic: "x2" });
  });
});

describe("a quota stop on a session's sign-in", () => {
  test("stops on the sign-in the session is on and never moves to another one", async () => {
    const peer = new ProtocolPeer({}, { ...environment, OTHERSIDE_ACP_QUOTA_FIXTURE: "1" });
    await peer.initialize(2);
    await peer.result("_otherside/catalog");
    withEntry(peer);
    withSecondEntry(peer);
    const id = sessionId(await newSession(peer, "x1"));
    await peer.request("session/set_model", {
      sessionId: id,
      modelId: ANTHROPIC_MODEL,
      _meta: { "otherside/signIn": "x2" },
    });
    const recordsBefore = peer.records(id).length;

    const stopped = await turn(peer, id, "quota");

    expect(stopped).toMatchObject({ error: { code: -32004 } });
    const metas = peer
      .records(id)
      .slice(recordsBefore)
      .flatMap((record) => (record.type === "session_meta" ? [record] : []));
    for (const meta of metas) expect(meta.signIns).toEqual({ anthropic: "x2" });
    expect(peer.metadata(id).signIns).toEqual({ anthropic: "x2" });
  });
});
