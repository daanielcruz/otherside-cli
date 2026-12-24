import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  discardMetaMessages,
  hasPendingMetaMessages,
  holdMetaMessagesUntil,
  queueMetaMessages,
  takeMetaMessages,
  waitForMetaMessages,
  withdrawMetaMessages,
} from "@/engine/queue/meta-messages.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { mainModelRequestFacts } from "@/engine/session/usage/model-request.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

registerAllProviders();

const DIRECTIVE = 'A session-scoped Stop hook is now active with condition: "reply banana".';
const SESSION_ID = "meta-delivery-session";

let base: string;
let savedConfigDir: string | undefined;
let savedProvider: Provider;
let spawnSync: typeof Bun.spawnSync;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "meta-delivery-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
  savedProvider = providers.get("xai");
  emitQueue._resetForTests();
  // The turn assembler probes git for project memory; keep the turn off real processes.
  spawnSync = Bun.spawnSync;
  Bun.spawnSync = (() => ({ stdout: new Uint8Array(), exitCode: 1 })) as never;
});

afterEach(() => {
  Bun.spawnSync = spawnSync;
  providers.register(savedProvider);
  discardMetaMessages(SESSION_ID);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

function hostFor(session: Session): TurnLoopHost {
  return {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set(),
    injections: makeQueue(),
    deps: {
      session,
      broker: {
        read: () => ({
          provider: "xai",
          model: "grok-4.6",
          effort: null,
          // The tool round needs no prompt answered: yolo runs it without asking.
          permissionMode: "yolo",
          ultracode: false,
        }),
        dispatch: () => {},
      } as never,
      config: { defaultProvider: "xai", defaultModel: "grok-4.6", memoryRecall: false } as never,
    },
    compactState: {
      rapidRefillBreakerOpen: false,
      rapidRefillCount: 0,
      consecutiveCompactFailures: 0,
      turnsSinceLast: Number.POSITIVE_INFINITY,
      lastAutoCompactAttemptTurnId: null,
    },
    sessionAllowedToolPatterns: new Set(),
    pendingUserInputDrainer: async () => [],
    cancel: () => {},
  };
}

/**
 * A model that calls a tool on its first request and answers on the next.
 * `duringFirstRequest` runs while that first request streams, as a command
 * typed during the turn would.
 */
function toolThenAnswer(requests: string[], duringFirstRequest: () => void): Provider {
  return {
    ...savedProvider,
    id: "xai",
    startStreamAttempt: (_ctx, body) => {
      requests.push(JSON.stringify(body));
      const call = requests.length;
      if (call === 1) duringFirstRequest();
      return {
        events: (async function* () {
          yield { kind: "message_start", id: `msg-${call}` };
          if (call === 1) {
            yield { kind: "tool_call_complete", id: "call-1", name: "NoSuchTool", input: {} };
          } else {
            yield { kind: "text_delta", text: "<reply>" };
          }
          yield { kind: "message_stop", stop_reason: call === 1 ? "tool_calls" : "stop" };
        })(),
        abort: () => {},
      };
    },
  };
}

function answerOnly(requests: string[]): Provider {
  return {
    ...savedProvider,
    id: "xai",
    startStreamAttempt: (_ctx, body) => {
      requests.push(JSON.stringify(body));
      return {
        events: (async function* () {
          yield { kind: "message_start", id: `msg-${requests.length}` };
          yield { kind: "text_delta", text: "<reply>" };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort: () => {},
      };
    },
  };
}

async function drainTurn(host: TurnLoopHost, input: string): Promise<void> {
  for await (const _event of runTurn(host, input)) {
    // drained for its effect on the session
  }
}

/** The transcript once its queued writes have landed. */
async function settledRecords(session: Session): Promise<readonly SessionRecord[]> {
  await enqueueWrite(sessionPathForCwd(session.storageCwd, session.id), async () => {});
  return session.records;
}

function modelOnlyTexts(records: readonly SessionRecord[]): string[] {
  return records.flatMap((record) =>
    record.type === "user_message" && record.modelOnly === true && record.isMeta === true
      ? [record.content]
      : [],
  );
}

function messageIndex(session: Session, holds: (block: ContentBlock) => boolean): number {
  return session.messages.findIndex((message) => message.content.some(holds));
}

describe("main request accounting", () => {
  it("records the constructed request TTL and real usage without relying on UI estimates", async () => {
    const id = "fictional-live-model-request";
    const session = new Session(id, base);
    providers.register({
      ...savedProvider,
      translateRequest: () => ({
        model: "fictional-model",
        messages: [
          {
            content: [
              {
                type: "text",
                text: "Fictional prompt",
                cache_control: { type: "ephemeral", ttl: "5m" },
              },
            ],
          },
        ],
      }),
      startStreamAttempt: () => ({
        events: (async function* () {
          yield { kind: "message_start", id: "fictional-message" };
          yield {
            kind: "usage",
            inputTokens: 40,
            cacheCreationInputTokens: 20,
            cacheReadInputTokens: 100,
          };
          yield { kind: "usage", outputTokens: 10 };
          yield { kind: "text_delta", text: "Fictional answer" };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort: () => {},
      }),
    });
    expect(mainModelRequestFacts(id)).toBeNull();
    const before = Date.now();
    await drainTurn(hostFor(session), "Fictional prompt");
    expect(mainModelRequestFacts(id)).toMatchObject({ cacheTtl: "5m", contextTokens: 170 });
    expect(mainModelRequestFacts(id)?.at).toBeGreaterThanOrEqual(before);
  });
});

describe("a meta message queued while a turn runs", () => {
  it("reaches the model with the turn's next request, not the one in flight", async () => {
    const session = new Session(SESSION_ID, base);
    const requests: string[] = [];
    providers.register(
      toolThenAnswer(requests, () => queueMetaMessages(session.id, "goal", [DIRECTIVE])),
    );

    await drainTurn(hostFor(session), "<request>");

    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toContain("Stop hook is now active");
    expect(requests[1]).toContain("Stop hook is now active");
  });

  it("joins the conversation after the tool round it followed", async () => {
    const session = new Session(SESSION_ID, base);
    providers.register(
      toolThenAnswer([], () => queueMetaMessages(session.id, "goal", [DIRECTIVE])),
    );

    await drainTurn(hostFor(session), "<request>");

    const toolResult = messageIndex(session, (block) => block.type === "tool_result");
    const directive = messageIndex(
      session,
      (block) => block.type === "text" && block.text === DIRECTIVE,
    );
    expect(toolResult).toBeGreaterThanOrEqual(0);
    expect(directive).toBeGreaterThan(toolResult);
    expect(session.messages.at(-1)?.role).toBe("assistant");
  });

  it("is persisted as a model-only meta record as it goes out", async () => {
    const session = new Session(SESSION_ID, base);
    providers.register(
      toolThenAnswer([], () => queueMetaMessages(session.id, "goal", [DIRECTIVE])),
    );

    await drainTurn(hostFor(session), "<request>");

    expect(modelOnlyTexts(await settledRecords(session))).toEqual([DIRECTIVE]);
    const resumed = await loadSessionForResume(session.id, base);
    expect(modelOnlyTexts(resumed.records)).toEqual([DIRECTIVE]);
  });

  it("never reaches the model once withdrawn before the boundary", async () => {
    const session = new Session(SESSION_ID, base);
    const requests: string[] = [];
    providers.register(
      toolThenAnswer(requests, () => {
        queueMetaMessages(session.id, "goal", [DIRECTIVE]);
        withdrawMetaMessages(session.id, "goal");
      }),
    );

    await drainTurn(hostFor(session), "<request>");

    expect(requests.join("\n")).not.toContain("Stop hook is now active");
    expect(modelOnlyTexts(await settledRecords(session))).toEqual([]);
  });
});

describe("pending hook context", () => {
  it("waits for a producer before delivering the next request", async () => {
    let release = () => {};
    const producer = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => {
      queueMetaMessages(SESSION_ID, "model-switch", ["Fictional hook context"]);
    });
    holdMetaMessagesUntil(SESSION_ID, producer);
    const session = new Session(SESSION_ID, base);
    const requests: string[] = [];
    providers.register(answerOnly(requests));
    const turn = drainTurn(hostFor(session), "Fictional prompt");
    await Promise.resolve();
    expect(requests).toHaveLength(0);
    release();
    await turn;
    expect(requests[0]).toContain("Fictional hook context");
  });
  it("bounds a slow producer and clears the wait on discard", async () => {
    let release = () => {};
    holdMetaMessagesUntil(
      SESSION_ID,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      await waitForMetaMessages(SESSION_ID, 1);
      expect(takeMetaMessages(SESSION_ID)).toEqual([]);
      discardMetaMessages(SESSION_ID);
      await waitForMetaMessages(SESSION_ID);
    } finally {
      release();
    }
  });
});

describe("a meta message the last turn never reached", () => {
  it("opens the next turn even when nothing else is owed", async () => {
    const session = new Session(SESSION_ID, base);
    await appendRecord(session, {
      type: "assistant_message",
      ts: new Date().toISOString(),
      content: "<earlier reply>",
    });
    session.messages.push({
      role: "assistant",
      content: [{ type: "text", text: "<earlier reply>" }],
    });
    queueMetaMessages(session.id, "goal", [DIRECTIVE]);
    const requests: string[] = [];
    providers.register(answerOnly(requests));

    await drainTurn(hostFor(session), "");

    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("Stop hook is now active");
    expect(hasPendingMetaMessages(session.id)).toBe(false);
    expect(modelOnlyTexts(await settledRecords(session))).toEqual([DIRECTIVE]);
  });
});
