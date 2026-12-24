import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearInboxes } from "@/engine/agents/inbox.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import {
  CONVERSATION_ENDED_MESSAGE,
  conversationEnded,
  endConversation,
} from "@/engine/session/conversation-end.ts";
import { Session } from "@/engine/session/index.ts";
import { announceDeferredTool, clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { BASE_TOOL_NAMES, deferredToolNames } from "@/engine/tools/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { HARNESS_MANIFEST } from "@/harness/composer/manifest.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { endConversationEnabled } from "@/kernel/config/end-conversation.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message, ToolCall } from "@/kernel/std/types/message.ts";
import type { BrokerState, RequestContext } from "@/kernel/std/types/request.ts";
import { EndConversation } from "../endconversation.ts";

registerAllBuiltins();
let root: string;
let savedFlag: string | undefined;
let savedConfig: string | undefined;
let originalProvider: Provider;
const route = { provider: "anthropic", model: "claude-sonnet-5-5" } as const;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-end-conversation-"));
  savedFlag = process.env.OTHERSIDE_END_CONVERSATION;
  savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_END_CONVERSATION = "true";
  originalProvider = providers.get("anthropic");
});

afterEach(() => {
  providers.register(originalProvider);
  clearDeferredAnnouncements();
  emitQueue._resetForTests();
  clearInboxes();
  if (savedFlag === undefined) delete process.env.OTHERSIDE_END_CONVERSATION;
  else process.env.OTHERSIDE_END_CONVERSATION = savedFlag;
  if (savedConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfig;
  removeScratch(root);
});

function context(messages: Message[] = []): RequestContext {
  return {
    ...route,
    effort: null,
    permissionMode: "yolo",
    sessionId: "session-cedar",
    cwd: root,
    parentMessages: messages,
  };
}

function request(id: string): Message {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name: "EndConversation", input: {} }],
  };
}

function agent(session = new Session("session-cedar", root)): Agent {
  const state: BrokerState = {
    ...route,
    effort: null,
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  };
  return new Agent({
    session,
    broker: { read: () => state, dispatch() {} },
    config: { ...DEFAULT_CONFIG, memoryRecall: false },
  });
}

