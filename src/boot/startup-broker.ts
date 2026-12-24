import { devtoolString } from "@/devtools/settings.ts";
import { pickExtraSignIn } from "@/engine/accounts/session-sign-in.ts";
import { firstSignedInProvider } from "@/engine/accounts/usable-provider.ts";
import {
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  ensureRuntimeModel,
  findModel,
  findUniqueModel,
  offeredModelId,
  parseQualifiedRoute,
  pickInitialModel,
  resolveModelId,
} from "@/engine/model/catalog.ts";
import {
  loadSessionForResume,
  resolveSessionBrokerState,
  type SessionBrokerState,
} from "@/engine/session/index.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { fastModeForProvider, type loadConfig } from "@/kernel/config/config.ts";
import { asEffortLevel } from "@/kernel/std/types/effort.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { PermissionMode } from "@/kernel/std/types/request.ts";
import {
  type CredentialsBundle,
  hasConfiguredProviderCredential,
  type loadAll as loadAllCredentials,
} from "@/kernel/storage/credentials.ts";
import type { CliMode } from "@/modes/args.ts";
import { Broker } from "@/store/app-store/broker.ts";

export type StartupMode = Extract<CliMode, { kind: "interactive" } | { kind: "print" }>;

export function hasLoadedCredential(provider: ProviderId, credential: unknown): boolean {
  return hasConfiguredProviderCredential({ [provider]: credential } as CredentialsBundle, provider);
}

function overrideResumeBrokerForDevtools(
  state: SessionBrokerState,
  isResume: boolean,
): SessionBrokerState {
  if (!isResume) return state;
  const providerValue = devtoolString("resumeProvider");
  const modelValue = devtoolString("resumeModel");
  if (providerValue === undefined && modelValue === undefined) return state;
  if (!isProviderId(providerValue) || modelValue === undefined) {
    throw new Error("devtools resume provider and model overrides must both be valid");
  }
  ensureRuntimeModel(modelValue, providerValue);
  const model = resolveModelId({ provider: providerValue, model: modelValue });
  return {
    ...state,
    provider: providerValue,
    model,
    effort: defaultEffortForModel({ provider: providerValue, model }),
    fastMode: undefined,
  };
}

/**
 * The mode a launch starts in when no flag names one. Full access starts by itself only
 * where a person is watching: a print run that would inherit yolo from the saved default
 * or a resumed session starts in accept-edits instead.
 */
function unflaggedPermissionMode(mode: StartupMode, inherited: PermissionMode): PermissionMode {
  if (mode.kind === "print" && inherited === "yolo") return "accept-edits";
  return inherited;
}

