import {
  PLUGIN_MUTATING_SUBCOMMANDS,
  type SlashCommand,
  type SlashKind,
} from "@/commands/catalog.ts";
import { handleAddDir } from "@/commands/handlers/add-dir.ts";
import { handleCd } from "@/commands/handlers/cd.ts";
import { handleCompact } from "@/commands/handlers/compact.ts";
import { handleComputerUse } from "@/commands/handlers/computer-use.ts";
import { handleContext } from "@/commands/handlers/context.ts";
import { handleCopy } from "@/commands/handlers/copy.ts";
import { handleEffort } from "@/commands/handlers/effort.ts";
import { handleFork } from "@/commands/handlers/fork.ts";
import { handleGoal } from "@/commands/handlers/goal.ts";
import { handleKeybindings } from "@/commands/handlers/keybindings.ts";
import { handleCode, handleOpen } from "@/commands/handlers/open-dir.ts";
import { handleMarketplace, handlePlugins } from "@/commands/handlers/plugins.ts";
import { handleQuorum } from "@/commands/handlers/quorum.ts";
import { handleReload } from "@/commands/handlers/reload.ts";
import { handleVoice } from "@/commands/handlers/voice.ts";
import type { SlashContext, SlashHandler, SlashResult } from "@/commands/types.ts";
import { signOutOfSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { ensureRuntimeModel, findModel, parseQualifiedRoute } from "@/engine/model/catalog.ts";
import { saveSettingChange } from "@/engine/settings/index.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  isSessionMemoryEnabled,
  setSessionMemoryEnabled,
} from "@/kernel/storage/memory/session-toggle.ts";
import { confirmExit } from "@/ui/panels/exit/string-view.ts";
import { setPendingPluginCommandResult } from "@/ui/panels/plugins/command-result.ts";

async function handleExit(
  _cmd: SlashCommand,
  _args: string,
  ctx: SlashContext,
): Promise<SlashResult> {
  // A worktree session's keep/remove prompt is its one question on the way out.
  if (ctx.session.worktree === null && !(await confirmExit("command"))) return { kind: "instant" };
  // If still inside an EnterWorktree session, prompt keep/remove (tmux
  // killed on remove, left running on keep) before tearing down the TUI.
  try {
    const { resolveWorktreeOnSessionExit } = await import(
      "@/engine/tools/builtins/worktree-session-exit.ts"
    );
    const result = await resolveWorktreeOnSessionExit(ctx.session);
    if (result.action === "cancel") return { kind: "instant" };
  } catch {
    // Best-effort — never block process exit on worktree cleanup failure.
  }
  ctx.exit();
  return { kind: "instant" };
}

function handleClear(cmd: SlashCommand, _args: string, ctx: SlashContext): SlashResult {
  ctx.clearTranscript();
  return { kind: "instant", command: cmd, feedback: "(no content)" };
}

function handleFast(cmd: SlashCommand, _args: string, ctx: SlashContext): SlashResult {
  const active = getProviderConfig(ctx.broker.read().provider);
  if (!active?.featureFlags?.fastMode) {
    return {
      kind: "toggle",
      command: cmd,
      feedback: `Fast mode is not available for ${providerDisplayName(ctx.broker.read().provider)}`,
    };
  }
  const state = ctx.broker.read();
  const next = !state.fastMode;
  return {
    kind: "toggle",
    command: cmd,
    feedback: next ? "Enabled fast mode" : "Disabled fast mode",
    pendingChange: { kind: "set_fast_mode", enabled: next },
  };
}

function toggleValue(args: string, current: boolean): boolean | null {
  const normalized = args.trim().toLowerCase();
  if (normalized.length === 0) return !current;
  if (normalized === "on") return true;
  if (normalized === "off") return false;
  return null;
}

function handleParallel(cmd: SlashCommand, args: string, ctx: SlashContext): SlashResult {
  const current = ctx.config?.parallelTasks ?? false;
  const enabled = toggleValue(args, current);
  if (enabled === null) {
    return { kind: "toggle", command: cmd, feedback: "Usage: /parallel [on|off]" };
  }
  void saveSettingChange({
    id: "parallelTasks",
    scope: { kind: "user" },
    patch: { parallelTasks: enabled },
  });
  return {
    kind: "toggle",
    command: cmd,
    feedback: `Parallel tasks ${enabled ? "enabled" : "disabled"}`,
  };
}

function handleToggleMemory(cmd: SlashCommand, _args: string, _ctx: SlashContext): SlashResult {
  const next = !isSessionMemoryEnabled();
  setSessionMemoryEnabled(next);
  return {
    kind: "toggle",
    command: cmd,
    feedback: next
      ? "Auto memory enabled for this session"
      : "Auto memory disabled for this session",
  };
}

function handleConfig(cmd: SlashCommand, args: string, ctx: SlashContext): SlashResult {
  const normalized = args.trim().toLowerCase();
  if (normalized === "details" || normalized === "detail") {
    ctx.openOverlay(cmd.name, "details");
    return { kind: "panel", command: cmd };
  }
  if (normalized === "config" || normalized === "settings") {
    ctx.openOverlay(cmd.name, "config");
    return { kind: "panel", command: cmd };
  }
  ctx.openOverlay(cmd.name);
  return { kind: "panel", command: cmd };
}

export function setModelFeedback(display: string): string {
  return `Set model to ${display}`;
}

export function keptModelFeedback(display: string): string {
  return `Kept model as ${display}`;
}

