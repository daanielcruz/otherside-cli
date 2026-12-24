import { describe, expect, it } from "bun:test";
import { bundledWorkflowMultiProvider } from "@/engine/background/workflows/bundled/index.ts";
import { QUORUM_WORKFLOW } from "@/engine/background/workflows/bundled/quorum.ts";
import type { QuorumRequest } from "@/engine/background/workflows/bundled/quorum-seats.ts";
import { compileWorkflowProgram } from "@/engine/background/workflows/runtime/compiler/compile.ts";
import { parseWorkflowScript } from "@/engine/background/workflows/runtime/parser/meta.ts";
import { runWorkflowVm } from "@/engine/background/workflows/runtime/runner/vm-runner.ts";

interface AgentCall {
  prompt: string;
  label: string;
  phase: string;
  provider: string;
  model: string;
  agentType: string;
}

function reply(opts: { label: string; phase: string }): unknown {
  const { label, phase } = opts;
  if (phase === "Answer") {
    return {
      answer: `answer by ${label}`,
      claims: [{ claim: `claim by ${label}`, basis: "reasoned" }],
      confidence: 60,
    };
  }
  if (phase === "Review" && label === "skeptic") {
    return {
      reviews: [
        { label: "Answer A", strongestObjection: "objection to A" },
        { label: "Answer B", strongestObjection: "objection to B" },
      ],
      ranking: ["Answer B", "Answer A"],
    };
  }
  if (phase === "Review" && label === "verifier") {
    return {
      checks: [
        { label: "Answer A", claim: "claim A", status: "refuted", evidence: "src/a.ts:1" },
        { label: "Answer B", claim: "claim B", status: "verified", evidence: "src/b.ts:2" },
      ],
    };
  }
  if (phase === "Review") {
    return { verdict: "NEEDS_WORK", strongestObjection: `objection from ${label}`, issues: [] };
  }
  if (phase === "Rebuttal") {
    return {
      answer: `revised by ${label}`,
      changes: [{ what: "a point", because: "a named argument" }],
      maintained: [],
      confidence: 75,
    };
  }
  return {
    recommendation: "the synthesis",
    confidence: { level: "medium", why: "half the claims are checked" },
    consensus: [],
    disagreements: [],
  };
}

async function runQuorum(args: unknown) {
  const parsed = parseWorkflowScript(QUORUM_WORKFLOW.script);
  const compiled = compileWorkflowProgram(parsed.body);
  if (!compiled.ok) throw new Error(compiled.error);
  const calls: AgentCall[] = [];
  const result = await runWorkflowVm(compiled.vmScript, {
    args,
    hooks: {
      agent: async (prompt, options) => {
        const opts = options as Omit<AgentCall, "prompt">;
        calls.push({ prompt, ...opts });
        return reply(opts);
      },
      parallel: async (thunks) =>
        Promise.all((thunks as (() => Promise<unknown>)[]).map((thunk) => thunk())),
    },
  });
  return { calls, result: result.result as Record<string, unknown>, error: result.error };
}

const SEATS_5: QuorumRequest["seats"] = [
  { role: "proponent-a", provider: "anthropic", model: "opus" },
  { role: "proponent-b", provider: "codex", model: "astra" },
  { role: "skeptic", provider: "zai", model: "glm-main" },
  { role: "verifier", provider: "deepseek", model: "flash" },
  { role: "chair", provider: "antigravity", model: "carbon" },
];

