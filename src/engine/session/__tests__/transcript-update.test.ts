import { describe, expect, it } from "bun:test";
import {
  applyAgentIdentityToTranscript,
  nestedCallsOf,
  resolveToolCompletion,
  rewriteClearedToolResults,
} from "../record/transcript-update.ts";
import type { TranscriptEntry } from "../record/types.ts";

function agentEntry(id: string, args: Record<string, unknown>): TranscriptEntry {
  return { id, kind: "tool", title: "Agent", text: JSON.stringify(args) } as TranscriptEntry;
}

describe("applyAgentIdentityToTranscript", () => {
  it("stamps the resolved name into args that name no subagent_type", () => {
    const entries = [agentEntry("t_c1", { description: "scan" })];
    const next = applyAgentIdentityToTranscript(entries, "c1", { name: "Generalist" });
    const parsed = JSON.parse(next[0]?.text ?? "{}");
    expect(parsed.subagent_type).toBe("Generalist");
  });

  it("never overwrites an explicit subagent_type", () => {
    const entries = [agentEntry("t_c1", { subagent_type: "fork", description: "x" })];
    const next = applyAgentIdentityToTranscript(entries, "c1", { name: "Generalist" });
    expect(JSON.parse(next[0]?.text ?? "{}").subagent_type).toBe("fork");
  });

  it("updates the backgrounded row too", () => {
    const entries = [agentEntry("b_c1", { status: "backgrounded", description: "x" })];
    const next = applyAgentIdentityToTranscript(entries, "c1", {
      model: "gemini-3-flash",
      name: "Generalist",
    });
    expect(JSON.parse(next[0]?.text ?? "{}").subagent_type).toBe("Generalist");
    expect(next[0]?.agentModel).toBe("gemini-3-flash");
  });

  it("returns the same array when nothing changes", () => {
    const entries = [agentEntry("t_other", { description: "x" })];
    expect(applyAgentIdentityToTranscript(entries, "c1", { name: "n" })).toBe(entries);
  });
});

describe("resolveToolCompletion", () => {
  it("carries a completed agent's identity only when the result supplies no replacement", () => {
    const entries = applyAgentIdentityToTranscript([agentEntry("b_c1", {})], "c1", {
      provider: "codex",
      model: "worker",
      signInId: "x2",
    });
    const input = { runningId: "t_c1", backgroundedId: "b_c1", resolved: agentEntry("r_c1", {}) };
    expect(resolveToolCompletion(entries, input)[0]).toMatchObject({
      agentRoute: { provider: "codex", model: "worker" },
      agentSignInId: "x2",
    });
    const [rerouted] = resolveToolCompletion(entries, {
      ...input,
      resolved: { ...input.resolved, agentRoute: { provider: "xai", model: "worker" } },
    });
    expect(rerouted?.agentSignInId).toBeUndefined();
  });

  it("tool completion resolves in place", () => {
    const entries = [agentEntry("b_c1", { status: "backgrounded" })];
    const resolved = agentEntry("r_c1", { status: "completed" });
    const next = resolveToolCompletion(entries, {
      runningId: "t_c1",
      backgroundedId: "b_c1",
      resolved,
    });
    expect(next.map((entry) => entry.id)).toEqual(["r_c1"]);
  });

  it("keeps the input and the agent's calls the running row knew, settled", () => {
    const running: TranscriptEntry = {
      id: "t_c1",
      kind: "tool",
      title: "Agent",
      text: '{"description":"probe"}',
      nested: [
        { toolName: "Bash", args: { command: "echo one\necho two" }, running: true },
        {
          toolName: "mcp__docs__search",
          args: { q: "x" },
          running: false,
          mcpIdentity: { server: "docs", tool: "search" },
        },
      ],
    };
    const resolved: TranscriptEntry = { id: "r_c1", kind: "tool", title: "Agent", text: "{}" };
    const [next] = resolveToolCompletion([running], {
      runningId: "t_c1",
      backgroundedId: "b_c1",
      resolved,
    });
    expect(next).toEqual({
      ...resolved,
      input: '{"description":"probe"}',
      nested: [
        { toolName: "Bash", args: { command: "echo one\necho two" }, running: false },
        {
          toolName: "mcp__docs__search",
          args: { q: "x" },
          running: false,
          mcpIdentity: { server: "docs", tool: "search" },
        },
      ],
    });
    expect(nestedCallsOf([running], "t_c1")).toEqual([
      { toolName: "Bash", args: { command: "echo one\necho two" } },
      {
        toolName: "mcp__docs__search",
        args: { q: "x" },
        mcpIdentity: { server: "docs", tool: "search" },
      },
    ]);
  });

  it("tool completion appends when no running entry exists", () => {
    const entries = [agentEntry("other", { status: "open" })];
    const resolved = agentEntry("r_c1", { status: "completed" });
    const next = resolveToolCompletion(entries, {
      runningId: "t_c1",
      backgroundedId: "b_c1",
      resolved,
    });
    expect(next.map((entry) => entry.id)).toEqual(["other", "r_c1"]);
  });
});

describe("rewriteClearedToolResults", () => {
  it("rewrites matching tool results", () => {
    const entries: TranscriptEntry[] = [
      { id: "r_c1", kind: "tool", title: "Bash", text: "big output" },
      { id: "r_c2", kind: "tool", title: "Bash", text: "other output" },
    ];
    const next = rewriteClearedToolResults(entries, new Set(["c1", "c2"]), "[cleared]");
    expect(next[0]?.text).toBe("[cleared]");
    expect(next[1]?.text).toBe("[cleared]");
  });
});
