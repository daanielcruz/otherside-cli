import { afterEach, describe, expect, it } from "bun:test";
import * as bgControllers from "@/engine/background/tasks/background-controllers.ts";
import type { BackgroundController } from "@/kernel/std/types/events.ts";
import type { StateUpdate } from "@/kernel/std/types/state.ts";
import { createAgentTranscriptHelpers } from "@/ui/app/agent-transcript.ts";
import type { TranscriptEntry } from "@/ui/transcript/types";

function makeHelpers(initial: TranscriptEntry[]) {
  const captured = { current: initial as readonly TranscriptEntry[] };
  const setTranscript = (v: StateUpdate<readonly TranscriptEntry[]>): void => {
    captured.current = typeof v === "function" ? v(captured.current) : v;
  };
  const helpers = createAgentTranscriptHelpers({
    setTranscript,
    agentModelByCallIdRef: { current: new Map() },
  });
  return { helpers, captured };
}

describe("createAgentTranscriptHelpers", () => {
  describe("setAgentNested", () => {
    it("applies the mutator to the matching entry's nested list", () => {
      const { helpers, captured } = makeHelpers([
        { id: "t_X", kind: "tool", text: "{}", nested: [] },
      ]);
      helpers.setAgentNested("X", (n) => [...n, { toolName: "Bash", args: {}, running: true }]);
      expect(captured.current[0]?.nested).toEqual([{ toolName: "Bash", args: {}, running: true }]);
    });

    it("is a no-op (same reference) when no matching entry exists", () => {
      const { helpers, captured } = makeHelpers([{ id: "t_other", kind: "tool", text: "{}" }]);
      const before = captured.current;
      helpers.setAgentNested("X", (n) => [...n, { toolName: "Bash", args: {}, running: true }]);
      expect(captured.current).toBe(before);
    });

    it("keeps running nested tools while trimming old completed entries", () => {
      const oldCompleted = Array.from({ length: 30 }, (_, index) => ({
        toolName: `Old${index}`,
        args: {},
        running: false,
      }));
      const running = { toolName: "LongRunning", args: {}, running: true };
      const { helpers, captured } = makeHelpers([
        { id: "t_X", kind: "tool", text: "{}", nested: [...oldCompleted, running] },
      ]);
      helpers.setAgentNested("X", (n) => [...n, { toolName: "New", args: {}, running: false }]);
      const nested = captured.current[0]?.nested ?? [];
      expect(nested.length).toBe(24);
      expect(nested).toContainEqual(running);
      expect(nested.at(-1)).toEqual({ toolName: "New", args: {}, running: false });
    });

    it("keeps a running nested tool positioned before the retained tail", () => {
      const running = { toolName: "LongRunning", args: {}, running: true };
      const oldCompleted = Array.from({ length: 31 }, (_, index) => ({
        toolName: `Old${index}`,
        args: {},
        running: false,
      }));
      const { helpers, captured } = makeHelpers([
        { id: "t_X", kind: "tool", text: "{}", nested: [running, ...oldCompleted] },
      ]);
      helpers.setAgentNested("X", (n) => [...n, { toolName: "New", args: {}, running: false }]);
      const nested = captured.current[0]?.nested ?? [];
      expect(nested.length).toBe(24);
      expect(nested[0]).toEqual(running);
      expect(nested.at(-1)).toEqual({ toolName: "New", args: {}, running: false });
    });
  });

  describe("setAgentBackgrounded", () => {
    it("converts an Agent tool entry to a backgrounded settled entry", () => {
      const { helpers, captured } = makeHelpers([
        {
          id: "t_X",
          kind: "tool",
          title: "Agent",
          text: JSON.stringify({ description: "do thing", subagent_type: "explore" }),
        },
      ]);
      helpers.setAgentBackgrounded("X", { provider: "anthropic", model: "claude-opus-5-5" });
      const entry = captured.current[0];
      expect(entry?.id).toBe("b_X");
      expect(entry?.isBackgrounded).toBe(true);
      expect(entry?.agentModel).toBe("claude-opus-5-5");
      expect(entry?.agentProvider).toBe("anthropic");
      expect(JSON.parse(entry?.text ?? "{}")).toEqual({
        status: "backgrounded",
        subagent_type: "explore",
        description: "do thing",
      });
    });

    it("captures command + description for a Bash tool entry", () => {
      const { helpers, captured } = makeHelpers([
        {
          id: "t_Y",
          kind: "tool",
          title: "Bash",
          text: JSON.stringify({ command: "ls -la", description: "list" }),
        },
      ]);
      helpers.setAgentBackgrounded("Y");
      expect(JSON.parse(captured.current[0]?.text ?? "{}")).toEqual({
        status: "backgrounded",
        command: "ls -la",
        description: "list",
      });
    });

    it("is a no-op (same reference) when no matching entry exists", () => {
      const { helpers, captured } = makeHelpers([{ id: "t_other", kind: "tool", text: "{}" }]);
      const before = captured.current;
      helpers.setAgentBackgrounded("X");
      expect(captured.current).toBe(before);
    });

    it("carries the call's explicit route pin when no resolved route exists yet", () => {
      const { helpers, captured } = makeHelpers([
        {
          id: "t_X",
          kind: "tool",
          title: "Agent",
          text: JSON.stringify({
            description: "recon",
            subagent_type: "explore",
            provider: "xai",
            model: "grok-4.6",
          }),
        },
      ]);
      helpers.setAgentBackgrounded("X");
      const entry = captured.current[0];
      expect(entry?.id).toBe("b_X");
      expect(entry?.agentModel).toBe("grok-4.6");
      expect(entry?.agentProvider).toBe("xai");
    });

    it("leaves an MCP call's row for the call's own result to mark", () => {
      const { helpers, captured } = makeHelpers([
        { id: "t_M", kind: "tool", title: "mcp__slow__wait", text: "{}", startedAt: 1 },
      ]);
      const before = captured.current;
      helpers.setAgentBackgrounded("M");
      expect(captured.current).toBe(before);
    });

    it("prefers the resolved route over the call's pin", () => {
      const { helpers, captured } = makeHelpers([
        {
          id: "t_X",
          kind: "tool",
          title: "Agent",
          text: JSON.stringify({
            description: "recon",
            subagent_type: "explore",
            provider: "xai",
            model: "grok-4.6",
          }),
        },
      ]);
      helpers.setAgentBackgrounded("X", { provider: "anthropic", model: "claude-opus-5-5" });
      const entry = captured.current[0];
      expect(entry?.agentModel).toBe("claude-opus-5-5");
      expect(entry?.agentProvider).toBe("anthropic");
    });
  });
});

