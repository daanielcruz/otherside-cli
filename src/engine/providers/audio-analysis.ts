import type { AudioAnalysisCapability } from "@/engine/contract/audio-analysis.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

export function resolveAudioAnalysis(
  route: ProviderModelRoute | undefined,
): AudioAnalysisCapability | undefined {
  if (!route) return undefined;
  const capability = getProviderConfig(route.provider)?.audioAnalysis;
  return capability?.models.includes(route.model) ? capability : undefined;
}
