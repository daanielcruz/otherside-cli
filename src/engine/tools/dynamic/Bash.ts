import { getSandboxSettings } from "@/engine/sandbox/manager.ts";
import {
  backgroundDeadlineApplies,
  defaultBackgroundTimeoutMs,
  defaultShellTimeoutMs,
  getMaxBackgroundTimeoutMs,
  getMaxBashTimeoutMs,
} from "@/engine/tools/_infra/command-analysis/timeouts.ts";
import {
  backgroundShellsDisabled,
  runsMainBashInBackground,
} from "@/engine/tools/builtins/background.ts";
import type { ToolSchema } from "@/engine/tools/contract.ts";
import { applyTokens } from "@/harness/composer/tokens.ts";
import {
  type BashTimeoutLimits,
  bashTimeoutTokens,
  buildBashDescription,
} from "@/harness/tools/Bash/description.ts";
import tool from "@/harness/tools/Bash/tool.json" with { type: "json" };

const TIMEOUT_NUMBERS = {
  defaultTimeoutMs: defaultShellTimeoutMs(),
  maxTimeoutMs: getMaxBashTimeoutMs(),
  defaultBackgroundTimeoutMs: defaultBackgroundTimeoutMs(),
  maxBackgroundTimeoutMs: getMaxBackgroundTimeoutMs(),
};

// Whether background shells run under a time limit is known only once the
// session's runtime is set, so the texts read it when they are built.
function timeoutLimits(): BashTimeoutLimits {
  return { ...TIMEOUT_NUMBERS, backgroundDeadline: backgroundDeadlineApplies() };
}

function patchSchemaTokens<T>(node: T, tokens: Record<string, string>): T {
  if (typeof node === "string") return applyTokens(node, tokens) as unknown as T;
  if (Array.isArray(node))
    return node.map((item) => patchSchemaTokens(item, tokens)) as unknown as T;
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = patchSchemaTokens(value, tokens);
    }
    return out as unknown as T;
  }
  return node;
}

// One schema per answer, so a session keeps the same object across turns.
const inputSchemaByDeadline = new Map<boolean, Record<string, unknown>>();
let mainBackgroundInputSchema: Record<string, unknown> | undefined;

function resolvedInputSchema(): Record<string, unknown> {
  const limits = timeoutLimits();
  let schema = inputSchemaByDeadline.get(limits.backgroundDeadline);
  if (schema === undefined) {
    schema = patchSchemaTokens(tool.inputSchema, bashTimeoutTokens(limits, "parameter"));
    inputSchemaByDeadline.set(limits.backgroundDeadline, schema);
  }
  return schema;
}

export function buildBashInputSchema(mainAgent = true): Record<string, unknown> {
  if (!runsMainBashInBackground(mainAgent)) return resolvedInputSchema();
  if (mainBackgroundInputSchema === undefined) {
    const schema = structuredClone(tool.inputSchema) as {
      properties: Record<string, unknown>;
    } & Record<string, unknown>;
    delete schema.properties.timeout;
    delete schema.properties.run_in_background;
    mainBackgroundInputSchema = schema;
  }
  return mainBackgroundInputSchema;
}

function includeGitInstructions(): boolean {
  return process.env.OTHERSIDE_DISABLE_GIT_INSTRUCTIONS !== "1";
}

export function getBashPrompt(opts: { lean?: boolean; mainAgent?: boolean } = {}): string {
  const mainAgent = opts.mainAgent ?? true;
  return buildBashDescription({
    ...(opts.lean !== undefined ? { lean: opts.lean } : {}),
    sandbox: getSandboxSettings(),
    includeGit: includeGitInstructions(),
    backgroundEnabled: !backgroundShellsDisabled(),
    alwaysBackground: runsMainBashInBackground(mainAgent),
    ...timeoutLimits(),
  });
}

export function getBashSchema(): ToolSchema {
  return { ...BashSchema, description: getBashPrompt() };
}

export const BashSchema: ToolSchema = {
  name: tool.name,
  description: "",
  get inputSchema() {
    return resolvedInputSchema();
  },
};
