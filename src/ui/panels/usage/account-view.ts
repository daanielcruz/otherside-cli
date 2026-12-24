import { STANDARD_SIGN_IN } from "@/engine/accounts/session-sign-in.ts";
import { signInLane } from "@/engine/providers/anthropic/lane.ts";
import { codexLaneFor } from "@/engine/providers/codex/lane.ts";
import {
  beginUsageLoad,
  type LoadState,
  loadProviderUsage,
  restartUsageLoad,
} from "@/engine/session/usage/account.ts";
import { refreshResetStatus, usageResetsSnapshot } from "@/engine/session/usage/resets.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { dispatch } from "@/store/index.ts";
import { SPINNER_CYCLE_MS } from "@/ui/chrome/progress/index.ts";
import type { DeepseekBalanceLoadState } from "@/ui/panels/usage/data.ts";
import {
  anthropicPlanLines,
  antigravityPlanLines,
  codexApiKeyPlanLines,
  codexPlanLines,
  deepseekLines,
  kimiPlanLines,
  localProviderLines,
  type ProviderActivity,
  planQuotaLines,
  unavailableQuotaLines,
  usageLoadLines,
} from "@/ui/panels/usage/plan-lines.ts";
import { resetLines } from "@/ui/panels/usage/reset-lines.ts";
import type { UsageAccount } from "@/ui/panels/usage/tabs.ts";

export interface AccountView {
  readonly loading: boolean;
  readonly canRefresh: boolean;
  readonly resetProvider?: ProviderId | undefined;
  load(): void;
  refresh(): void;
  dispose(): void;
  lines(width: number, activity?: ProviderActivity): string[];
}

type PlanLines<T> = (state: LoadState<T>, width: number, activity?: ProviderActivity) => string[];

/** One reader per sign-in. Its payload type and the renderer consuming it stay together. */
export function createAccountView(account: UsageAccount, requestRender: () => void): AccountView {
  const { provider, extraSignInId } = account;
  const standard = extraSignInId === undefined;
  const resetProvider = standard ? provider : undefined;

  function unavailable(width: number, activity?: ProviderActivity): string[] {
    if (provider === "codex" && (standard ? codexLaneFor(null) : account.kind) === "api_key") {
      return codexApiKeyPlanLines(width);
    }
    const lines = unavailableQuotaLines(width);
    if (activity) lines.push("", ...localProviderLines(activity));
    return lines;
  }

  function plan<T>(render: PlanLines<T>, publish?: (data: T | null) => void): AccountView {
    let state: LoadState<T> = { status: "idle", data: null };
    let animation: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;

    async function read(): Promise<void> {
      const ticket = ++generation;
      const current = restartUsageLoad(state);
      state = beginUsageLoad(current);
      if (resetProvider) void refreshResetStatus(resetProvider);
      animation = setTimeout(() => {
        animation = undefined;
        requestRender();
      }, SPINNER_CYCLE_MS);
      requestRender();
      const next = await loadProviderUsage<T>(provider, extraSignInId);
      if (ticket !== generation) return;
      state = next;
      if (standard && next.status === "loaded") publish?.(next.data);
      requestRender();
    }

    return {
      resetProvider,
      get loading() {
        return state.status === "loading" || animation !== undefined;
      },
      get canRefresh() {
        return state.status !== "loaded" || state.source !== "unsupported";
      },
      load() {
        if (state.status === "idle") void read();
      },
      refresh() {
        if (this.canRefresh && !this.loading) void read();
      },
      dispose() {
        generation++;
        clearTimeout(animation);
      },
      lines(width, activity) {
        const planWidth = Math.min(80, Math.max(24, width - 4));
        const body = this.canRefresh
          ? render(state, planWidth, activity)
          : unavailable(width, activity);
        if (body.length === 0) body.push(...unavailableQuotaLines(width));
        if (resetProvider) body.push(...resetLines(usageResetsSnapshot(resetProvider), width));
        return usageLoadLines({
          provider,
          state: animation ? beginUsageLoad(state) : state,
          body,
          width,
        });
      },
    };
  }

  switch (provider) {
    case "anthropic":
      if (standard && signInLane(STANDARD_SIGN_IN) !== "oauth") break;
      return plan(anthropicPlanLines);
    case "codex":
      return plan(codexPlanLines, (value) => dispatch({ type: "usage/setCodex", value }));
    case "antigravity":
      return plan(antigravityPlanLines);
    case "kimi":
      return plan(kimiPlanLines);
    case "zai":
    case "minimax":
    case "opencode-go":
    case "xai":
      return plan(planQuotaLines);
    case "deepseek":
      return plan((state: DeepseekBalanceLoadState, _width, activity) =>
        deepseekLines(state, activity),
      );
  }
  return {
    loading: false,
    canRefresh: false,
    load() {},
    refresh() {},
    dispose() {},
    lines: unavailable,
  };
}