describe("quorum workflow", () => {
  it("runs every seat on the model the user assigned, read-only", async () => {
    const { calls, error } = await runQuorum({ prompt: "Which cache?", size: 5, seats: SEATS_5 });
    expect(error).toBeUndefined();
    expect(calls.map((call) => `${call.phase}:${call.label}`).sort()).toEqual(
      [
        "Answer:proponent-a",
        "Answer:proponent-b",
        "Review:skeptic",
        "Review:verifier",
        "Rebuttal:proponent-a",
        "Rebuttal:proponent-b",
        "Synthesis:chair",
      ].sort(),
    );
    for (const call of calls) {
      const seat = SEATS_5.find((s) => s.role === call.label);
      expect({ provider: call.provider, model: call.model }).toEqual({
        provider: seat?.provider ?? "",
        model: seat?.model ?? "",
      });
      expect(call.agentType).toBe("plan");
    }
  });

  it("writes the first answers apart and reviews them without their authors", async () => {
    const { calls } = await runQuorum({ prompt: "Which cache?", size: 5, seats: SEATS_5 });
    for (const answer of calls.filter((call) => call.phase === "Answer")) {
      expect(answer.prompt).not.toContain("answer by");
    }
    for (const review of calls.filter((call) => call.phase === "Review")) {
      expect(review.prompt).toContain("Answer A");
      expect(review.prompt).toContain("Answer B");
      for (const seat of SEATS_5) {
        expect(review.prompt).not.toContain(seat.provider);
        expect(review.prompt).not.toContain(seat.model);
      }
    }
  });

  it("puts each proponent in front of the objections and fact checks on its own answer", async () => {
    const { calls, result } = await runQuorum({ prompt: "Which cache?", size: 5, seats: SEATS_5 });
    const seats = result.seats as { role: string; answerLabel?: string }[];
    for (const role of ["proponent-a", "proponent-b"]) {
      const letter = seats.find((seat) => seat.role === role)?.answerLabel?.slice(-1);
      const rebuttal = calls.find((call) => call.phase === "Rebuttal" && call.label === role);
      expect(rebuttal?.prompt).toContain(`objection to ${letter}`);
      expect(rebuttal?.prompt).toContain(`claim ${letter}`);
      expect(rebuttal?.prompt).toContain("Change a position only for a specific argument");
    }
    const chair = calls.find((call) => call.phase === "Synthesis");
    expect(chair?.prompt).toContain("revised by");
    expect(chair?.prompt).toContain("never by how many answers hold them");
    expect(result.report).toMatchObject({ recommendation: "the synthesis" });
  });

  it("with two seats, revises one answer against its critic and has no chair", async () => {
    const { calls, result } = await runQuorum({
      prompt: "Is the lock safe?",
      size: 2,
      seats: [
        { role: "proponent-a", provider: "anthropic", model: "opus" },
        { role: "critic", provider: "codex", model: "astra" },
      ],
    });
    expect(calls.map((call) => `${call.phase}:${call.label}`)).toEqual([
      "Answer:proponent-a",
      "Review:critic",
      "Rebuttal:proponent-a",
    ]);
    expect(calls[2]?.prompt).toContain("objection from critic");
    expect(result.final).toMatchObject({ answer: "revised by proponent-a" });
  });

  it("with three seats, has each proponent review the other's answer", async () => {
    const { calls } = await runQuorum({
      prompt: "Which queue?",
      size: 3,
      seats: [
        { role: "proponent-a", provider: "anthropic", model: "opus" },
        { role: "proponent-b", provider: "codex", model: "astra" },
        { role: "chair", provider: "zai", model: "glm-main" },
      ],
    });
    const reviewOf = (role: string) =>
      calls.find((call) => call.phase === "Review" && call.label === role)?.prompt ?? "";
    expect(reviewOf("proponent-a")).toContain("answer by proponent-b");
    expect(reviewOf("proponent-a")).not.toContain("answer by proponent-a");
    expect(reviewOf("proponent-b")).toContain("answer by proponent-a");
    expect(calls.filter((call) => call.phase === "Synthesis")).toHaveLength(1);
  });

  it("reads a setup that arrived quoted as a JSON string", async () => {
    const setup = { prompt: "Which cache?", size: 5, seats: SEATS_5 };
    const { calls, result } = await runQuorum(JSON.stringify(setup));
    expect(result.error).toBeUndefined();
    expect(calls.filter((call) => call.phase === "Synthesis")).toHaveLength(1);
  });

  it("says what it got when the arguments are not the setup", async () => {
    const { calls, result } = await runQuorum("not json");
    expect(calls).toEqual([]);
    expect(String(result.error)).toContain("got a string that is not that object");
  });

  it("refuses seats that do not match the size", async () => {
    const { calls, result } = await runQuorum({ prompt: "Q", size: 4, seats: SEATS_5 });
    expect(calls).toEqual([]);
    expect(String(result.error)).toContain("do not match a quorum of 4");
  });

  it("runs with Multi-provider on whatever the session's setting, and only as shipped", () => {
    expect(bundledWorkflowMultiProvider(QUORUM_WORKFLOW.script)).toBe(true);
    expect(bundledWorkflowMultiProvider(`${QUORUM_WORKFLOW.script}\n// edited`)).toBe(false);
  });
});
