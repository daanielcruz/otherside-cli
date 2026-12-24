import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Agent } from "@/engine/queue/index.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { sessionsRootForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { replaySystemInjectionsFromRecords } from "@/engine/session/resume.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { createRewindToTranscriptId } from "@/engine/session/rewind.ts";
import {
  loadSystemInjectionsForSession,
  pendingSystemInjections,
  type SystemInjectionEvent,
} from "@/engine/session/system-injection-store.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";

const MOVE_NOTE = "The session's working directory has changed to /work/elsewhere (via /cd).";
const GOAL_DIRECTIVE = 'A session-scoped Stop hook is now active with condition: "ship it".';

const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

const pasteStore: PasteStore = {
  add: () => ({ id: 1, placeholder: "" }),
  get: () => undefined,
  list: () => [],
  clear: () => {},
};

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-injection-delivery-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

const ts = (): string => new Date().toISOString();

function newAgent(session: Session): Agent {
  return new Agent({ broker, session, config: DEFAULT_CONFIG, getLastUsage: () => null });
}

/** A process resuming the stored session: its agent's queue as the replay leaves it. */
async function resumedAgent(session: Session): Promise<Agent> {
  const resumed = await loadSessionForResume(session.id, base);
  const next = new Session(session.id, base);
  for (const record of resumed.records) next.pushRecord(record);
  for (const event of loadSystemInjectionsForSession(session.id, base)) {
    next.pushSystemInjection(event);
  }
  const agent = newAgent(next);
  replaySystemInjectionsFromRecords(resumed.records, agent, next.systemInjections);
  return agent;
}

/** What a resume of the stored session queues for its next request. */
async function replayAfterResume(session: Session): Promise<readonly string[]> {
  return (await resumedAgent(session)).injections.peek();
}

/** Lets the side store's queued writes land; a bounded wait, never a failure. */
async function settleSideStore(session: Session, lines: number): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (loadSystemInjectionsForSession(session.id, base).length >= lines) return;
    await Bun.sleep(5);
  }
}

function storedKinds(session: Session): string[] {
  return loadSystemInjectionsForSession(session.id, base).map((event) => event.kind);
}