describe("EndConversation", () => {
  test("pins the full guidance, empty schema and deferred hint", () => {
    expect(createHash("sha256").update(EndConversation.schema.description).digest("hex")).toBe(
      "20f3c0fcff678e7408c39fc22a4a9743140f34c3df8b5eb2733b334ed1bec219",
    );
    expect(EndConversation.schema.inputSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(BASE_TOOL_NAMES).not.toContain("EndConversation");
    expect(deferredToolNames(route)).toContain("EndConversation");
    expect(HARNESS_MANIFEST.find((entry) => entry.name === "end-conversation")).toMatchObject({
      phase: "dynamic",
      prompt:
        'EndConversation (deferred tool): use only for sustained user abuse directed at the assistant, or when the user explicitly asks to see it demonstrated. Load the full guidance via ToolSearch("select:EndConversation") before using it.',
    });
  });

  test("requires an enabled flag, eligible model and allowed entrypoint", () => {
    for (const model of [
      "claude-opus-4-8",
      "claude-sonnet-5-5",
      "claude-fable-5-2",
      "claude-mythos-5",
    ])
      expect(endConversationEnabled(model)).toBe(true);
    for (const model of [
      "claude-opus-4-7",
      "claude-sonnet-4-8",
      "claude-haiku-5-5",
      "fictional-model",
    ])
      expect(endConversationEnabled(model)).toBe(false);
    expect(endConversationEnabled(route.model, "sdk")).toBe(false);
    process.env.OTHERSIDE_END_CONVERSATION = '{"scope":"cli|sdk"}';
    expect(endConversationEnabled(route.model, "sdk")).toBe(true);
    expect(endConversationEnabled(route.model, "sdk-extra")).toBe(false);
    process.env.OTHERSIDE_END_CONVERSATION = '{"scope":"["}';
    expect(endConversationEnabled(route.model)).toBe(true);
    delete process.env.OTHERSIDE_END_CONVERSATION;
    expect(deferredToolNames(route)).not.toContain("EndConversation");
    expect(endConversationEnabled(route.model)).toBe(false);
  });

  test("reflects first, ignores the current call, and resets at a new user message", async () => {
    let ended = 0;
    const call: ToolCall = { id: "end-current", name: "EndConversation", input: {} };
    const ctx = {
      ...context([request(call.id)]),
      endConversation: () => {
        ended++;
      },
    };
    expect((await EndConversation.run(call, ctx)).content).toContain(
      "call EndConversation again immediately",
    );
    expect(ended).toBe(0);
    ctx.parentMessages = [
      request("end-earlier"),
      { role: "user", content: [{ type: "text", text: "Continue with the task instead" }] },
      request(call.id),
    ];
    expect((await EndConversation.run(call, ctx)).content).toContain(
      "call EndConversation again immediately",
    );
    expect(ended).toBe(0);
  });

  test("does nothing in a fork even after repeated calls", async () => {
    let ended = false;
    const ctx = {
      ...context([request("end-earlier")]),
      agentId: "fork-cedar",
      endConversation: () => {
        ended = true;
      },
    };
    for (const id of ["end-one", "end-two"]) {
      const result = await EndConversation.run({ id, name: "EndConversation", input: {} }, ctx);
      expect(result.content).toContain(
        "it can end neither the main conversation nor this forked task",
      );
    }
    expect(ended).toBe(false);
  });

  test("ends on the second call, stops other tools and provider rounds, and blocks resumed input", async () => {
    announceDeferredTool("EndConversation");
    let rounds = 0;
    let extraTools = 0;
    const active = agent();
    providers.register({
      ...originalProvider,
      startStreamAttempt: () => {
        const round = ++rounds;
        return {
          events: (async function* () {
            yield { kind: "message_start", id: `reply-${round}` } as const;
            if (round > 2) {
              yield { kind: "text_delta", text: "Unexpected extra round" } as const;
              yield { kind: "message_stop", stop_reason: "stop" } as const;
              return;
            }
            yield {
              kind: "tool_call_complete",
              id: `end-${round}`,
              name: "EndConversation",
              input: {},
            } as const;
            if (round === 2)
              yield {
                kind: "tool_call_complete",
                id: "extra-call",
                name: "CountWork",
                input: {},
              } as const;
            yield { kind: "message_stop", stop_reason: "tool_calls" } as const;
          })(),
          abort() {},
        };
      },
    });
    const countWork = {
      schema: {
        name: "CountWork",
        description: "Count fictional work",
        inputSchema: { type: "object" },
      },
      async run() {
        extraTools++;
        return { tool_use_id: "extra-call", content: "done" };
      },
    };
    // The queued call has a handler if it ever runs, but ending must leave it untouched.
    const registry = await import("@/engine/tools/registry.ts");
    registry.register(countWork);
    try {
      const events = [];
      for await (const event of active.runTurn("Demonstrate ending this fictional session"))
        events.push(event);
      expect(rounds).toBe(2);
      expect(extraTools).toBe(0);
      expect(conversationEnded(active.deps.session)).toBe(true);
      expect(events).toContainEqual({
        kind: "turn_notice",
        text: CONVERSATION_ENDED_MESSAGE,
        level: "notice",
      });
      const restored = agent(new Session("session-cedar", root));
      expect(conversationEnded(restored.deps.session)).toBe(true);
      for await (const _event of restored.runTurn("This must not reach the provider")) {
      }
      expect(rounds).toBe(2);
      expect(restored.deps.session.messages).toEqual([]);
    } finally {
      registry.unregister("CountWork");
    }
  });

  test("a new session is not blocked by an ended session", () => {
    const ended = new Session("session-cedar", root);
    endConversation(ended);
    expect(conversationEnded(ended)).toBe(true);
    expect(conversationEnded(new Session("session-oak", root))).toBe(false);
  });
});