function handleModel(cmd: SlashCommand, args: string, ctx: SlashContext): SlashResult {
  const requested = args.trim();
  if (requested.length === 0) {
    ctx.openOverlay(cmd.name);
    return { kind: "panel", command: cmd };
  }
  const state = ctx.broker.read();
  const qualified = parseQualifiedRoute(requested);
  const targetProvider = qualified?.provider ?? state.provider;
  const targetModel = qualified?.model ?? requested;
  const resolved = findModel({ provider: targetProvider, model: targetModel });
  const entry = resolved ?? ensureRuntimeModel(targetModel, targetProvider);
  const provider = entry.provider;
  const providerLabel = providerDisplayName(provider);
  const display = resolved
    ? entry.displayName
    : `${entry.id} (custom — passed through to ${providerLabel})`;
  if (entry.id === state.model && provider === state.provider) {
    return { kind: "toggle", command: cmd, feedback: keptModelFeedback(entry.displayName) };
  }
  return {
    kind: "toggle",
    command: cmd,
    feedback: setModelFeedback(display),
    pendingChange: {
      kind: "set_model",
      provider,
      model: entry.id,
      requestedModel: requested,
      persistDefault: true,
    },
  };
}

function handleBtw(cmd: SlashCommand, args: string, ctx: SlashContext): SlashResult {
  const question = args.trim();
  if (question.length === 0) {
    if (ctx.reopenBtwMode?.()) {
      return { kind: "instant", command: cmd };
    }
    return { kind: "instant", command: cmd, feedback: "Usage: /btw <your question>" };
  }
  ctx.enterBtwMode?.(question);
  return { kind: "instant", command: cmd };
}

function handleLogout(cmd: SlashCommand, _args: string, ctx: SlashContext): SlashResult {
  const provider = ctx.broker.read().provider;
  void signOutOfSessionSignIn(ctx.session.id, provider).catch(() => {});
  return {
    kind: "auth",
    command: cmd,
    feedback: `Signed out of ${providerDisplayName(provider)}.`,
  };
}

function defaultInstant(cmd: SlashCommand): SlashResult {
  return { kind: "instant", command: cmd };
}

function defaultToggle(cmd: SlashCommand): SlashResult {
  return { kind: "toggle", command: cmd, feedback: `${cmd.name} toggled` };
}

function defaultPanel(cmd: SlashCommand, _args: string, ctx: SlashContext): SlashResult {
  ctx.openOverlay(cmd.name);
  return { kind: "panel", command: cmd };
}

function defaultAnchor(cmd: SlashCommand): SlashResult {
  return { kind: "anchor", command: cmd };
}

// A skill and a workflow command carry no feedback of their own: the dispatcher
// resolves their words and those words become the turn, which is the answer the
// reader sees.
function defaultSkill(cmd: SlashCommand): SlashResult {
  return { kind: "skill", command: cmd };
}

function defaultWorkflow(cmd: SlashCommand): SlashResult {
  return { kind: "workflow", command: cmd };
}

function defaultAuth(cmd: SlashCommand, _args: string, ctx: SlashContext): SlashResult {
  ctx.openOverlay(cmd.name);
  return { kind: "auth", command: cmd };
}

function defaultExternal(cmd: SlashCommand): SlashResult {
  return { kind: "external", command: cmd, feedback: `${cmd.name} — external` };
}

export const HANDLERS: Record<string, SlashHandler> = {
  exit: handleExit,
  quit: handleExit,
  clear: handleClear,
  fast: handleFast,
  parallel: handleParallel,
  "toggle-memory": handleToggleMemory,
  copy: handleCopy,
  effort: handleEffort,
  config: handleConfig,
  context: handleContext,
  goal: handleGoal,
  compact: handleCompact,
  model: handleModel,
  keybindings: handleKeybindings,
  "add-dir": handleAddDir,
  reload: handleReload,
  cd: handleCd,
  open: (cmd, args, ctx) => handleOpen(cmd, args, ctx),
  code: (cmd, args, ctx) => handleCode(cmd, args, ctx),
  quorum: handleQuorum,
  logout: handleLogout,
  btw: handleBtw,
  sidequest: handleBtw,
  fork: handleFork,
  voice: handleVoice,
  "computer-use": handleComputerUse,
  plugins: async (cmd, args, ctx) => {
    if (args.trim() === "") {
      ctx.openOverlay("plugins");
      return { kind: "panel", command: cmd };
    }
    const result = await handlePlugins(args);
    const sub = args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    // Mutating plugin ops open the panel with the result rendered inside it
    // (command feedback lives in the Plugins overlay).
    // Non-mutating list / marketplace list keep printing to the transcript.
    if (PLUGIN_MUTATING_SUBCOMMANDS.includes(sub) && result.feedback) {
      setPendingPluginCommandResult(result.feedback);
      ctx.openOverlay?.("plugins");
      return { kind: "panel", command: cmd };
    }
    return { ...result, command: cmd };
  },
  marketplace: async (_cmd, args) => handleMarketplace(args),
};

export const DEFAULT_BY_KIND: Record<SlashKind, SlashHandler> = {
  instant: (cmd) => defaultInstant(cmd),
  toggle: (cmd) => defaultToggle(cmd),
  panel: defaultPanel,
  anchor: (cmd) => defaultAnchor(cmd),
  skill: (cmd) => defaultSkill(cmd),
  workflow: (cmd) => defaultWorkflow(cmd),
  auth: defaultAuth,
  external: (cmd) => defaultExternal(cmd),
};
