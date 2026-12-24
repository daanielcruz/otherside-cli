import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext, ScopedToolHandler } from "@/kernel/std/types/request.ts";

const providerId = "tool-conversation-scope-test" as RequestContext["provider"];

function registerProvider(turns: ProviderEvent[][]): void {
  let turn = 0;
  providers.register({
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: () => ({}),
    startStreamAttempt: () => {
      const current = turns[Math.min(turn, turns.length - 1)] ?? [];
      turn++;
      return {
        events: (async function* () {
          for (const event of current) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
}

function textOf(messages: readonly Message[]): string {
  return messages
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

describe("fork tool conversation scope", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "otherside-fork-scope-"));
  });

  afterEach(() => {
    removeScratch(tempDir);
  });

  test("a fork's tools read the fork's own conversation, not the spawner's", async () => {
    let seen: readonly Message[] | undefined;
    const probe: ScopedToolHandler = {
      schema: {
        name: "ProbeConversation",
        description: "Records the conversation it was called from.",
        inputSchema: { type: "object", properties: {} },
      },
      async run(call, ctx) {
        seen = [...(ctx.parentMessages ?? [])];
        return { tool_use_id: call.id, content: "seen" };
      },
    };
    registerProvider([
      [
        { kind: "message_start" },
        { kind: "tool_call_complete", id: "probe-1", name: "ProbeConversation", input: {} },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      [
        { kind: "message_start" },
        { kind: "text_delta", text: "Done." },
        { kind: "message_stop", stop_reason: "stop" },
      ],
    ]);
    const spawnerConversation: Message[] = [
      { role: "user", content: [{ type: "text", text: "spawner-only pasted image turn" }] },
    ];

    const result = await runWithPermissionResolver(
      () => Promise.resolve("allow"),
      () =>
        runForkLoopExternal({
          ctx: {
            provider: providerId,
            model: "scope-model",
            effort: null,
            permissionMode: "yolo",
            sessionId: `fork-scope-${crypto.randomUUID()}`,
            cwd: tempDir,
            parentMessages: spawnerConversation,
          },
          name: "Scope Agent",
          body: "Call the probe once.",
          allowSet: new Set(["ProbeConversation"]),
          scopedTools: [probe],
          prompt: "fork-own prompt",
          agentId: "scope-agent",
        }),
    );

    expect(result.isError).toBe(false);
    expect(textOf(seen ?? [])).toContain("fork-own prompt");
    expect(textOf(seen ?? [])).not.toContain("spawner-only pasted image turn");
  });
});
