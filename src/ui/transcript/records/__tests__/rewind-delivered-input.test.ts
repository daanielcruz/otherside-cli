import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@/engine/queue/index.ts";
import { INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { latestSessionId, sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { createRewindToTranscriptId } from "@/engine/session/rewind.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { findRewindCutIndex } from "@/ui/transcript/records/entry-builders.ts";

const DELIVERED_TEXT = "a note pasted while the turn was running";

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
  base = mkdtempSync(join(tmpdir(), "otherside-rewind-delivered-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  queueActions.clear();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

function now(): string {
  return new Date().toISOString();
}

/** A turn that took a message mid-run and was then interrupted, as the screen and the file hold it. */
async function interruptedTurnWithDeliveredMessage(session: Session) {
  await appendRecord(session, { type: "user_message", ts: now(), content: "first turn" });
  await appendRecord(session, { type: "assistant_message", ts: now(), content: "working on it" });
  await appendRecord(session, { type: "user_message", ts: now(), content: DELIVERED_TEXT });
  const deliveredUuid = session.chain.headUuid;
  await appendRecord(session, {
    type: "user_message",
    ts: now(),
    content: INTERRUPT_MESSAGE,
    isMeta: true,
  });
  if (deliveredUuid === null) throw new Error("expected the delivered message to be persisted");
  return deliveredUuid;
}

async function untilTruncated(session: Session): Promise<void> {
  const path = sessionPathForCwd(session.storageCwd, session.id);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!readFileSync(path, "utf8").includes(DELIVERED_TEXT)) return;
    await Bun.sleep(5);
  }
  throw new Error("the rewound message is still in the transcript file");
}

describe("rewinding a message delivered while a turn ran, then interrupted", () => {
  it.each([
    ["its record anchor", true],
    ["no anchor", false],
  ])("keeps undelivered queued input while removing the delivered row with %s", async (_label, anchored) => {
    const session = new Session("rewind-delivered", base);
    const agent = new Agent({ broker, session, config: DEFAULT_CONFIG, getLastUsage: () => null });
    const deliveredUuid = await interruptedTurnWithDeliveredMessage(session);
    session.messages.push(...sessionRecordsToMessages(session.records));
    expect(JSON.stringify(session.messages)).toContain(DELIVERED_TEXT);
    const entries: TranscriptEntry[] = [
      { id: "first", kind: "user", text: "first turn" },
      { id: "reply", kind: "assistant", text: "working on it" },
      {
        id: "delivered",
        kind: "user",
        text: DELIVERED_TEXT,
        ...(anchored ? { anchor: deliveredUuid } : {}),
      },
      { id: "interrupt", kind: "system", text: INTERRUPT_MESSAGE },
    ];
    let restoredDraft = "";
    const rewind = createRewindToTranscriptId({
      session,
      broker,
      agent,
      queueActions,
      getRuntimeConfig: () => DEFAULT_CONFIG,
      setTranscript: () => {},
      setMainLastContext: () => {},
      setPromptText: (text) => {
        restoredDraft = text;
      },
      pasteStoreRef: { current: pasteStore },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      pendingBrokerMetaRef: { current: null },
      overlayStack: { closeTop: () => {} },
      transcriptBatch: { flushNow: () => {} },
      getTranscriptEntries: () => entries,
      resetRenderSurface: () => {},
      findRewindCutIndex,
      estimateTokens: () => 0,
    });

    const pending = {
      id: "pending",
      text: "not sent",
      expanded: "not sent",
      screening: { state: "pending" as const },
    };
    queueActions.push(pending);
    rewind("delivered");

    expect(getQueueMessages()).toEqual([pending]);
    expect(restoredDraft).toBe(DELIVERED_TEXT);
    expect(JSON.stringify(session.messages)).not.toContain(DELIVERED_TEXT);
    expect(JSON.stringify(session.messages)).toContain("first turn");

    await untilTruncated(session);
    const resumedId = latestSessionId(base);
    if (resumedId === null) throw new Error("expected a session to continue");
    const resumed = await loadSessionForResume(resumedId, base);
    const resumedMessages = sanitizeMessages(sessionRecordsToMessages(resumed.modelRecords));
    expect(JSON.stringify(resumedMessages)).not.toContain(DELIVERED_TEXT);
    expect(JSON.stringify(resumedMessages)).toContain("first turn");
  });
});
