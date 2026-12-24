import {
  chooseSessionSignIn,
  isSessionSignInStop,
  isSignInRefusal,
  releaseRemovedSignIns,
  resolveExtraSignIn,
  sessionSignInDetails,
} from "@/engine/accounts/session-sign-in.ts";
import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import {
  effortLevelsForModel,
  findModel,
  findUniqueModel,
  parseQualifiedRoute,
} from "@/engine/model/catalog.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { nowIso } from "@/engine/session/record/schema.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { updateConfig } from "@/kernel/config/config.ts";
import { isEffortLevel } from "@/kernel/std/types/effort.ts";
import {
  PERMISSION_MODE_DISPLAY,
  PERMISSION_MODES,
  type PermissionMode,
  parsePermissionMode,
} from "@/kernel/std/types/permission-mode.ts";
import {
  type ProviderId,
  type ProviderModelRoute,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import { hasConfiguredProviderCredential, loadAll } from "@/kernel/storage/credentials.ts";
import { canRunFast, providerCatalog, routeId } from "@/modes/acp/catalog.ts";
import { invalidParams } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject, ProtocolVersion } from "@/modes/acp/protocol/types.ts";
import type { BrokerEvent } from "@/store/app-store/broker.ts";
import type { OpenSession } from "./types.ts";

export function resolveRoute(id: string): ProviderModelRoute {
  const qualified = parseQualifiedRoute(id);
  const entry = qualified ? findModel(qualified) : findUniqueModel(id);
  if (!entry) invalidParams(`Unknown or ambiguous model '${id}'; select a provider/model route.`);
  return { provider: entry.provider, model: entry.id };
}

/**
 * A route a client named, refused unless its provider is signed in: through its
 * standard sign-in, or through the extra sign-in the session uses on it.
 */
export async function signedInRoute(
  id: string,
  signIns: Readonly<Record<string, string>> = {},
): Promise<ProviderModelRoute> {
  const route = resolveRoute(id);
  const extra = signIns[route.provider];
  if (extra !== undefined && signInUsable(route.provider, extra)) return route;
  if (!hasConfiguredProviderCredential(await loadAll(), route.provider))
    invalidParams(`Sign in to ${providerDisplayName(route.provider)} before selecting a model.`);
  return route;
}

function signInUsable(provider: ProviderId, id: string): boolean {
  try {
    resolveExtraSignIn(provider, id);
    return true;
  } catch (error) {
    if (isSessionSignInStop(error)) return false;
    throw error;
  }
}

export type SessionSelection =
  /** `signIn` is the sign-in the person switches the session to with its model. */
  | { kind: "model"; value: string; signIn?: string }
  | { kind: "mode" | "effort"; value: string }
  | { kind: "ultracode" | "fastMode"; value: boolean };

/** Runs a sign-in change and answers its refusal as invalid params that name the reason. */
export function refusedAsInvalidParams<T>(change: () => T): T {
  try {
    return change();
  } catch (error) {
    if (isSignInRefusal(error)) invalidParams(error.message, { reason: error.reason });
    throw error;
  }
}

/** A model a client selects, with the sign-in it names beside it. */
export function modelSelection(
  value: string,
  meta: { "otherside/signIn"?: string | undefined } | null | undefined,
): SessionSelection {
  const signIn = meta?.["otherside/signIn"];
  return { kind: "model", value, ...(signIn !== undefined ? { signIn } : {}) };
}

export async function applySessionSelection(
  opened: OpenSession,
  selection: SessionSelection,
): Promise<void> {
  releaseRemovedSignIns(opened.session);
  if (selection.kind === "model" && selection.signIn !== undefined) {
    const { provider } = resolveRoute(selection.value);
    const id = selection.signIn === "standard" ? null : selection.signIn;
    refusedAsInvalidParams(() => chooseSessionSignIn(opened.session, provider, id));
  }
  opened.broker.dispatch(await selectionEvent(opened, selection));
  if (selection.kind === "fastMode") await saveFastModeStart(opened, selection.value);
  await appendRecord(
    opened.session,
    sessionMetaFromBrokerState(opened.session, opened.broker.read(), nowIso()),
  );
}

/** A new session on this provider starts as this one was last switched. */
async function saveFastModeStart(opened: OpenSession, enabled: boolean): Promise<void> {
  const { provider } = opened.broker.read();
  await updateConfig((config) => {
    config.fastModeByProvider = { ...(config.fastModeByProvider ?? {}), [provider]: enabled };
  });
}

