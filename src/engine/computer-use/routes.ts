import { z } from "zod";
import { sessionQuotaAccount } from "@/engine/accounts/quota-account.ts";
import {
  type SessionSignInStopReason,
  sessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import {
  hasSessionProviderCredential,
  loadCredentialsSync,
} from "@/engine/model/facts/provider-usability.ts";
import { codexLaneFor } from "@/engine/providers/codex/lane.ts";
import { REALTIME_SCREEN_MODEL } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import { quotaRefreshMeta, sessionReadsUsage } from "@/engine/providers/quota-refresh.ts";
import { getCurrentLimits } from "@/engine/session/usage/limits.ts";
import {
  confirmProviderQuota,
  type ProviderRouteability,
  providerRouteability,
} from "@/engine/session/usage/provider-routeability.ts";
import { usageErrorText } from "@/engine/session/usage/usage-error-text.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import {
  canonicalProviderId,
  PROVIDER_ID_VALUES,
  type ProviderId,
  type ProviderModelRoute,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";

const provider = z.preprocess(canonicalProviderId, z.enum(PROVIDER_ID_VALUES));
export const windowRole = z.strictObject({
  provider,
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/),
  effort: z.enum(EFFORT_LEVEL_VALUES).optional(),
});
export const windowEngine = z.enum(["default", "realtime"]);
const engine = windowEngine.optional();
/** Legacy `mode` and removed `gemini` engine values are normalized so older settings still load. */
function normalizeWindowPreferences(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!("mode" in record) && record.engine !== "gemini") return value;
  const { mode: _, ...rest } = record;
  if (rest.engine === "gemini") rest.engine = "default";
  return rest;
}
export const windowPreferences = z.preprocess(
  normalizeWindowPreferences,
  z.union([
    z.strictObject({ engine, provider }),
    z.strictObject({ engine, executor: windowRole, decider: windowRole.optional() }),
    z.strictObject({ engine }),
  ]),
);
export type WindowPreferences = z.output<typeof windowPreferences>;
type Role = z.output<typeof windowRole>;
export const profiles: Partial<Record<ProviderId, { executor: Role; decider: Role }>> = {};
for (const [provider, executor, decider] of [
  ["codex", "gpt-6-luna", "gpt-6-luna"],
  ["anthropic", "claude-haiku-5-5", "claude-haiku-5-5"],
  ["opencode-go", "deepseek-v4.1-flash", "hy4-flash"],
  ["deepseek", "deepseek-flash", "deepseek-flash"],
  ["zai", "glm-5.3-flash", "glm-5.3-flash"],
] as const) {
  profiles[provider] = {
    executor: { provider, model: executor },
    decider: { provider, model: decider },
  };
}
profiles.antigravity = {
  executor: { provider: "antigravity", model: "gemini-helium", effort: "medium" },
  decider: { provider: "antigravity", model: "gemini-helium", effort: "low" },
};

export interface WindowRouteContext {
  sessionId: string;
  provider: ProviderId;
  multiProvider: boolean;
  preferences?: unknown;
}

interface WindowRouteFacts {
  /** The account that answers for the session on the route; empty when it has no usable sign-in. */
  account: string;
  vision: boolean;
  usable: boolean;
  /** Its quota is known, or its sign-in has none to read. */
  tracked: boolean;
  /** Why the account cannot take the route, in words, when it cannot. */
  refusal?: string | undefined;
}

function routeFacts(route: ProviderModelRoute, session: WindowRouteContext): WindowRouteFacts {
  const { provider, model } = route;
  const vision = canSendNatively(provider, model);
  const missing = signInRefusal(provider, session);
  if (missing !== undefined)
    return { account: "", vision, usable: false, tracked: false, refusal: missing };
  const routeability = providerRouteability(provider, session.provider, model, session);
  const { source, state } = routeability.routing;
  const extraUsage = provider === "anthropic" && getCurrentLimits(session).isOverageActive;
  const observed =
    source === "explicit" &&
    state.trackingStatus === "tracked" &&
    (state.balanceStatus === "available" || state.utilizationPct !== undefined);
  const tracked = observed || !sessionReadsUsage(provider, session);
  const usable = routeability.usable && !extraUsage;
  return {
    account: sessionQuotaAccount(session, provider).id,
    vision,
    usable,
    tracked,
    refusal: quotaRefusal(provider, session, { routeability, extraUsage, tracked }),
  };
}

