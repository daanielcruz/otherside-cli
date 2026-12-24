import {
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  findModel,
  resolveModelId,
  settleEffortForModel,
} from "@/engine/model/catalog.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { resolveSessionBrokerState } from "@/engine/session/state.ts";
import {
  fastModeForProvider,
  normalizeDefaultMode,
  type UserConfig,
} from "@/kernel/config/config.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { Broker, type BrokerState, reduce } from "@/store/app-store/broker.ts";

const SESSION_MODEL_CATALOG = {
  findModel,
  defaultModelForProvider,
  defaultEffortForModel,
  effortLevelsForModel,
};

export function createSessionBroker(
  config: UserConfig,
  records: SessionRecord[],
  start?: ProviderModelRoute,
): Broker {
  return new Broker(resolveSessionState(config, records, start), SESSION_MODEL_CATALOG);
}

/** The route a session starts on when nothing else names one. */
export function defaultSessionRoute(config: UserConfig): ProviderModelRoute {
  const route = {
    provider: config.defaultProvider,
    model: config.defaultModel || defaultModelForProvider(config.defaultProvider),
  };
  return { ...route, model: resolveModelId(route) };
}

export function resolveSessionState(
  config: UserConfig,
  records: SessionRecord[] = [],
  route: ProviderModelRoute = defaultSessionRoute(config),
): BrokerState {
  const state = resolveSessionBrokerState(records, {
    ...route,
    effort: settleEffortForModel(route, config.effortLevel ?? defaultEffortForModel(route)),
    permissionMode: normalizeDefaultMode(config.defaultMode) ?? "default",
    fastMode: fastModeForProvider(config, route.provider),
    multiProvider: config.multiProvider === true,
  });
  const initial = {
    ...state,
    ultracode: state.ultracode ?? false,
    fastMode: state.fastMode ?? false,
    permissionMode: state.permissionMode ?? "default",
    multiProvider: state.multiProvider ?? false,
  };
  if (state.ultracode === undefined && config.ultracode)
    return reduce(
      initial,
      { kind: "set_ultracode", enabled: true, effort: config.ultracodeEffort ?? "high" },
      SESSION_MODEL_CATALOG,
    );
  return initial;
}
