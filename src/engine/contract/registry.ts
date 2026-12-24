import type { ProviderConfig } from "@/engine/contract/types.ts";
import type { Api } from "@/engine/translator/dispatch/types.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

const configs = new Map<ProviderId, ProviderConfig<Api>>();

export function registerProviderConfig<A extends Api>(config: ProviderConfig<A>): void {
  configs.set(config.provider.id, config as unknown as ProviderConfig<Api>);
}

export function getProviderConfig(id: ProviderId): ProviderConfig<Api> | undefined {
  return configs.get(id);
}

export function listProviderConfigs(): ProviderConfig<Api>[] {
  return [...configs.values()];
}

export function unregisterProviderConfig(id: ProviderId): boolean {
  return configs.delete(id);
}

export function clearProviderConfigs(): void {
  configs.clear();
}

export function listProviderChoices(): { id: ProviderId; name: string }[] {
  return listProviderConfigs()
    .map((config) => config.provider.id)
    .sort((a, b) => providerSortRank(a) - providerSortRank(b))
    .map((id) => ({ id, name: providerDisplayName(id) }));
}

export function providerSortRank(id: ProviderId): number {
  if (id === "openai") return 2;
  if (
    id === "deepseek" ||
    id === "kimi" ||
    id === "zai" ||
    id === "minimax" ||
    id === "opencode-go"
  ) {
    return 1;
  }
  return 0;
}
