import type { ModelSwitchSource } from "@/kernel/hooks/events.ts";
import { EFFORT_LEVEL_VALUES, type EffortLevel } from "@/kernel/std/types/effort.ts";
import { PERMISSION_MODES, type PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";

export type { BrokerState };

export interface BrokerModelCatalog {
  findModel: (route: ProviderModelRoute) => { provider: ProviderId } | undefined;
  effortLevelsForModel: (route: ProviderModelRoute) => EffortLevel[];
  defaultEffortForModel: (route: ProviderModelRoute) => EffortLevel | null;
  defaultModelForProvider: (provider: ProviderId) => string;
}

export type BrokerEvent =
  | {
      kind: "set_route";
      route: ProviderModelRoute;
      fastMode?: boolean;
      source?: ModelSwitchSource;
      requestedModel?: string | null;
    }
  | { kind: "set_effort"; effort: EffortLevel | null }
  | { kind: "set_ultracode"; enabled: boolean; effort?: EffortLevel }
  | { kind: "toggle_fast_mode" }
  | { kind: "set_fast_mode"; enabled: boolean }
  | { kind: "set_permission_mode"; mode: PermissionMode }
  | { kind: "cycle_permission_mode" }
  | { kind: "set_multi_provider"; enabled: boolean };

const PERMISSION_CYCLE = PERMISSION_MODES;
const EFFORT_RANK = EFFORT_LEVEL_VALUES;

function resolveUltracodeEffort(
  state: BrokerState,
  desired: EffortLevel,
  catalog: BrokerModelCatalog,
): EffortLevel | null {
  const route = { provider: state.provider, model: state.model };
  const levels = catalog.effortLevelsForModel(route);
  if (levels.length === 0) return catalog.defaultEffortForModel(route);
  if (levels.includes(desired)) return desired;
  if (desired === "max") return levels[levels.length - 1] ?? desired;
  const desiredRank = EFFORT_RANK.indexOf(desired);
  const below = [...levels]
    .filter((level) => EFFORT_RANK.indexOf(level) <= desiredRank)
    .sort((a, b) => EFFORT_RANK.indexOf(b) - EFFORT_RANK.indexOf(a));
  return below[0] ?? levels[levels.length - 1] ?? desired;
}

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const cycle = PERMISSION_CYCLE;
  const idx = cycle.indexOf(current);
  if (idx < 0) return cycle[0] ?? "default";
  return cycle[(idx + 1) % cycle.length] ?? "default";
}

export function reduce(
  state: BrokerState,
  event: BrokerEvent,
  catalog: BrokerModelCatalog,
): BrokerState {
  switch (event.kind) {
    case "set_route": {
      const target = catalog.findModel(event.route);
      const route = target
        ? event.route
        : {
            provider: event.route.provider,
            model: catalog.defaultModelForProvider(event.route.provider),
          };
      return {
        ...state,
        ...route,
        effort: catalog.defaultEffortForModel(route),
        fastMode: event.fastMode ?? state.fastMode,
      };
    }
    case "set_effort":
      return { ...state, effort: event.effort, ultracode: false };
    case "set_ultracode": {
      if (!event.enabled) {
        return {
          ...state,
          ultracode: false,
          effort: catalog.defaultEffortForModel({
            provider: state.provider,
            model: state.model,
          }),
        };
      }
      return {
        ...state,
        ultracode: true,
        effort: resolveUltracodeEffort(state, event.effort ?? "high", catalog),
      };
    }
    case "toggle_fast_mode":
      return { ...state, fastMode: !state.fastMode };
    case "set_fast_mode":
      return { ...state, fastMode: event.enabled };
    case "set_multi_provider":
      return state.multiProvider === event.enabled
        ? state
        : { ...state, multiProvider: event.enabled };
    case "set_permission_mode":
      return event.mode === state.permissionMode ? state : { ...state, permissionMode: event.mode };
    case "cycle_permission_mode": {
      const mode = nextPermissionMode(state.permissionMode);
      return mode === state.permissionMode ? state : { ...state, permissionMode: mode };
    }
  }
}

type Subscriber<T> = (snapshot: T) => void;
type Selector<T> = (state: BrokerState) => T;

/**
 * Last-constructed broker for the process. String-view panels that cannot take a
 * Broker prop (e.g. `/model` slash-open) dispatch through this so the live turn
 * path (`broker.read()`) and the app-store mirror stay paired. The session
 * broker constructed at boot overwrites any earlier test fixture.
 */
let processBroker: Broker | undefined;

/** Active process broker when one has been constructed; undefined in pure unit tests. */
export function getProcessBroker(): Broker | undefined {
  return processBroker;
}

export class Broker {
  private state: BrokerState;
  private readonly catalog: BrokerModelCatalog;
  private readonly stateSubs = new Set<Subscriber<BrokerState>>();
  private readonly routeSubs = new Set<
    (next: BrokerState, source: ModelSwitchSource, requested: string | null) => void
  >();
  private readonly selectorSubs: {
    sel: Selector<unknown>;
    last: unknown;
    fn: Subscriber<unknown>;
  }[] = [];

  constructor(initial: BrokerState, catalog: BrokerModelCatalog) {
    this.state = initial;
    this.catalog = catalog;
    processBroker = this;
  }

  read(): Readonly<BrokerState> {
    return this.state;
  }

  /**
   * Give up the process registration, when this broker still holds it. A broker
   * outliving the session that built it would answer for a route nobody is on.
   */
  release(): void {
    if (processBroker === this) processBroker = undefined;
  }

  dispatch(event: BrokerEvent): void {
    const next = reduce(this.state, event, this.catalog);
    if (next === this.state) return;
    this.state = next;
    if (event.kind === "set_route") {
      for (const fn of this.routeSubs)
        fn(next, event.source ?? "auto", event.requestedModel ?? null);
    }
    for (const fn of this.stateSubs) fn(next);
    for (const sub of this.selectorSubs) {
      const v = sub.sel(next);
      if (v !== sub.last) {
        sub.last = v;
        sub.fn(v);
      }
    }
  }

  subscribeRoute(
    fn: (next: BrokerState, source: ModelSwitchSource, requested: string | null) => void,
  ): () => void {
    this.routeSubs.add(fn);
    return () => {
      this.routeSubs.delete(fn);
    };
  }

  subscribe(fn: Subscriber<BrokerState>): () => void {
    this.stateSubs.add(fn);
    return () => {
      this.stateSubs.delete(fn);
    };
  }

  select<T>(selector: Selector<T>, fn: Subscriber<T>): () => void {
    const sub = {
      sel: selector as Selector<unknown>,
      last: selector(this.state) as unknown,
      fn: fn as Subscriber<unknown>,
    };
    this.selectorSubs.push(sub);
    return () => {
      const i = this.selectorSubs.indexOf(sub);
      if (i >= 0) this.selectorSubs.splice(i, 1);
    };
  }
}
