import {
  openSessionSignInId,
  type SessionSignInDetail,
  sessionSignInDetails,
} from "@/engine/accounts/session-sign-in.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { effortLevelsForModel, findModel } from "@/engine/model/catalog.ts";
import { DEFAULT_OUTPUT_STYLE } from "@/harness/routines/output-styles/built-in.ts";
import { capitalize } from "@/kernel/std/text/text.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { PermissionMode } from "@/kernel/std/types/request.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import { providerBadge } from "@/ui/chrome/sign-in-name.ts";

export interface StatuslineInput {
  session_id: string;
  cwd: string;
  provider: {
    id: ProviderId;
    display_name: string;
  };
  /** The session's extra sign-in of its provider; absent on the standard sign-in. */
  sign_in?: SessionSignInDetail;
  model: {
    id: string;
    display_name: string;
  };
  workspace: {
    current_dir: string;
    project_dir: string;
    added_dirs: string[];
  };
  version: string;
  permission_mode: PermissionMode;
  yolo: boolean;
  output_style: {
    name: string;
  };
  cost: {
    total_cost_usd: number;
    total_duration_ms: number;
    total_api_duration_ms: number;
    total_lines_added: number;
    total_lines_removed: number;
  };
  context_window: {
    total_input_tokens: number;
    total_output_tokens: number;
    context_tokens?: number;
    context_window_size: number;
    current_usage: null | {
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    };
    used_percentage: number;
    remaining_percentage: number;
  };
}

export interface BuildStatuslineInputArgs {
  state: BrokerState;
  sessionId: string;
  /** An agent with no confirmed extra passes null; only the main thread reads the session. */
  agentSignIn?: SessionSignInDetail | null;
  version: string;
  cwd: string;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheCreationInputTokens?: number | undefined;
  cacheReadInputTokens?: number | undefined;
  contextTokens?: number | undefined;
  costUsd?: number | undefined;
  durationMs?: number | undefined;
  outputStyle?: string | undefined;
}

export function buildStatuslineInput({
  state,
  sessionId,
  agentSignIn,
  version,
  cwd,
  inputTokens = 0,
  outputTokens = 0,
  cacheCreationInputTokens = 0,
  cacheReadInputTokens = 0,
  contextTokens,
  costUsd = 0,
  durationMs = 0,
  outputStyle = DEFAULT_OUTPUT_STYLE,
}: BuildStatuslineInputArgs): StatuslineInput {
  const model = findModel({ provider: state.provider, model: state.model });
  const contextWindowSize = model?.contextWindow ?? 200_000;
  const totalInput = inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
  const contextUsed = contextTokens ?? totalInput + outputTokens;
  const usedPercentage =
    contextWindowSize > 0 ? Math.min(100, Math.round((contextUsed / contextWindowSize) * 100)) : 0;
  const baseName = model?.displayName ?? state.model;
  const kimiSuffix = state.provider === "kimi" ? `${baseName} Thinking` : baseName;
  const displayName = displayModelName(state, kimiSuffix);
  const signIn = agentSignIn === undefined ? sessionSignIn(sessionId, state.provider) : agentSignIn;
  return {
    session_id: sessionId,
    cwd,
    provider: {
      id: state.provider,
      display_name: providerDisplayName(state.provider),
    },
    ...(signIn ? { sign_in: signIn } : {}),
    model: {
      id: state.model,
      display_name: displayName,
    },
    workspace: {
      current_dir: cwd,
      project_dir: cwd,
      added_dirs: [],
    },
    version,
    permission_mode: state.permissionMode,
    yolo: state.permissionMode === "yolo",
    output_style: {
      name: outputStyle,
    },
    cost: {
      total_cost_usd: costUsd,
      total_duration_ms: durationMs,
      total_api_duration_ms: durationMs,
      total_lines_added: 0,
      total_lines_removed: 0,
    },
    context_window: {
      ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
      total_input_tokens: totalInput,
      total_output_tokens: outputTokens,
      context_window_size: contextWindowSize,
      current_usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_creation_input_tokens: cacheCreationInputTokens,
        cache_read_input_tokens: cacheReadInputTokens,
      },
      used_percentage: usedPercentage,
      remaining_percentage: Math.max(0, 100 - usedPercentage),
    },
  };
}

/** The session's extra sign-in of `provider` as the status line input names it, or none. */
function sessionSignIn(sessionId: string, provider: ProviderId): SessionSignInDetail | undefined {
  const id = sessionId === "" ? null : openSessionSignInId(sessionId, provider);
  if (id === null) return undefined;
  return sessionSignInDetails({ [provider]: id })[provider];
}

export function renderNativeStatusline(
  input: StatuslineInput,
  options?: { routePending: boolean },
): string {
  const used =
    input.context_window.context_tokens ??
    input.context_window.total_input_tokens + input.context_window.total_output_tokens;
  const available = Math.max(0, input.context_window.context_window_size - used);
  const badge = options?.routePending ? "" : providerBadge(input.provider.id, input.sign_in);
  return [
    ...(badge ? [`${badge} ${input.model.display_name}`] : []),
    `${formatTokens(available, input.context_window.context_window_size)} available`,
    `${input.context_window.used_percentage}% used`,
  ].join(" · ");
}

// Transient notice shown for a few seconds at session start while Multi-provider
// is on, and whenever it is turned on or off; it never renders as a permanent label.
function multiProviderNoticeText(on: boolean, kind: "startup" | "switch"): string | null {
  if (kind === "startup") return on ? "Multi-provider is on" : null;
  return on ? "Multi-provider turned on" : "Multi-provider turned off";
}

// Session-scoped dedup: the notice fires on the first observation of the
// session (startup) and on a real change (switch) — never again for the same
// state, no matter how often the consuming component remounts.
let observedMultiProvider: boolean | null = null;

export function nextMultiProviderNotice(on: boolean): string | null {
  if (observedMultiProvider === on) return null;
  const kind = observedMultiProvider === null ? "startup" : "switch";
  observedMultiProvider = on;
  return multiProviderNoticeText(on, kind);
}

/** Clears the session dedup so the next observation counts as startup. */
export function resetMultiProviderNoticeState(): void {
  observedMultiProvider = null;
}

/**
 * The effort the active model is running at, named for the reader. The model decides
 * whether there is one to name: a provider is the wrong unit, because a provider can
 * offer a model that reasons at a chosen level beside one that has no levels at all.
 */
export function effortStatuslineSuffix(
  state: Pick<BrokerState, "provider" | "model" | "effort">,
): string | null {
  if (state.effort === null) return null;
  if (effortLevelsForModel({ provider: state.provider, model: state.model }).length === 0) {
    return null;
  }
  if (state.effort === "xhigh") return "xHigh";
  if (state.effort === "max") return "Max";
  return capitalize(state.effort);
}

export function fastModeStatuslineSuffix(
  state: Pick<BrokerState, "provider" | "fastMode">,
): string | null {
  if (!getProviderConfig(state.provider)?.featureFlags?.fastMode) return null;
  return state.fastMode ? "Fast" : null;
}

function displayModelName(state: BrokerState, base: string): string {
  const suffixes = [fastModeStatuslineSuffix(state)].filter((v): v is string => v !== null);
  return suffixes.length === 0 ? base : `${base} ${suffixes.join(" ")}`;
}

function formatTokens(tokens: number, _window: number): string {
  return `${Math.floor(tokens / 1000)}K`;
}
