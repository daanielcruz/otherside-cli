import { asEffortLevel, type EffortLevel } from "@/kernel/std/types/effort.ts";
import { trimmedStringOrUndefined } from "@/kernel/std/value-guards.ts";

export interface ParsedAgentInput {
  subagentType: string | null;
  description?: string;
  prompt: string | null;
  runInBackground: boolean;
  model?: string;
  provider?: string;
  effort?: EffortLevel;
  isolation?: "worktree" | "remote";
  validationError?: string;
}

interface AgentOptionDescriptor {
  /** Wire property name in the Agent tool inputSchema (Agent/tool.json). */
  name: string;
  /** Exposed on the provider wire schema only while Multi-provider is on. */
  multiProviderOnly?: true;
  parse: (raw: Record<string, unknown>, out: ParsedAgentInput) => void;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

// Single source of truth for the Agent tool's option set. Drives the handler
// parser (parseAgentInput) and the Multi-provider-only fields the translator exposes.
// The wire schema itself stays in Agent/tool.json — the names here are pinned to
// its properties by agent.test.ts so the two cannot drift. Adding an option is
// one entry here plus its schema property, not a parser/schema hunt.
export const AGENT_OPTIONS: readonly AgentOptionDescriptor[] = [
  {
    name: "description",
    parse: (raw, out) => {
      if (typeof raw.description === "string") out.description = raw.description;
    },
  },
  {
    name: "prompt",
    parse: (raw, out) => {
      out.prompt = firstNonEmptyString(raw.prompt, raw.task_description, raw.description);
    },
  },
  {
    name: "subagent_type",
    parse: (raw, out) => {
      out.subagentType = trimmedStringOrUndefined(raw.subagent_type) ?? null;
    },
  },
  {
    name: "run_in_background",
    parse: (raw, out) => {
      if (typeof raw.run_in_background === "boolean") out.runInBackground = raw.run_in_background;
    },
  },
  {
    name: "model",
    parse: (raw, out) => {
      const model = trimmedStringOrUndefined(raw.model);
      if (model !== undefined) out.model = model;
    },
  },
  {
    name: "provider",
    multiProviderOnly: true,
    parse: (raw, out) => {
      const provider = trimmedStringOrUndefined(raw.provider);
      if (provider !== undefined) out.provider = provider;
    },
  },
  {
    name: "effort",
    parse: (raw, out) => {
      const effort = asEffortLevel(raw.effort);
      if (effort !== undefined) out.effort = effort;
    },
  },
  {
    name: "isolation",
    parse: (raw, out) => {
      if (raw.isolation === "worktree" || raw.isolation === "remote") {
        out.isolation = raw.isolation;
      }
    },
  },
];

/** The Agent options the provider wire schema leaves out for this Multi-provider state. */
export function agentFieldsWithheld(multiProvider: boolean): readonly string[] {
  if (multiProvider) return [];
  return AGENT_OPTIONS.filter((option) => option.multiProviderOnly).map((option) => option.name);
}

export function parseAgentInput(raw: unknown): ParsedAgentInput {
  const out: ParsedAgentInput = { subagentType: null, prompt: null, runInBackground: false };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const option of AGENT_OPTIONS) option.parse(obj, out);
  return out;
}
