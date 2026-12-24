import type { SlashCommand } from "@/commands/catalog.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import {
  defaultEffortForModel,
  effortLevelDescription,
  effortLevelsForModel,
  modelDisplayWithContext,
} from "@/engine/model/catalog.ts";
import { DEFAULT_CONFIG, updateConfig } from "@/kernel/config/config.ts";
import { type EffortLevel, isEffortLevel } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

export function setEffortFeedback(level: EffortLevel, persistDefault = true): string {
  const description = effortLevelDescription(level);
  const scope = persistDefault ? "saved as your default for new sessions" : "this session only";
  return `Set effort level to ${level} (${scope}): ${description}`;
}

export function ultracodeFeedback(enabled: boolean, effort: EffortLevel | null): string {
  const effortNote = effort ? ` Effort stays ${effort}.` : "";
  if (!enabled) return `Ultracode off.${effortNote}`;
  return `Ultracode on (this session only): dynamic workflows on every task.${effortNote}`;
}

export function handleEffort(cmd: SlashCommand, args: string, ctx: SlashContext): SlashResult {
  if (!args) {
    ctx.openOverlay(cmd.name);
    return { kind: "panel", command: cmd };
  }
  const normalized = args.toLowerCase().trim();
  const state = ctx.broker.read();
  const levels = effortLevelsForModel({ provider: state.provider, model: state.model });
  const ultracodeAvailable = isWorkflowEnabled(ctx.config ?? DEFAULT_CONFIG);
  const options = [...levels, "auto", ...(ultracodeAvailable ? ["ultracode [on|off]"] : [])];
  if (normalized === "help" || normalized === "-h" || normalized === "--help") {
    return {
      kind: "panel",
      command: cmd,
      feedback: `Usage: /effort [${options.join("|")}]`,
    };
  }
  if (normalized === "current" || normalized === "status") {
    if (levels.length === 0) {
      return {
        kind: "panel",
        command: cmd,
        feedback: `Effort controls are not available for ${providerDisplayName(state.provider)} ${modelDisplayWithContext({ provider: state.provider, model: state.model })}.`,
      };
    }
    return {
      kind: "panel",
      command: cmd,
      feedback: `Current effort level: ${state.effort} (${effortLevelDescription(state.effort ?? levels[0] ?? "high")})`,
    };
  }
  if (normalized === "auto" || normalized === "unset") {
    if (levels.length === 0) {
      return {
        kind: "panel",
        command: cmd,
        feedback: `Effort controls are not available for ${providerDisplayName(state.provider)}.`,
      };
    }
    void updateConfig((current) => {
      delete current.effortLevel;
    });
    const effort = defaultEffortForModel({ provider: state.provider, model: state.model });
    return {
      kind: "panel",
      command: cmd,
      feedback: "Effort level set to auto",
      pendingChange: { kind: "set_effort", effort },
    };
  }
  if (["ultracode", "ultracode on", "ultracode off"].includes(normalized)) {
    const enabled = normalized !== "ultracode off";
    if (enabled && !ultracodeAvailable) {
      return {
        kind: "panel",
        command: cmd,
        feedback: `Ultracode needs dynamic workflows enabled (see /config). Valid options are: ${options.join(", ")}`,
      };
    }
    const desired = ctx.config?.ultracodeEffort ?? "high";
    const unchangedEffort = enabled && state.effort === desired ? state.effort : null;
    return {
      kind: "panel",
      command: cmd,
      feedback: ultracodeFeedback(enabled, unchangedEffort),
      pendingChange: { kind: "set_ultracode", enabled },
    };
  }
  if (!isEffortLevel(normalized)) {
    return {
      kind: "panel",
      command: cmd,
      feedback: `Invalid argument: ${args}. Valid options are: ${options.join(", ")}`,
    };
  }
  if (!levels.includes(normalized)) {
    const available = levels.length > 0 ? levels.join(", ") : "none";
    return {
      kind: "panel",
      command: cmd,
      feedback: `Effort level ${normalized} is not available for ${providerDisplayName(state.provider)} ${modelDisplayWithContext({ provider: state.provider, model: state.model })}. Available: ${available}.`,
    };
  }
  void updateConfig((current) => {
    current.effortLevel = normalized;
  });
  return {
    kind: "panel",
    command: cmd,
    feedback: setEffortFeedback(normalized),
    pendingChange: { kind: "set_effort", effort: normalized },
  };
}
