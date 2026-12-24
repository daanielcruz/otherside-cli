import { backgroundShellsDisabled } from "@/engine/tools/builtins/background.ts";
import type { ToolSchema } from "@/engine/tools/contract.ts";
import { applyTokens } from "@/harness/composer/tokens.ts";
import tool from "@/harness/tools/Monitor/tool.json" with { type: "json" };
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

const MS_PER_MINUTE = 60_000;
/** How long a monitor may run when someone is at the terminal. */
const ATTENDED_MAX_TIMEOUT_MS = 1_800_000;
/** A run nobody watches ends soon after its answer, so its monitors end sooner too. */
const UNATTENDED_MAX_TIMEOUT_MS = 600_000;

/** The longest a monitor runs; a longer `timeout_ms` is cut to this. */
export function maxMonitorTimeoutMs(): number {
  const runtime = getRuntimeKind();
  return runtime === "print" || runtime === "piped"
    ? UNATTENDED_MAX_TIMEOUT_MS
    : ATTENDED_MAX_TIMEOUT_MS;
}

// A single wait is a background command when background shells run, and a
// foreground loop when they do not.
function singleWaitText(): keyof typeof tool.singleWait {
  return backgroundShellsDisabled() ? "foreground" : "background";
}

export function getMonitorDescription(): string {
  const wait = singleWaitText();
  return applyTokens(tool.description, {
    "{{SINGLE_WAIT}}": tool.singleWait[wait],
    "{{SINGLE_WAIT_SHORT}}": tool.singleWaitShort[wait],
    "{{MAX_TIMEOUT_MINUTES}}": String(Math.round(maxMonitorTimeoutMs() / MS_PER_MINUTE)),
  });
}

// One schema per cap, so a session keeps the same object across turns.
const inputSchemaByCap = new Map<number, Record<string, unknown>>();

function resolvedInputSchema(): Record<string, unknown> {
  const cap = maxMonitorTimeoutMs();
  let schema = inputSchemaByCap.get(cap);
  if (schema === undefined) {
    schema = JSON.parse(
      applyTokens(JSON.stringify(tool.inputSchema), { "{{MAX_TIMEOUT_MS}}": String(cap) }),
    ) as Record<string, unknown>;
    inputSchemaByCap.set(cap, schema);
  }
  return schema;
}

export const MonitorSchema: ToolSchema = {
  name: tool.name,
  description: "",
  get inputSchema() {
    return resolvedInputSchema();
  },
};
