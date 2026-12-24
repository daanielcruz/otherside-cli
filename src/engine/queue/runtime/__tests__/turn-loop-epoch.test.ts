import { describe, expect, it } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { TOOL_RESULT_INTERRUPTED } from "@/engine/queue/runtime/interruption-text.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

const STUBBORN_TOOL = "FixtureStubbornCall";

// A completion parked before each runTurn() invocation is delivered when the turn
// starts, so the turn pauses at its first yield (notification_delivered): a real
// generator suspension point, reached before any provider/tool-dispatch code that
// would need heavier mocking.
function parkCompletionForNextTurn(replayKey: string): void {
  emitQueue.emitForCompletion({
    class: "deferred_output",
    ownerId: undefined,
    isSubagentOwned: false,
    payload: {
      kind: "task_notification_xml",
      text: "<task-notification>done</task-notification>",
      summary: "done",
    },
    replayKey,
  });
}

function makeHost(messages: { role: "user"; content: ContentBlock[] }[]): TurnLoopHost {
  return {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set(),
    injections: { drain: () => [] } as never,
    deps: {
      session: { id: "s1", cwd: "/tmp", messages, records: [] } as never,
      broker: {
        read: () => ({
          provider: "codex",
          model: "gpt-6.1-terra",
          effort: null,
          permissionMode: "default",
          ultracode: false,
        }),
      } as never,
      config: { defaultProvider: "codex", defaultModel: "gpt-6.1-terra" } as never,
    },
    compactState: {} as never,
    sessionAllowedToolPatterns: new Set(),
    pendingUserInputDrainer: async () => [],
    cancel: () => {},
  };
}

describe("runTurn per-invocation epoch (D4 — zombie turn suppression)", () => {
  it("a lone turn's early exit still flips turn-active off (sanity baseline)", async () => {
    emitQueue._resetForTests();
    const host = makeHost([]);
    parkCompletionForNextTurn("epoch:lone");
    const it1 = runTurn(host, "")[Symbol.asyncIterator]();
    await it1.next();
    expect(emitQueue.getState().turnActive).toBe(true);
    await it1.return?.(undefined as never);
    expect(emitQueue.getState().turnActive).toBe(false);
  });

  it("a superseded (zombie) turn's finally does not clobber the turn that replaced it", async () => {
    emitQueue._resetForTests();
    const host = makeHost([]);

    // Turn 1 dispatches and parks at its first yield — standing in for a slow
    // tool whose own abort handling has not yet noticed cancellation.
    parkCompletionForNextTurn("epoch:zombie");
    const zombie = runTurn(host, "")[Symbol.asyncIterator]();
    await zombie.next();
    expect(emitQueue.getState().turnActive).toBe(true);

    // User cancels; a fresh dispatch reuses the same host and resets the shared
    // `host.cancelled` flag for its own turn — bumping the epoch in the process.
    host.cancelled = true;
    parkCompletionForNextTurn("epoch:fresh");
    const fresh = runTurn(host, "")[Symbol.asyncIterator]();
    await fresh.next();
    expect(host.cancelled).toBe(false); // reset for the fresh turn, as designed
    await fresh.return?.(undefined as never); // the fresh turn ends cleanly
    expect(emitQueue.getState().turnActive).toBe(false);

    // Something else (e.g. a third dispatch, or the fresh turn's own next
    // continuation) marks the system active again.
    emitQueue.setTurnActive(true);
    expect(emitQueue.getState().turnActive).toBe(true);

    // The zombie finally wakes and terminates. Without the epoch guard it would
    // call setTurnActive(false) unconditionally, stomping the state a newer turn
    // now owns.
    await zombie.return?.(undefined as never);
    expect(emitQueue.getState().turnActive).toBe(true);
  });
});

describe("a stopped turn whose call outlives a newer turn", () => {
  it("reports the call as interrupted and asks the model nothing more", async () => {
    emitQueue._resetForTests();
    registerAllProviders();
    const fake = scriptedProvider([
      [
        { kind: "tool_call_complete", id: "stubborn-call", name: STUBBORN_TOOL, input: {} },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      "fresh answer",
    ]);
    providers.register(fake.provider);
    // A call that ignores the turn's abort and finishes only when released.
    const finish = Promise.withResolvers<void>();
    const registry = await import("@/engine/tools/registry.ts");
    registry.register({
      schema: {
        name: STUBBORN_TOOL,
        description: "Ignore cancellation",
        inputSchema: { type: "object" },
      },
      run: async (call) => {
        await finish.promise;
        return { tool_use_id: call.id, content: "finished late" };
      },
    });
    const host = turnHost("stopped-call-session", { permissionMode: "yolo" });
    try {
      const stopped = runTurn(host, "first")[Symbol.asyncIterator]();
      const stoppedEvents: AgentEvent[] = [];
      for (;;) {
        const step = await stopped.next();
        if (step.done) throw new Error("the first turn ended before its call started");
        stoppedEvents.push(step.value);
        if (step.value.kind === "tool_dispatch_start") break;
      }
      // Esc: the turn is stopped and its call's abort is signalled.
      host.cancelled = true;
      for (const controller of host.activeToolAbortControllers) controller.abort("user-cancel");
      const draining = (async () => {
        for (;;) {
          const step = await stopped.next();
          if (step.done) return step.value;
          stoppedEvents.push(step.value);
        }
      })();

      // The next prompt runs as its own turn while the stopped call still runs.
      const freshEvents = await turnEvents(host, "second");
      expect(
        freshEvents.some((event) => event.kind === "turn_end" || event.kind === "text_delta"),
      ).toBe(true);

      finish.resolve();
      await draining;
      expect(stoppedEvents.some((event) => event.kind === "tool_dispatch_complete")).toBe(false);
      expect(fake.calls()).toBe(2);
      const results = host.deps.session.messages.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((block) =>
              block.type === "tool_result" && block.tool_use_id === "stubborn-call"
                ? [block.content]
                : [],
            )
          : [],
      );
      expect(results).toEqual([TOOL_RESULT_INTERRUPTED]);
    } finally {
      finish.resolve();
      registry.unregister(STUBBORN_TOOL);
      registerAllProviders();
    }
  });
});
