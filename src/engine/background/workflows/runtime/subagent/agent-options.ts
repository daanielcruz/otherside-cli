import { cloneWorkflowBoundaryValue } from "@/engine/background/workflows/runtime/sandbox/clone.ts";
import { EFFORT_LEVEL_VALUES, type EffortLevel } from "@/kernel/std/types/effort.ts";
import { trimmedStringOrUndefined } from "@/kernel/std/value-guards.ts";

export interface ParsedAgentInput {
  subagentType: string | null;
  description?: string;
  prompt: string | null;
  runInBackground: boolean;
  name?: string;
  isolation?: "worktree";
}

export interface WorkflowAgentOptions {
  label?: string;
  phase?: string;
  schema?: unknown;
  throwOnError?: boolean;
  model?: string;
  effort?: EffortLevel;
  provider?: string;
  agentType?: string;
  isolation?: "worktree";
  key?: string;
  routeIdentity?: boolean;
}

interface WorkflowAgentOptionDescriptor {
  name: keyof WorkflowAgentOptions;
  /** TypeScript value rendered in the agent() signature shown to the model. */
  signatureType: string;
  /** Shown in the agent() signature only while Multi-provider is on. */
  multiProviderOnly?: true;
  /** Participates in the v5 compatibility digest. */
  cacheKeyParticipating?: boolean;
  semanticIdentity?: boolean;
  parse: (raw: Record<string, unknown>, out: WorkflowAgentOptions) => void;
}

type WorkflowStringOptionName = "label" | "phase" | "model" | "provider" | "agentType" | "key";

function readNonEmptyString(
  name: WorkflowStringOptionName,
): WorkflowAgentOptionDescriptor["parse"] {
  return (raw, out) => {
    const value = trimmedStringOrUndefined(raw[name]);
    if (value !== undefined) out[name] = value;
  };
}

// Single source of truth for the workflow agent() option set. Drives the parser
// (readAgentOptions), the resume cache key (WORKFLOW_AGENT_CACHE_KEYS), and the
// agent() signature rendered into the Workflow tool description. Adding an option
// is one entry here — not an edit across parser, cache-key, and description.
export const WORKFLOW_AGENT_OPTIONS: readonly WorkflowAgentOptionDescriptor[] = [
  { name: "label", signatureType: "string", parse: readNonEmptyString("label") },
  { name: "phase", signatureType: "string", parse: readNonEmptyString("phase") },
  { name: "key", signatureType: "string", parse: readNonEmptyString("key") },
  {
    name: "routeIdentity",
    signatureType: "boolean",
    parse: (raw, out) => {
      if (typeof raw.routeIdentity === "boolean") out.routeIdentity = raw.routeIdentity;
    },
  },
  {
    name: "schema",
    signatureType: "object",
    cacheKeyParticipating: true,
    semanticIdentity: true,
    parse: (raw, out) => {
      if (raw.schema !== undefined) out.schema = cloneWorkflowBoundaryValue(raw.schema);
    },
  },
  {
    name: "throwOnError",
    signatureType: "boolean",
    cacheKeyParticipating: true,
    parse: (raw, out) => {
      if (typeof raw.throwOnError === "boolean") out.throwOnError = raw.throwOnError;
    },
  },
  {
    name: "model",
    signatureType: "string",
    cacheKeyParticipating: true,
    parse: readNonEmptyString("model"),
  },
  {
    name: "effort",
    signatureType: "string",
    cacheKeyParticipating: true,
    parse: (raw, out) => {
      if (EFFORT_LEVEL_VALUES.some((effort) => effort === raw.effort)) {
        out.effort = raw.effort as EffortLevel;
      }
    },
  },
  {
    name: "provider",
    signatureType: "string",
    multiProviderOnly: true,
    cacheKeyParticipating: true,
    parse: readNonEmptyString("provider"),
  },
  {
    name: "isolation",
    signatureType: "'worktree'",
    cacheKeyParticipating: true,
    semanticIdentity: true,
    parse: (raw, out) => {
      if (raw.isolation === "worktree") out.isolation = "worktree";
    },
  },
  {
    name: "agentType",
    signatureType: "string",
    cacheKeyParticipating: true,
    semanticIdentity: true,
    parse: readNonEmptyString("agentType"),
  },
];

export const WORKFLOW_AGENT_CACHE_KEYS: readonly (keyof WorkflowAgentOptions)[] =
  WORKFLOW_AGENT_OPTIONS.filter((option) => option.cacheKeyParticipating).map(
    (option) => option.name,
  );

export const WORKFLOW_AGENT_IDENTITY_KEYS = WORKFLOW_AGENT_OPTIONS.filter(
  (option) => option.semanticIdentity,
).map((option) => option.name);

export function renderWorkflowAgentSignature(multiProvider = false): string {
  const fields = WORKFLOW_AGENT_OPTIONS.filter(
    (option) => multiProvider || option.multiProviderOnly !== true,
  )
    .map((option) => `${option.name}?: ${option.signatureType}`)
    .join(", ");
  return `agent(prompt: string, opts?: {${fields}})`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readAgentOptions(raw: unknown): WorkflowAgentOptions {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: WorkflowAgentOptions = {};
  for (const option of WORKFLOW_AGENT_OPTIONS) option.parse(obj, out);
  return out;
}