export function resolveStartupBroker(args: {
  mode: StartupMode;
  cfg: Awaited<ReturnType<typeof loadConfig>>;
  allCreds: Awaited<ReturnType<typeof loadAllCredentials>>;
  resumeRecords: Awaited<ReturnType<typeof loadSessionForResume>>["records"];
  isResume: boolean;
}) {
  const { mode, cfg, allCreds, resumeRecords, isResume } = args;
  // `--model provider/model` names its owner in the flag itself; an explicit
  // `--provider` still wins over the prefix.
  const qualified = mode.model ? parseQualifiedRoute(mode.model) : null;
  const cliProviderRaw = mode.provider ?? qualified?.provider ?? null;
  const cliModelRaw = qualified?.model ?? mode.model;
  // `--model` of a non-active provider with no `--provider` resolves to that
  // model's provider via the catalog, instead of mis-routing it to the default
  // provider (which sent e.g. a MiniMax model to api.anthropic.com → 404).
  const cliProvider =
    cliProviderRaw ?? (cliModelRaw ? (findUniqueModel(cliModelRaw)?.provider ?? null) : null);
  const cliOverrides = {
    // `--effort` is honoured wherever it is accepted. A level the catalog does not know
    // is left out rather than carried: it would name a state the model cannot be in.
    effort: asEffortLevel(mode.effort),
    permissionMode: mode.permissionMode,
  };
  const credsForProvider = (p: typeof cfg.defaultProvider): boolean =>
    hasConfiguredProviderCredential(allCreds, p);
  let defaultInitialProvider = (cliProvider ?? cfg.defaultProvider) as typeof cfg.defaultProvider;
  // A named provider is never replaced: signing in to it is what the launch asked for.
  if (!cliProvider && !credsForProvider(defaultInitialProvider)) {
    defaultInitialProvider = firstSignedInProvider(allCreds) ?? defaultInitialProvider;
  }
  if (cliModelRaw) {
    ensureRuntimeModel(cliModelRaw, defaultInitialProvider);
  } else if (
    cfg.defaultModel &&
    cfg.defaultProvider === defaultInitialProvider &&
    offeredModelId({ provider: defaultInitialProvider, model: cfg.defaultModel }) ===
      cfg.defaultModel
  ) {
    // A saved default the catalog dropped yields to the provider default; it stays a
    // free-form model only where the provider has no catalog to fall back on.
    ensureRuntimeModel(cfg.defaultModel, defaultInitialProvider);
  }
  const defaultInitialRoute = {
    provider: defaultInitialProvider,
    model: resolveModelId({
      provider: defaultInitialProvider,
      model:
        cliModelRaw ??
        pickInitialModel({
          provider: defaultInitialProvider,
          savedDefaultProvider: cfg.defaultProvider,
          savedDefaultModel: cfg.defaultModel,
        }),
    }),
  };
  const defaultBrokerState: SessionBrokerState = {
    ...defaultInitialRoute,
    effort: cliOverrides.effort ?? cfg.effortLevel ?? defaultEffortForModel(defaultInitialRoute),
    fastMode: fastModeForProvider(cfg, defaultInitialRoute.provider),
    multiProvider: cfg.multiProvider === true,
  };
  const recordedBrokerState = isResume
    ? resolveSessionBrokerState(resumeRecords, defaultBrokerState)
    : defaultBrokerState;
  // A resume that names a provider or a model continues on it; the rest stays as recorded.
  const routeNamedAtLaunch = isResume && (cliProvider !== null || Boolean(cliModelRaw));
  const keepsRecordedRoute =
    recordedBrokerState.provider === defaultInitialRoute.provider &&
    recordedBrokerState.model === defaultInitialRoute.model;
  const persistedBrokerState: SessionBrokerState = routeNamedAtLaunch
    ? {
        ...recordedBrokerState,
        ...defaultInitialRoute,
        effort:
          cliOverrides.effort ??
          (keepsRecordedRoute
            ? recordedBrokerState.effort
            : defaultEffortForModel(defaultInitialRoute)),
        fastMode: keepsRecordedRoute
          ? recordedBrokerState.fastMode
          : fastModeForProvider(cfg, defaultInitialRoute.provider),
      }
    : recordedBrokerState;
  const restoredBrokerState = overrideResumeBrokerForDevtools(persistedBrokerState, isResume);
  const initialFastMode =
    restoredBrokerState.fastMode ?? fastModeForProvider(cfg, restoredBrokerState.provider);
  // Headless (`--print`) defaults to `default` (prompt-requiring tools are then
  // auto-denied — it must not silently mutate); interactive keeps accept-edits.
  const fallbackPermissionMode: PermissionMode = mode.kind === "print" ? "default" : "accept-edits";
  // Bypass (yolo) wins over an explicit --permission-mode with a bypass-first
  // ordering: --yolo/--dangerously-skip-permissions
  // must fail open even when paired with e.g. `--permission-mode plan`.
  // A resumed session reopens in the mode it recorded; a new one starts in the default.
  const initialPermissionMode: PermissionMode = mode.yolo
    ? "yolo"
    : (cliOverrides.permissionMode ??
      unflaggedPermissionMode(
        mode,
        restoredBrokerState.permissionMode ?? cfg.defaultMode ?? fallbackPermissionMode,
      ));
  const broker = new Broker(
    {
      provider: restoredBrokerState.provider,
      model: restoredBrokerState.model,
      effort: restoredBrokerState.effort,
      fastMode: initialFastMode,
      permissionMode: initialPermissionMode,
      multiProvider: restoredBrokerState.multiProvider ?? cfg.multiProvider === true,
    },
    { findModel, effortLevelsForModel, defaultEffortForModel, defaultModelForProvider },
  );
  // Ultracode is session-scoped: a resumed session restores its own recorded
  // state (its effort was already seeded into the broker above); a fresh session,
  // or a pre-persistence resume that recorded no ultracode, falls back to config.
  if (restoredBrokerState.ultracode !== undefined) {
    if (restoredBrokerState.ultracode) {
      broker.dispatch({
        kind: "set_ultracode",
        enabled: true,
        effort: restoredBrokerState.effort ?? cfg.ultracodeEffort ?? "high",
      });
    }
  } else if (cfg.ultracode) {
    broker.dispatch({
      kind: "set_ultracode",
      enabled: true,
      effort: cfg.ultracodeEffort ?? "high",
    });
  }
  return {
    broker,
    initialProvider: restoredBrokerState.provider,
    initialModel: restoredBrokerState.model,
    /** The session starts on a provider it cannot use until someone signs in to it. */
    startsSignedOut: !credsForProvider(restoredBrokerState.provider),
    /** The provider the session starts on is the one this launch's flags named. */
    providerNamedAtLaunch: cliProvider !== null && restoredBrokerState.provider === cliProvider,
    /** A resume whose flags moved the session off the route it recorded. */
    resumedOnNamedRoute: routeNamedAtLaunch && !keepsRecordedRoute,
  };
}

/**
 * The extra sign-ins a new session or a `--fork-session` copy starts on: the
 * copy keeps the origin's, and `--sign-in` names one for the starting provider.
 * A plain resume keeps its record's, and naming one there is refused.
 */
export function resolveStartupSignIns(args: {
  mode: StartupMode;
  provider: ProviderId;
  isResume: boolean;
  resumeRecords: readonly SessionRecord[];
}): Readonly<Record<string, string>> | undefined {
  const { mode, provider, isResume, resumeRecords } = args;
  if (mode.signIn === undefined || mode.signIn === null) return undefined;
  if (isResume && !mode.forkSession)
    throw new Error(
      "--sign-in names the sign-in of a new session or of a --fork-session copy; a resumed session keeps its own.",
    );
  let signIns: Record<string, string> = {};
  for (const record of resumeRecords)
    if (record.type === "session_meta") signIns = { ...(record.signIns ?? {}) };
  const id = pickExtraSignIn(provider, mode.signIn);
  if (id === null) delete signIns[provider];
  else signIns[provider] = id;
  return signIns;
}
