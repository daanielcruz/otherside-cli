import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { createTurnErrorSink } from "@/engine/queue/turn/turn-error.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import type { WorkReply } from "@/engine/voice/conversation/contract.ts";
import { OpenRequests } from "@/engine/voice/open-requests.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { makeTuiObserverDeps } from "../../queue/turn/__tests__/tui-observer-deps.ts";

const TS = "2026-01-01T00:00:00.000Z";
const LIMIT_MESSAGE =
  "quota exhausted (anthropic/placeholder-model): Usage limit reached — resets Jan 1, 5:00 PM";

const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "placeholder-model",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

const usageLimitMeta: ErrorMeta = {
  source: "stream-retry",
  errorClass: "quota-rate-limit",
  modal: true,
  retryable: false,
  title: "Usage limit reached",
  summary: "The plan's usage window is used up.",
  rawDetail: "",
  displayText: LIMIT_MESSAGE,
  actions: [],
  providerContext: { provider: "anthropic", failure: "usage_limit" },
};

const usageLimitStop: Extract<AgentEvent, { kind: "quota_exhausted" }> = {
  kind: "quota_exhausted",
  provider: "anthropic",
  model: "placeholder-model",
  resetEpochMs: Date.UTC(2026, 0, 1, 17),
  message: LIMIT_MESSAGE,
  reason: "quota",
  meta: usageLimitMeta,
};

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-spoken-quota-"));
});

afterEach(() => {
  removeScratch(base);
});

async function stopTurnOnUsageLimit(words: { fromVoice: boolean }) {
  const session = new Session("spoken-quota", base);
  await appendRecord(session, {
    type: "user_message",
    ts: TS,
    content: "Check the build.",
    ...(words.fromVoice ? { fromVoice: true } : {}),
  });
  const requests = new OpenRequests(0);
  const replies: WorkReply[] = [];
  void requests.hand({ id: "work-1", text: "Check the build." }, (reply) => replies.push(reply));
  requests.submitted("work-1");
  requests.read(session.records, true);
  const overlays: Array<number | null> = [];
  const rows: unknown[] = [];
  const { observer } = makeTuiTurnObserver(
    makeTuiObserverDeps(
      { session, broker, turnState: broker.read() },
      {
        handleQuotaExhausted: (resetEpochMs) => overlays.push(resetEpochMs),
        reportTurnError: createTurnErrorSink({
          session,
          provider: "anthropic",
          model: "placeholder-model",
          isCurrent: () => true,
          settleReply: async () => {},
          setTranscript: (write) => rows.push(write),
          emitPushEvent: () => {},
        }),
      },
    ),
  );
  await observer.quota_exhausted?.(usageLimitStop);
  requests.turnEnded(session.records);
  return { session, replies, overlays, rows };
}

describe("a turn stopped by a usage limit", () => {
  it("closes a spoken request as failed with the limit and its reset", async () => {
    const { replies } = await stopTurnOnUsageLimit({ fromVoice: true });
    expect(replies.at(-1)).toEqual({
      kind: "final",
      text: `The work failed: ${LIMIT_MESSAGE}`,
      failed: true,
    });
  });

  it("still opens the usage chooser for a spoken turn", async () => {
    const { overlays } = await stopTurnOnUsageLimit({ fromVoice: true });
    expect(overlays).toEqual([usageLimitStop.resetEpochMs]);
  });

  it("writes no failure record and no row for a typed turn, and opens the chooser", async () => {
    const { session, overlays, rows } = await stopTurnOnUsageLimit({ fromVoice: false });
    expect(session.records.map((record) => record.type)).toEqual(["user_message"]);
    expect(rows).toEqual([]);
    expect(overlays).toEqual([usageLimitStop.resetEpochMs]);
  });

  it("fails a spoken request that joined a typed turn when a usage limit stops the turn", async () => {
    const session = new Session("spoken-quota-joined", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "Typed work." });
    const requests = new OpenRequests(0);
    const replies: WorkReply[] = [];
    void requests.hand({ id: "work-joined", text: "Check build too." }, (reply) =>
      replies.push(reply),
    );
    requests.queued("work-joined", "q-voice-1");
    requests.read(session.records, true);

    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session, broker, turnState: broker.read() },
        {
          handleQuotaExhausted: () => {},
          reportTurnError: createTurnErrorSink({
            session,
            provider: "anthropic",
            model: "placeholder-model",
            isCurrent: () => true,
            settleReply: async () => {},
            setTranscript: () => {},
            emitPushEvent: () => {},
          }),
        },
      ),
    );

    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "Check build too.",
      fromVoice: true,
      queueId: "q-voice-1",
    });
    await observer.queued_input_drained?.({
      kind: "queued_input_drained",
      messages: [
        {
          text: "Check build too.",
          blocks: [{ type: "text", text: "Check build too." }],
          queueId: "q-voice-1",
          fromVoice: true,
        },
      ],
    });
    requests.read(session.records, true);
    await observer.quota_exhausted?.(usageLimitStop);
    requests.turnEnded(session.records);

    expect(replies.at(-1)).toEqual({
      kind: "final",
      text: `The work failed: ${LIMIT_MESSAGE}`,
      failed: true,
    });
  });
});