/** Short enough for the panel's one line; the request's own stop says what to do. */
const STOP_TEXT: Readonly<Record<SessionSignInStopReason, string>> = {
  gone: "was removed",
  expired: "has expired",
  held: "is overridden by this process's own credential",
};

function signInRefusal(provider: ProviderId, session: WindowRouteContext): string | undefined {
  const stop = sessionSignInStop(session, provider);
  if (stop !== null)
    return `This session's ${providerDisplayName(provider)} sign-in ${STOP_TEXT[stop.reason]}.`;
  return hasSessionProviderCredential(loadCredentialsSync(), provider, session)
    ? undefined
    : `${providerDisplayName(provider)} is not signed in.`;
}

function quotaRefusal(
  provider: ProviderId,
  session: WindowRouteContext,
  facts: { routeability: ProviderRouteability; extraUsage: boolean; tracked: boolean },
): string | undefined {
  const name = providerDisplayName(provider);
  const { quotaBlocked, routing, cooldown } = facts.routeability;
  if (quotaBlocked) return `${name} is out of quota${untilText(routing.state.resetsAtEpochMs)}.`;
  if (cooldown !== null) return `${name} is rate limited${untilText(cooldown.untilEpochMs)}.`;
  if (facts.extraUsage) return `${name} is on extra usage, which Computer Use does not spend.`;
  if (facts.tracked) return undefined;
  const { lastError } = quotaRefreshMeta(sessionQuotaAccount(session, provider));
  return lastError === null
    ? `${name} usage has not been read yet.`
    : `${name} usage could not be read: ${usageErrorText(provider, lastError)}`;
}

function untilText(epochMs: number | undefined): string {
  const time = epochMs === undefined ? null : formatResetTime(Math.floor(epochMs / 1000));
  return time === null ? "" : ` until ${time}`;
}

export interface WindowRouteChecks {
  catalog(
    route: ProviderModelRoute,
  ): Pick<NonNullable<ReturnType<typeof findModel>>, "provider" | "id" | "efforts"> | undefined;
  facts(route: ProviderModelRoute, session: WindowRouteContext): WindowRouteFacts;
}
const checks: WindowRouteChecks = { catalog: findModel, facts: routeFacts };

export function excludedWindowModel(route: ProviderModelRoute) {
  return route.provider === "opencode-go" && /fast/i.test(route.model);
}

function windowPlan(session: WindowRouteContext) {
  const parsed = windowPreferences.safeParse(
    session.preferences === undefined ? { provider: session.provider } : session.preferences,
  );
  if (!parsed.success) throw new Error("Invalid Computer Use preferences.");
  const plan =
    "executor" in parsed.data
      ? parsed.data
      : profiles["provider" in parsed.data ? parsed.data.provider : session.provider];
  return { preferences: parsed.data, plan };
}

export function unconfirmedWindowQuotaProviders(
  session: WindowRouteContext,
  lookup = checks,
): ProviderId[] {
  const parsed = windowPreferences.safeParse(
    session.preferences === undefined ? { provider: session.provider } : session.preferences,
  );
  if (!parsed.success) return [];
  const engine = parsed.data.engine ?? "default";
  if (engine !== "default") return [];
  const plan =
    "executor" in parsed.data
      ? parsed.data
      : profiles["provider" in parsed.data ? parsed.data.provider : session.provider];
  if (!plan) return [];
  const providers = new Set<ProviderId>();
  for (const role of [plan.executor, plan.decider]) {
    if (!role) continue;
    if (role.provider !== session.provider && !session.multiProvider) continue;
    const model = lookup.catalog(role);
    if (!model || model.provider !== role.provider) continue;
    const facts = lookup.facts({ ...role, model: model.id }, session);
    if (facts.account && facts.vision && !facts.tracked) providers.add(role.provider);
  }
  return [...providers];
}

export async function confirmWindowQuota(
  session: WindowRouteContext,
  signal?: AbortSignal,
  lookup = checks,
  confirm = confirmProviderQuota,
): Promise<void> {
  const providers = unconfirmedWindowQuotaProviders(session, lookup);
  if (!providers.length) return;
  await Promise.all(
    providers.map((provider) => confirm(provider, session, signal).catch(() => {})),
  );
}

