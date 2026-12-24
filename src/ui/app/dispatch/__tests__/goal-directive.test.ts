import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "@/commands/dispatch.ts";
import type { SlashContext } from "@/commands/types.ts";
import { Agent } from "@/engine/queue/index.ts";
import {
  discardMetaMessages,
  hasPendingMetaMessages,
  takeMetaMessages,
} from "@/engine/queue/meta-messages.ts";
import { _resetGoalsForTesting, getActiveGoal } from "@/engine/queue/state.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import type { SessionRecord, UserMessageRecord } from "@/engine/session/record/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { createRewindToTranscriptId } from "@/engine/session/rewind.ts";
import { loadSystemInjectionsForSession } from "@/engine/session/system-injection-store.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { createApplySlashResult } from "@/ui/app/dispatch/slash-result.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const DIRECTIVE_OPENING = 'A session-scoped Stop hook is now active with condition: "reply banana"';

const BROKER_STATE = {
  provider: "anthropic",
  model: "claude-sonnet-5",
  effort: "high",
  fastMode: false,
  permissionMode: "default",
  multiProvider: false,
} as const;

let base: string;
let savedConfigDir: string | undefined;
const sessionIds: string[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "goal-directive-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
  _resetGoalsForTesting();
});

afterEach(() => {
  _resetGoalsForTesting();
  for (const id of sessionIds.splice(0)) discardMetaMessages(id);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

interface Harness {
  session: Session;
  entries: () => readonly TranscriptEntry[];
  /** The last message the conversation held when each turn started. */
  turnsStartedAfter: (Message | undefined)[];
  run: (line: string) => Promise<void>;
}

/** The prompt surface applying typed commands, with a turn running or not. */
function harness(id: string, running: boolean): Harness {
  sessionIds.push(id);
  const session = new Session(id, base);
  let entries: readonly TranscriptEntry[] = [];
  let ids = 0;
  const turnsStartedAfter: (Message | undefined)[] = [];
  const broker = { read: () => BROKER_STATE } as unknown as Broker;
  const apply = createApplySlashResult({
    runSkill: async () => {},
    runningRef: { current: running },
    applyPendingChange: () => {},
    nextTranscriptId: (prefix) => `${prefix}_${++ids}`,
    setTranscript: (value) => {
      entries = typeof value === "function" ? value(entries) : value;
    },
    agent: {} as never,
    runSubmittedTurnRef: {
      current: async (text) => {
        expect(text).toBe("");
        turnsStartedAfter.push(session.messages.at(-1));
      },
    },
    transcriptBatch: makeMacrotaskBatch(),
    session,
    broker,
    afterTurn: async (work) => {
      if (running) throw new Error("a running /goal must not wait for the turn to settle");
      await work();
    },
  });
  return {
    session,
    entries: () => entries,
    turnsStartedAfter,
    run: async (line) => apply(await dispatch(line, { session } as SlashContext), line),
  };
}

function userRecords(session: Session): UserMessageRecord[] {
  return session.records.filter((record) => record.type === "user_message");
}

function messageText(message: Message | undefined): string {
  return (message?.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

describe("a goal set while idle", () => {
  it("follows the command's output as a model-only meta record", async () => {
    const h = harness("goal-idle-records", false);
    await h.run("/goal reply banana");

    const [caveat, echo, output, directive, ...rest] = userRecords(h.session);
    expect(caveat?.content).toStartWith("<local-command-caveat>");
    expect(echo?.content).toContain("<command-args>reply banana</command-args>");
    expect(output?.content).toBe(
      "<local-command-stdout>Goal set: reply banana</local-command-stdout>",
    );
    expect(directive?.content).toStartWith(DIRECTIVE_OPENING);
    expect(directive?.isMeta).toBe(true);
    expect(directive?.modelOnly).toBe(true);
    expect(rest).toEqual([]);
    expect(loadSystemInjectionsForSession(h.session.id, base)).toEqual([]);
  });

  it("starts a turn once the directive is in the conversation", async () => {
    const h = harness("goal-idle-turn", false);
    await h.run("/goal reply banana");

    expect(h.turnsStartedAfter.map(messageText)).toEqual([
      userRecords(h.session).at(-1)?.content ?? "missing",
    ]);
    expect(hasPendingMetaMessages(h.session.id)).toBe(false);
  });

  it("shows the output as a notice and never the directive", async () => {
    const h = harness("goal-idle-notice", false);
    await h.run("/goal reply banana");

    expect(h.entries().map((entry) => [entry.kind, entry.text])).toEqual([
      ["compact_done", "Goal set: reply banana"],
    ]);
  });
});

describe("a goal set while a turn runs", () => {
  it("waits for the turn's next request instead of joining the conversation", async () => {
    const h = harness("goal-running-pending", true);
    await h.run("/goal reply banana");

    expect(userRecords(h.session)).toEqual([]);
    expect(h.session.messages).toEqual([]);
    expect(h.turnsStartedAfter).toEqual([]);
    expect(
      takeMetaMessages(h.session.id).map((text) => text.slice(0, DIRECTIVE_OPENING.length)),
    ).toEqual([DIRECTIVE_OPENING]);
  });

  it("shows the output as a muted notice", async () => {
    const h = harness("goal-running-notice", true);
    await h.run("/goal reply banana");

    expect(h.entries()).toEqual([
      { id: "slash_bullet_1", kind: "compact_done", text: "Goal set: reply banana", muted: true },
    ]);
  });

  it("is withdrawn by a clear before the turn's next request", async () => {
    const h = harness("goal-running-withdrawn", true);
    await h.run("/goal reply banana");
    expect(hasPendingMetaMessages(h.session.id)).toBe(true);

    await expect(h.run("/goal clear")).rejects.toThrow("must not wait");
    expect(hasPendingMetaMessages(h.session.id)).toBe(false);
  });

  it("gives way to a newer goal's directive", async () => {
    const h = harness("goal-running-replaced", true);
    await h.run("/goal reply apple");
    await h.run("/goal reply banana");

    const pending = takeMetaMessages(h.session.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toStartWith(DIRECTIVE_OPENING);
  });
});

describe("a cleared goal", () => {
  it("keeps the earlier directive in history, followed by the clear's output", async () => {
    const h = harness("goal-clear-history", false);
    await h.run("/goal reply banana");
    await h.run("/goal clear");

    const contents = userRecords(h.session).map((record) => record.content);
    expect(contents.filter((content) => content.startsWith(DIRECTIVE_OPENING))).toHaveLength(1);
    expect(contents.at(-1)).toBe(
      "<local-command-stdout>Goal cleared: reply banana</local-command-stdout>",
    );
    expect(h.turnsStartedAfter).toHaveLength(1);
  });
});

describe("a resumed goal directive", () => {
  it("comes back from the transcript as the model's last message, still model-only", async () => {
    const h = harness("goal-resume-messages", false);
    await h.run("/goal reply banana");

    const resumed = await loadSessionForResume(h.session.id, base);
    const directive = resumed.records
      .filter((record) => record.type === "user_message")
      .find((record) => record.content.startsWith(DIRECTIVE_OPENING));
    expect(directive?.isMeta).toBe(true);
    expect(directive?.modelOnly).toBe(true);
    const lastMessage = sessionRecordsToMessages(resumed.records).at(-1);
    expect(lastMessage?.role).toBe("user");
    expect(lastMessage?.content.at(-1)).toEqual({
      type: "text",
      text: directive?.content ?? "missing",
    });
  });

  it("renders no row in the replayed transcript", async () => {
    const h = harness("goal-resume-rows", false);
    await h.run("/goal reply banana");
    await h.run("/goal clear");

    const resumed = await loadSessionForResume(h.session.id, base);
    const rows = sessionRecordsToTranscript(resumed.records).map((entry) => [
      entry.kind,
      entry.text,
    ]);
    expect(rows).toEqual([
      ["compact_done", "Goal set: reply banana"],
      ["compact_done", "Goal cleared: reply banana"],
    ]);
  });
});

describe("a rewound goal directive", () => {
  async function typedTurn(session: Session, content: string): Promise<SessionRecord | undefined> {
    await appendRecord(session, { type: "user_message", ts: new Date().toISOString(), content });
    return session.records.at(-1);
  }

  async function reply(session: Session, content: string): Promise<void> {
    await appendRecord(session, {
      type: "assistant_message",
      ts: new Date().toISOString(),
      content,
    });
  }

  /** A conversation with the goal set between two typed turns, rewound to `target`. */
  async function rewoundTo(id: string, target: "before" | "after"): Promise<Session> {
    const h = harness(id, false);
    const before = await typedTurn(h.session, "<before the goal>");
    await reply(h.session, "<reply>");
    await h.run("/goal reply banana");
    await reply(h.session, "<goal acknowledged>");
    const after = await typedTurn(h.session, "<after the goal>");
    await reply(h.session, "<reply>");
    const entries: TranscriptEntry[] = [before, after].map((record, index) => {
      if (record?.type !== "user_message" || record.uuid === undefined) {
        throw new Error("expected a persisted user message");
      }
      return { id: `turn-${index}`, kind: "user", text: record.content, anchor: record.uuid };
    });
    const broker = { read: () => BROKER_STATE, dispatch: () => {} };
    createRewindToTranscriptId({
      session: h.session,
      broker,
      agent: new Agent({ broker, session: h.session, config: DEFAULT_CONFIG }),
      queueActions: { clear: () => {} },
      getRuntimeConfig: () => DEFAULT_CONFIG,
      setTranscript: () => {},
      setMainLastContext: () => {},
      setPromptText: () => {},
      pasteStoreRef: {
        current: {
          add: () => ({ id: 1, placeholder: "" }),
          get: () => undefined,
          list: () => [],
          clear: () => {},
        },
      },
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
    })(target === "before" ? "turn-0" : "turn-1");
    return h.session;
  }

  function holdsDirective(session: Session): boolean {
    return (
      userRecords(session).some((record) => record.content.startsWith(DIRECTIVE_OPENING)) ||
      session.messages.some((message) => messageText(message).startsWith(DIRECTIVE_OPENING))
    );
  }

  it("leaves with the goal when the rewind cuts before it", async () => {
    const session = await rewoundTo("goal-rewind-before", "before");

    expect(holdsDirective(session)).toBe(false);
    expect(getActiveGoal(session.id)).toBeUndefined();
  });

  it("stays with the goal when the rewind cuts after it", async () => {
    const session = await rewoundTo("goal-rewind-after", "after");

    expect(holdsDirective(session)).toBe(true);
    expect(getActiveGoal(session.id)?.condition).toBe("reply banana");
  });
});
