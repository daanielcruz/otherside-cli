import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { openSessionSignInId } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  credentialSlugFor,
  hasConfiguredCredential,
  hasCredentialSync,
} from "@/kernel/storage/credentials.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  initialUsageTab,
  type UsageInitialTab,
  type UsageTab,
  usageProviderIds,
} from "@/ui/panels/usage/data.ts";

export interface UsageAccount {
  provider: ProviderId;
  extraSignInId?: string;
  kind?: string;
}

export interface UsagePanelTab {
  id: UsageTab;
  label: string;
  account?: UsageAccount;
}

function standardSignIn(provider: ProviderId): boolean {
  const slug = credentialSlugFor(provider);
  return hasConfiguredCredential(null, slug) || hasCredentialSync(slug);
}

export function usageTabs(): UsagePanelTab[] {
  const current = readStringViewBrokerState().provider;
  const tabs: UsagePanelTab[] = [{ id: "general", label: "General" }];
  for (const provider of usageProviderIds()) {
    const extras = extraSignInSupport(provider)?.list() ?? [];
    if (standardSignIn(provider) || (provider === current && extras.length === 0)) {
      tabs.push({ id: provider, label: providerSignInName(provider, null), account: { provider } });
    }
    for (const entry of extras) {
      tabs.push({
        id: `${provider}:${entry.id}`,
        label: providerSignInName(provider, entry.number),
        account: { provider, extraSignInId: entry.id, kind: entry.kind },
      });
    }
  }
  tabs.push({ id: "history", label: "History" });
  return tabs;
}

export function initialAccountTab(tabs: UsagePanelTab[], initial?: UsageInitialTab): UsageTab {
  const provider = initialUsageTab(initial ?? "current", readStringViewBrokerState().provider);
  if (provider === "general" || provider === "history") return provider;
  const id = openSessionSignInId(getActiveSessionId() ?? "", provider);
  if (initial === undefined && id === null) return "general";
  const target = tabs.find(
    ({ account }) => account?.provider === provider && (account.extraSignInId ?? null) === id,
  );
  return target?.id ?? "general";
}

/** Window complete chips around the selection; navigation always uses the full list. */
export function usageHeader(tabs: UsagePanelTab[], active: number, width: number) {
  let start = active;
  let end = active + 1;
  let remaining = width - stringWidth(tabs[active]!.label) - 2;
  while (start > 0 || end < tabs.length) {
    const left = start > 0 ? stringWidth(tabs[start - 1]!.label) + 3 : Infinity;
    const right = end < tabs.length ? stringWidth(tabs[end]!.label) + 3 : Infinity;
    if (Math.min(left, right) > remaining) break;
    if (left <= remaining && (right > remaining || active - start < end - active)) {
      start--;
      remaining -= left;
    } else {
      end++;
      remaining -= right;
    }
  }
  return { tabs: tabs.slice(start, end), activeTab: active - start };
}
