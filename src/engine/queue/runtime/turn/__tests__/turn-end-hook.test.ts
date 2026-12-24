import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";

const route = { provider: "anthropic", model: "claude-sonnet-5-5" } as const;
let root: string;
let savedConfig: string | undefined;
let original: Provider;

beforeEach(() => {
  root = mkdtempSync(join(import.meta.dir, ".turn-end-"));
  savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  original = providers.get(route.provider);
});

afterEach(() => {
  providers.register(original);
  emitQueue._resetForTests();
  if (savedConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfig;
  removeScratch(root);
});

function agent(sessionId = "session-turn-end"): Agent {
  const state: BrokerState = {
    ...route,
    effort: null,
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  };
  return new Agent({
    session: new Session(sessionId, root),
    broker: { read: () => state, dispatch() {} },
    config: { ...DEFAULT_CONFIG, memoryRecall: false },
  });
}

test("the provider hears once that a turn ended, after its last reply", async () => {
  const heard: string[] = [];
  providers.register({
    ...original,
    startStreamAttempt: () => ({
      events: (async function* () {
        yield { kind: "message_start", id: "reply-1" } as const;
        yield { kind: "text_delta", text: "Done." } as const;
        yield { kind: "message_stop", stop_reason: "stop" } as const;
        heard.push("reply finished");
      })(),
      abort() {},
    }),
    onTurnEnd: ({ completed }) => {
      if (completed) heard.push("turn ended");
    },
  });
  for await (const _event of agent().runTurn("Say done")) {
  }
  expect(heard).toEqual(["reply finished", "turn ended"]);
});

test("the provider hears that a turn ended when the turn fails", async () => {
  let ended = 0;
  providers.register({
    ...original,
    startStreamAttempt: () => {
      throw new Error("the request could not start");
    },
    recoverableError: () => ({ kind: "fatal" }) as never,
    onTurnEnd: ({ completed }) => {
      if (!completed) ended += 1;
    },
  });
  try {
    for await (const _event of agent().runTurn("Say done")) {
    }
  } catch {}
  expect(ended).toBe(1);
});

test("a reply that takes in a notification goes on as a notified turn of the same prompt", async () => {
  const positions: unknown[] = [];
  let calls = 0;
  providers.register({
    ...original,
    startStreamAttempt: (ctx) => {
      positions.push(ctx.promptPosition);
      calls += 1;
      if (calls === 1) {
        emitQueue.emit({
          class: "deferred_output",
          target: "both",
          payload: {
            kind: "task_notification_xml",
            text: "<task-notification>done</task-notification>",
          },
        });
      }
      return {
        events: (async function* () {
          yield { kind: "message_start", id: `reply-${calls}` } as const;
          yield { kind: "text_delta", text: "Done." } as const;
          yield { kind: "message_stop", stop_reason: "stop" } as const;
        })(),
        abort() {},
      };
    },
  });
  for await (const _event of agent("session-notified-turn").runTurn("Say done")) {
  }
  expect(positions).toHaveLength(2);
  expect(positions[0]).toMatchObject({ origin: "human", promptIndex: 1, turnIndex: 1 });
  expect(positions[1]).toMatchObject({ origin: "task_notification", promptIndex: 1, turnIndex: 2 });
});