describe("backgroundCurrentAgent", () => {
  afterEach(() => bgControllers._resetForTests());

  function controller(fields: Partial<BackgroundController> = {}) {
    let signaled = false;
    const registered: BackgroundController = {
      signal: () => {
        signaled = true;
      },
      isBackgrounded: () => signaled,
      ...fields,
    };
    return { registered, signaled: () => signaled };
  }

  it("moves the main conversation's running call", () => {
    const main = controller({ hasStarted: () => true });
    bgControllers.register("call_main", main.registered);
    expect(makeHelpers([]).helpers.backgroundCurrentAgent()).toBe(true);
    expect(main.signaled()).toBe(true);
  });

  it("leaves a call still waiting on its permission prompt", () => {
    const asking = controller({ hasStarted: () => false });
    bgControllers.register("call_asking", asking.registered);
    expect(makeHelpers([]).helpers.backgroundCurrentAgent()).toBe(false);
    expect(asking.signaled()).toBe(false);
  });

  it("leaves a call that cannot move right now", () => {
    const held = controller({ canMoveNow: () => false });
    bgControllers.register("call_held", held.registered);
    expect(makeHelpers([]).helpers.backgroundCurrentAgent()).toBe(false);
    expect(held.signaled()).toBe(false);
  });

  it("leaves a subagent's own foreground agent where it is", () => {
    const nested = controller({ ownerId: "fork-1" });
    bgControllers.register("call_nested", nested.registered);
    expect(makeHelpers([]).helpers.backgroundCurrentAgent()).toBe(false);
    expect(nested.signaled()).toBe(false);
  });
});