export const realtimeExecutor = { provider: "codex", model: REALTIME_SCREEN_MODEL } as const;

/** Whether the session's Codex sign-in is a ChatGPT account, which the realtime screen service needs. */
export function signedInWithChatgpt(session: WindowRouteContext): boolean {
  return (
    hasSessionProviderCredential(loadCredentialsSync(), "codex", session) &&
    codexLaneFor({ sessionId: session.sessionId }) === "oauth"
  );
}

function realtimeRefusal(session: WindowRouteContext, hasChatgpt: typeof signedInWithChatgpt) {
  if (!hasChatgpt(session)) return "Sign in to Codex with ChatGPT, not an API key";
  if (session.provider !== realtimeExecutor.provider && !session.multiProvider)
    return "Multiple providers are off";
  return undefined;
}

export function resolveWindowEngine(
  session: WindowRouteContext,
  lookup = checks,
  hasChatgpt = signedInWithChatgpt,
) {
  const parsed = windowPreferences.safeParse(session.preferences);
  if (session.preferences !== undefined && !parsed.success)
    return {
      engine: undefined,
      executor: undefined,
      usable: false,
      reason: "Invalid Computer Use preferences.",
    } as const;
  const engine = parsed.data?.engine ?? "default";
  if (engine === "realtime") {
    const reason = realtimeRefusal(session, hasChatgpt);
    if (reason) return { engine, executor: realtimeExecutor, usable: false, reason } as const;
    return { engine, executor: realtimeExecutor, usable: true } as const;
  }
  try {
    const { executor } = resolveWindowRoutes(session, lookup);
    return { engine, executor: executor.route, usable: true } as const;
  } catch (error) {
    const { plan } = windowPlan(session);
    return {
      engine,
      executor: plan?.executor,
      usable: false,
      reason: errorMessage(error),
    } as const;
  }
}

function realtimeRoutes(
  session: WindowRouteContext,
  hasChatgpt: typeof signedInWithChatgpt,
): WindowRoutes {
  const reason = realtimeRefusal(session, hasChatgpt);
  if (reason) throw new Error(reason);
  const route: Role = Object.freeze({ ...realtimeExecutor });
  function validate() {
    if (realtimeRefusal(session, hasChatgpt)) throw new Error("Computer Use route changed.");
  }
  return { engine: "realtime", executor: { route, validate } };
}

interface PinnedRoute {
  route: Readonly<Role>;
  validate(): void;
}
/** The routes of one task; only the realtime screen engine names itself, the session models do not. */
export interface WindowRoutes {
  engine?: "realtime";
  executor: PinnedRoute;
  decider?: PinnedRoute | undefined;
}

export function resolveWindowRoutes(
  session: WindowRouteContext,
  lookup = checks,
  hasChatgpt = signedInWithChatgpt,
): WindowRoutes {
  const { preferences, plan } = windowPlan(session);
  if (preferences.engine === "realtime") return realtimeRoutes(session, hasChatgpt);
  if (!plan) throw new Error("No visual profile. Choose an executor in /config.");

  function pin(role: Role, purpose: "executor" | "decider") {
    const model = lookup.catalog(role);
    if (
      !model ||
      model.provider !== role.provider ||
      (role.effort && !model.efforts.includes(role.effort))
    )
      throw new Error("Unsupported Computer Use model or effort.");
    if (role.provider !== session.provider && !session.multiProvider)
      throw new Error("Multiple providers are disabled.");
    if (
      excludedWindowModel(role) ||
      excludedWindowModel({ provider: model.provider, model: model.id })
    )
      throw new Error("Unsupported Computer Use speed variant.");
    const route = Object.freeze({ ...role, model: model.id });
    function account() {
      const facts = lookup.facts(route, session);
      if (!facts.account || !facts.usable || !facts.tracked)
        throw new Error(facts.refusal ?? "Account or quota unavailable for Computer Use.");
      if (!facts.vision) throw new Error("Computer Use requires native vision.");
      return facts.account;
    }
    const identity = purpose === "executor" ? account() : lookup.facts(route, session).account;
    function validate() {
      if (lookup.catalog(route)?.id !== route.model || account() !== identity)
        throw new Error("Computer Use route changed.");
    }
    return { route, validate };
  }
  return {
    executor: pin(plan.executor, "executor"),
    decider: plan.decider && pin(plan.decider, "decider"),
  };
}