async function selectionEvent(
  opened: OpenSession,
  selection: SessionSelection,
): Promise<BrokerEvent> {
  const state = opened.broker.read();
  const config = opened.agent.deps.config;
  switch (selection.kind) {
    case "model": {
      return {
        kind: "set_route",
        route: await signedInRoute(selection.value, opened.session.signIns),
        source: "sdk",
        requestedModel: selection.value,
      };
    }
    case "effort": {
      const effort = selection.value;
      if (!isEffortLevel(effort) || !effortLevelsForModel(state).includes(effort))
        invalidParams(`Unsupported effort '${effort}' for ${routeId(state)}.`);
      return state.ultracode
        ? { kind: "set_ultracode", enabled: true, effort }
        : { kind: "set_effort", effort };
    }
    case "ultracode":
      if (!selection.value) return { kind: "set_effort", effort: state.effort };
      if (!isWorkflowEnabled(config)) invalidParams("Ultracode requires workflows to be enabled.");
      return {
        kind: "set_ultracode",
        enabled: true,
        effort: state.effort ?? config.ultracodeEffort ?? "high",
      };
    case "fastMode":
      if (!canRunFast(state)) invalidParams(`Fast mode is not available for ${routeId(state)}.`);
      return { kind: "set_fast_mode", enabled: selection.value };
    case "mode": {
      const mode = parsePermissionMode(selection.value);
      if (!mode)
        invalidParams(
          `Unknown mode '${selection.value}'; expected ${PERMISSION_MODES.join(", ")}.`,
        );
      return { kind: "set_permission_mode", mode };
    }
  }
}

function permissionModeShown(mode: PermissionMode): { name: string; description: string } {
  const { name, description } = PERMISSION_MODE_DISPLAY[mode];
  return { name, description };
}

async function sessionConfiguration(opened: OpenSession, version: ProtocolVersion) {
  const state = opened.broker.read();
  const { models } = await providerCatalog(version, {
    route: state,
    config: opened.agent.deps.config,
  });
  const levels = effortLevelsForModel(state);
  const definitions: ProtocolObject[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: routeId(state),
      options: models,
    },
    ...(levels.length > 0
      ? [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: state.effort,
            options: levels.map((value) => ({ value, name: value })),
          },
        ]
      : []),
    ...(isWorkflowEnabled(opened.agent.deps.config)
      ? [
          {
            id: "ultracode",
            name: "Ultracode",
            type: "boolean",
            currentValue: state.ultracode ?? false,
          },
        ]
      : []),
    ...(canRunFast(state)
      ? [{ id: "fastMode", name: "Fast mode", type: "boolean", currentValue: state.fastMode }]
      : []),
    {
      id: "mode",
      name: "Permissions",
      category: "mode",
      type: "select",
      currentValue: state.permissionMode,
      options: PERMISSION_MODES.map((value) => ({ value, ...permissionModeShown(value) })),
    },
  ];
  return {
    models,
    configOptions: definitions.map(({ id, ...definition }) => ({
      ...definition,
      [version === 2 ? "configId" : "id"]: id,
    })),
  };
}

export async function sessionOptions(
  opened: OpenSession,
  version: ProtocolVersion,
): Promise<ProtocolObject[]> {
  return (await sessionConfiguration(opened, version)).configOptions;
}

/**
 * `_meta["otherside/signIns"]` (provider → id) and `_meta["otherside/signInDetails"]`
 * (provider → id, number, label) of a session result, when the session uses an
 * extra sign-in.
 */
export function sessionSignInsMeta(opened: OpenSession): ProtocolObject {
  const signIns = opened.session.signIns;
  if (Object.keys(signIns).length === 0) return {};
  return {
    "otherside/signIns": { ...signIns },
    "otherside/signInDetails": sessionSignInDetails(signIns),
  };
}

export async function sessionResponse(
  opened: OpenSession,
  version: ProtocolVersion,
  extraMeta: ProtocolObject = {},
): Promise<ProtocolObject> {
  const { configOptions, models } = await sessionConfiguration(opened, version);
  const state = opened.broker.read();
  const meta = { ...extraMeta, ...sessionSignInsMeta(opened) };
  const withMeta = Object.keys(meta).length > 0 ? { _meta: meta } : {};
  if (version === 2) return { configOptions, ...withMeta };
  return {
    ...withMeta,
    configOptions,
    models: {
      currentModelId: routeId(state),
      availableModels: models.flatMap((group) =>
        group.options.map(({ value, name }) => ({
          modelId: value,
          name: `${name} (${group._meta["otherside/provider"].id})`,
        })),
      ),
    },
    modes: {
      currentModeId: state.permissionMode,
      availableModes: PERMISSION_MODES.map((id) => ({ id, ...permissionModeShown(id) })),
    },
  };
}