function writeLegacyStore(session: Session, lines: readonly object[]): void {
  const store = join(sessionsRootForCwd(base), session.id, "system-injections.jsonl");
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(store, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function userEntry(id: string, record: SessionRecord | undefined): TranscriptEntry {
  if (record?.type !== "user_message" || record.uuid === undefined) {
    throw new Error("expected a persisted user message");
  }
  return { id, kind: "user", text: record.content, anchor: record.uuid };
}

function rewinder(session: Session, agent: Agent, entries: readonly TranscriptEntry[]) {
  return createRewindToTranscriptId({
    session,
    broker,
    agent,
    queueActions: { clear: () => {} },
    getRuntimeConfig: () => DEFAULT_CONFIG,
    setTranscript: () => {},
    setMainLastContext: () => {},
    setPromptText: () => {},
    pasteStoreRef: { current: pasteStore },
    suppressBrokerPersistenceRef: { current: false },
    persistedSessionBrokerStateRef: { current: "" },
    pendingBrokerMetaRef: { current: null },
    overlayStack: { closeTop: () => {} },
    transcriptBatch: { flushNow: () => {} },
    getTranscriptEntries: () => entries,
    resetRenderSurface: () => {},
    findRewindCutIndex: (records, anchor) =>
      records.findIndex((record) => record.type === "user_message" && record.uuid === anchor),
    estimateTokens: () => 0,
  });
}

async function typedTurn(session: Session, content: string): Promise<SessionRecord | undefined> {
  await appendRecord(session, { type: "user_message", ts: ts(), content });
  return session.records.at(-1);
}

async function reply(session: Session, content: string): Promise<void> {
  await appendRecord(session, { type: "assistant_message", ts: ts(), content });
}

async function localCommandOutput(session: Session, stdout: string): Promise<void> {
  await appendRecord(session, {
    type: "user_message",
    ts: ts(),
    content: `<local-command-stdout>${stdout}</local-command-stdout>`,
    isMeta: true,
  });
}

describe("system injections across resume", () => {
  it("never queues again an injection a request already carried", async () => {
    const session = new Session("delivered-injection", base);
    const agent = newAgent(session);
    await typedTurn(session, "start the work");
    agent.pushInjection(MOVE_NOTE);
    await settleSideStore(session, 1);
    // A continuation boundary hands the queue to the next request mid-turn.
    expect(agent.injections.drain()).toEqual([MOVE_NOTE]);
    await settleSideStore(session, 2);
    await reply(session, "moved on");

    expect(storedKinds(session)).toEqual(["queued", "delivered"]);
    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("still owes an injection no request has carried", async () => {
    const session = new Session("owed-injection", base);
    const agent = newAgent(session);
    await typedTurn(session, "start the work");
    agent.pushInjection(MOVE_NOTE);
    await settleSideStore(session, 1);

    expect(await replayAfterResume(session)).toEqual([MOVE_NOTE]);
  });

  it("never queues again an injection a compaction withdrew from the queue", async () => {
    const session = new Session("withdrawn-injection", base);
    const agent = newAgent(session);
    await typedTurn(session, "start the work");
    agent.pushInjection(MOVE_NOTE);
    await settleSideStore(session, 1);
    agent.injections.clear();
    await settleSideStore(session, 2);

    expect(storedKinds(session)).toEqual(["queued", "withdrawn"]);
    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("delivers an injection a resume restored once, and never after", async () => {
    const session = new Session("restored-injection", base);
    await typedTurn(session, "start the work");
    newAgent(session).pushInjection(MOVE_NOTE);
    await settleSideStore(session, 1);

    const firstResume = await resumedAgent(session);
    expect(firstResume.injections.drain()).toEqual([MOVE_NOTE]);
    await settleSideStore(session, 2);

    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("counts a later typed turn as the delivery of an entry from a log without closings", async () => {
    const session = new Session("legacy-delivered", base);
    await typedTurn(session, "first turn");
    await reply(session, "acknowledged");
    await typedTurn(session, "second turn");
    writeLegacyStore(session, [{ ts: ts(), text: MOVE_NOTE, virtualIndex: 1 }]);

    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("still owes an entry from a log without closings that only local commands followed", async () => {
    const session = new Session("legacy-owed", base);
    await typedTurn(session, "first turn");
    await reply(session, "acknowledged");
    await localCommandOutput(session, "Goal cleared: ship it");
    writeLegacyStore(session, [{ ts: ts(), text: MOVE_NOTE, virtualIndex: 2 }]);

    expect(await replayAfterResume(session)).toEqual([MOVE_NOTE]);
  });

  it("counts model output as the delivery of an entry from a log without closings", async () => {
    const session = new Session("legacy-answered", base);
    await typedTurn(session, "first turn");
    await reply(session, "acknowledged");
    writeLegacyStore(session, [{ ts: ts(), text: GOAL_DIRECTIVE, virtualIndex: 2 }]);
    await localCommandOutput(session, "Goal set: ship it");
    await reply(session, "Working toward the goal.");
    await localCommandOutput(session, "Goal cleared: ship it");

    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("counts a tool call as the delivery of an entry from a log without closings", () => {
    const records: SessionRecord[] = [
      { type: "user_message", ts: ts(), content: "do the work" },
      { type: "tool_call", ts: ts(), tool_name: "Read", call_id: "c1", args: {} },
    ];
    const legacy: SystemInjectionEvent = {
      kind: "untracked",
      ts: ts(),
      text: GOAL_DIRECTIVE,
      virtualIndex: 1,
    };

    expect(pendingSystemInjections([legacy], records)).toEqual([]);
  });

  it("never counts a subagent's message as the delivery of an entry from a log without closings", () => {
    const records: SessionRecord[] = [
      { type: "user_message", ts: ts(), content: "first turn" },
      { type: "user_message", ts: ts(), content: "a subagent prompt", isSidechain: true },
      { type: "assistant_message", ts: ts(), content: "a subagent reply", isSidechain: true },
    ];
    const legacy: SystemInjectionEvent = {
      kind: "untracked",
      ts: ts(),
      text: MOVE_NOTE,
      virtualIndex: 1,
    };

    expect(pendingSystemInjections([legacy], records)).toEqual([MOVE_NOTE]);
  });
});

describe("system injections across rewind", () => {
  it("owes again an injection whose carrying request the rewind removed", async () => {
    const session = new Session("rewind-undoes-delivery", base);
    const agent = newAgent(session);
    const first = await typedTurn(session, "first turn");
    await reply(session, "done");
    agent.pushInjection(MOVE_NOTE);
    const second = await typedTurn(session, "second turn");
    expect(agent.injections.drain()).toEqual([MOVE_NOTE]);
    await settleSideStore(session, 2);
    await reply(session, "answered");

    rewinder(session, agent, [userEntry("first", first), userEntry("second", second)])("second");

    expect(agent.injections.peek()).toEqual([MOVE_NOTE]);
    await settleSideStore(session, Number.POSITIVE_INFINITY);
    expect(storedKinds(session)).toEqual(["queued"]);
    expect(await replayAfterResume(session)).toEqual([MOVE_NOTE]);
  });

  it("keeps a delivery whose carrying request the rewind kept", async () => {
    const session = new Session("rewind-keeps-delivery", base);
    const agent = newAgent(session);
    const first = await typedTurn(session, "first turn");
    await reply(session, "done");
    agent.pushInjection(MOVE_NOTE);
    const second = await typedTurn(session, "second turn");
    expect(agent.injections.drain()).toEqual([MOVE_NOTE]);
    await settleSideStore(session, 2);
    await reply(session, "answered");
    const third = await typedTurn(session, "third turn");
    await reply(session, "answered again");

    const entries = [
      userEntry("first", first),
      userEntry("second", second),
      userEntry("third", third),
    ];
    rewinder(session, agent, entries)("third");

    expect(agent.injections.peek()).toEqual([]);
    await settleSideStore(session, Number.POSITIVE_INFINITY);
    expect(storedKinds(session)).toEqual(["queued", "delivered"]);
    expect(await replayAfterResume(session)).toEqual([]);
  });

  it("drops an injection queued after the cut, even once the transcript regrows", async () => {
    const session = new Session("rewind-drops-injection", base);
    const agent = newAgent(session);
    const first = await typedTurn(session, "first turn");
    await reply(session, "done");
    agent.pushInjection(MOVE_NOTE);
    await settleSideStore(session, 1);

    rewinder(session, agent, [userEntry("first", first)])("first");

    expect(agent.injections.peek()).toEqual([]);
    for (let turn = 0; turn < 4; turn += 1) await reply(session, `turn ${turn}`);
    await settleSideStore(session, Number.POSITIVE_INFINITY);
    expect(loadSystemInjectionsForSession(session.id, base)).toEqual([]);
    expect(await replayAfterResume(session)).toEqual([]);
  });
});
