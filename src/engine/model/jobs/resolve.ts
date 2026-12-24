import {
  isSessionSignInStop,
  resolveExtraSignIn,
  type SessionSignInRef,
  type SessionSignInStopReason,
  sessionSignInIds,
  signInOverrideRef,
} from "@/engine/accounts/session-sign-in.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { cheapestModel, strongestModel } from "@/engine/model/facts/cheapest-strongest.ts";
import {
  hasSessionProviderCredential,
  loadCredentialsSync,
} from "@/engine/model/facts/provider-usability.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { type UserConfig } from "@/kernel/config/config.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import {
  isProviderId,
  type ProviderId,
  type ProviderModelRoute,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import { type CredentialsBundle, credentialsSnapshot } from "@/kernel/storage/credentials.ts";
import { extraSignInNumberOf } from "@/kernel/storage/extra-sign-ins.ts";
import {
  DUCKDUCKGO,
  extraSignInJobGap,
  type FollowEntry,
  isFollowEntry,
  JOBS,
  type JobId,
  type JobModelTarget,
  type JobProviderTarget,
  type JobTarget,
  jobList,
  parseJobEntry,
} from "./jobs.ts";

export type JobLineStatus = "ready" | "signedOut" | "quotaBlocked" | "unknownModel" | "cannot";

/** One choice of a job's list, as it stands now. */
export interface JobLine {
  /** As stored: `session`, `session:cheapest`, `provider/model`, a provider id, or `duckduckgo`. */
  entry: string;
  /** The choice follows the session rather than naming one fixed target. */
  follows: boolean;
  /** What the choice runs on now, when it names something the job can run on. */
  target?: JobTarget;
  status: JobLineStatus;
  /** One line about a status other than ready. */
  detail?: string;
  /** The account this choice would run on has just refused the job. */
  refused?: true;
}

export type NativeJobState = "active" | "off";

export interface JobResolution {
  job: JobId;
  native?: NativeJobState;
  lines: JobLine[];
  /** The line that runs, or -1 when the job runs on its fallback service or not at all. */
  uses: number;
  /** What the job runs on now; null when it is off. */
  target: JobTarget | null;
  /** One line saying why this target, or why none. */
  reason: string;
}

export type JobWithoutAccount = ProviderId | { provider: ProviderId; signInId?: string | null };

export interface JobInput {
  /** The session the job runs for; none before a session exists. */
  session: ProviderModelRoute | null;
  sessionId?: string | undefined;
  config: UserConfig;
  /** Read from the store when not given. */
  credentials?: CredentialsBundle | null;
  /** One or more providers or specific accounts whose service just failed for this job. */
  without?: JobWithoutAccount | readonly JobWithoutAccount[];
}

function matchesWithout(target: JobTarget, follows: boolean, input: JobInput): boolean {
  const { without } = input;
  if (without === undefined || target.provider === DUCKDUCKGO) return false;
  const list = Array.isArray(without) ? without : [without];
  if (list.length === 0) return false;
  const targetSignIn = follows
    ? input.sessionId
      ? (sessionSignInIds({ sessionId: input.sessionId })[target.provider] ?? null)
      : null
    : "signInId" in target && typeof target.signInId === "string"
      ? target.signInId
      : null;
  return list.some((item) => {
    if (typeof item === "string") return target.provider === item;
    if (target.provider !== item.provider) return false;
    return item.signInId === undefined || targetSignIn === item.signInId;
  });
}

const FOLLOW_REASON: Record<FollowEntry, string> = {
  session: "the session's own",
  "session:cheapest": "cheapest of the session's provider",
  "session:strongest": "strongest of the session's provider",
};

/** The model a choice that follows the session runs on: the provider's declared one, else the session's own. */
function followed(entry: FollowEntry, session: ProviderModelRoute): ProviderModelRoute {
  const declared =
    entry === "session:cheapest"
      ? cheapestModel(session.provider)
      : entry === "session:strongest"
        ? strongestModel(session.provider)
        : undefined;
  return { provider: session.provider, model: declared ?? session.model };
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";

function signInAccountLabel(provider: ProviderId, signInId: string): string {
  const name = providerDisplayName(provider);
  const number = extraSignInNumberOf(credentialsSnapshot(), provider, signInId);
  if (number === null) return name;
  return `${name}${[...String(number)].map((digit) => SUBSCRIPT_DIGITS[Number(digit)]).join("")}`;
}

/** A fixed entry as the catalog names it, or why it names nothing. */
function fixedTarget(entry: string): JobTarget | JobLine["status"] {
  if (entry === DUCKDUCKGO) return { provider: DUCKDUCKGO };
  const parsed = parseJobEntry(entry);
  if (parsed === null) return "unknownModel";
  const signIn = parsed.signInId ? { signInId: parsed.signInId } : {};
  if (parsed.model === undefined) return { provider: parsed.provider, ...signIn };
  const model = findModel({ provider: parsed.provider, model: parsed.model });
  return model?.provider === parsed.provider
    ? { provider: parsed.provider, model: model.id, ...signIn }
    : "unknownModel";
}

function extraSignInStopDetail(
  provider: ProviderId,
  signInId: string,
  reason: SessionSignInStopReason,
): string {
  const label = signInAccountLabel(provider, signInId);
  if (reason === "expired") return `${label} has expired.`;
  if (reason === "held") return `${label} is held by environment credential.`;
  return `${label} was removed.`;
}

function targetName(target: JobTarget): string {
  return target.provider === DUCKDUCKGO ? "DuckDuckGo" : providerDisplayName(target.provider);
}

function quotaDetail(
  provider: ProviderId,
  model: string | undefined,
  session?: SessionSignInRef | null,
): string | null {
  const routeability = providerRouteability(provider, undefined, model, session);
  if (!routeability.quotaBlocked) return null;
  const resetsAt = routeability.routing.state.resetsAtEpochMs;
  const reset = resetsAt === undefined ? null : formatResetTime(Math.floor(resetsAt / 1000));
  return `${providerDisplayName(provider)} is out of quota${reset ? ` until ${reset}` : ""}.`;
}

/**
 * A choice on the session's own provider runs on the account the session is on, whichever
 * account the choice names; on any other provider the named account stands.
 */
function onSessionAccount<T extends JobModelTarget | JobProviderTarget>(
  target: T,
  input: JobInput,
): T {
  if (!input.sessionId) return target;
  if (target.provider !== input.session?.provider) return target;
  const signInId = sessionSignInIds({ sessionId: input.sessionId })[target.provider] ?? null;
  return { ...target, signInId };
}

function describeLine(
  job: JobId,
  entry: string,
  input: JobInput,
  credentials: CredentialsBundle | null,
): JobLine {
  const definition = JOBS[job];
  const follows = isFollowEntry(entry);
  if (follows && !definition.follows.includes(entry))
    return { entry, follows, status: "cannot", detail: "This job cannot follow the session." };
  if (follows && input.session === null)
    return { entry, follows, status: "cannot", detail: "No session to follow." };
  const named = follows && input.session ? followed(entry, input.session) : fixedTarget(entry);
  if (typeof named === "string")
    return { entry, follows, status: named, detail: `Nothing offers ${entry}.` };
  const signInId = "signInId" in named ? named.signInId : undefined;
  const target =
    definition.unit === "provider"
      ? { provider: named.provider, ...(signInId !== undefined ? { signInId } : {}) }
      : named;
  const able = definition.runs(target as JobTarget, follows, {
    sessionId: input.sessionId,
    credentials,
  });
  const runs: JobTarget | null =
    able === null || follows || able.provider === DUCKDUCKGO ? able : onSessionAccount(able, input);
  if (runs === null || matchesWithout(runs, follows, input))
    return {
      entry,
      follows,
      ...(runs === null ? {} : { refused: true as const }),
      status: "cannot",
      detail: `${targetName(target as JobTarget)} has no ${definition.noun}.`,
    };
  if (follows || runs.provider === DUCKDUCKGO) {
    if (definition.ready && runs.provider !== DUCKDUCKGO) {
      return definition.ready(runs.provider, credentials)
        ? { entry, follows, target: runs, status: "ready" }
        : {
            entry,
            follows,
            target: runs,
            status: "signedOut",
            detail: `Sign in to ${providerDisplayName(runs.provider)}.`,
          };
    }
    return { entry, follows, target: runs, status: "ready" };
  }
  const provider = runs.provider;
  const runSignInId = runs.signInId;
  if (typeof runSignInId === "string") {
    try {
      const resolved = resolveExtraSignIn(provider, runSignInId);
      const gap =
        resolved.kind === "extra" ? extraSignInJobGap(job, provider, resolved.entry.kind) : null;
      if (gap !== null) {
        return {
          entry,
          follows,
          target: runs,
          status: "cannot",
          detail: gap,
        };
      }
    } catch (error) {
      if (isSessionSignInStop(error)) {
        return {
          entry,
          follows,
          target: runs,
          status: "signedOut",
          detail: extraSignInStopDetail(provider, runSignInId, error.reason),
        };
      }
      throw error;
    }
  }
  if (definition.ready) {
    if (typeof runSignInId === "string") return { entry, follows, target: runs, status: "ready" };
    return definition.ready(provider, credentials)
      ? { entry, follows, target: runs, status: "ready" }
      : {
          entry,
          follows,
          target: runs,
          status: "signedOut",
          detail: `Sign in to ${providerDisplayName(provider)}.`,
        };
  }
  const model = "model" in runs && typeof runs.model === "string" ? runs.model : undefined;
  // Off the session's provider, a choice that names no account means the standard one.
  const fixedSignInId = typeof runSignInId === "string" ? runSignInId : null;
  const sessionRef: SessionSignInRef = {
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...signInOverrideRef(provider, fixedSignInId),
  };
  if (!hasSessionProviderCredential(credentials, provider, sessionRef))
    return {
      entry,
      follows,
      target: runs,
      status: "signedOut",
      detail: `Sign in to ${providerDisplayName(provider)}.`,
    };
  const quota = quotaDetail(provider, model, sessionRef);
  if (quota !== null)
    return { entry, follows, target: runs, status: "quotaBlocked", detail: quota };
  return { entry, follows, target: runs, status: "ready" };
}

function sentenceCase(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function choiceReason(line: JobLine): string {
  return isFollowEntry(line.entry) ? FOLLOW_REASON[line.entry] : "first choice";
}

/**
 * The target a job runs on now, and why: the first choice of its list that can do the
 * job. When none can, the first choice that names a target the job runs on is used
 * anyway, so the job reports its own failure; with none, the job's fallback service
 * or nothing.
 */
export function resolveJob(job: JobId, input: JobInput): JobResolution {
  const credentials = input.credentials === undefined ? loadCredentialsSync() : input.credentials;
  const entries = jobList(job, input.config);
  const session =
    input.session && JOBS[job].preferSession?.(input.session)
      ? describeLine(job, "session", input, credentials)
      : null;
  if (session?.status === "ready") {
    if (job === "imageGeneration" && entries.length === 0) {
      return {
        job,
        native: "off",
        lines: [],
        uses: -1,
        target: null,
        reason: "Image generation is turned off.",
      };
    }
    return {
      job,
      native: "active",
      lines: [session],
      uses: 0,
      target: session.target ?? null,
      reason: choiceReason(session),
    };
  }
  const lines = entries.map((entry) => describeLine(job, entry, input, credentials));
  const using = (uses: number, reason: string): JobResolution => ({
    job,
    lines,
    uses,
    target: lines[uses]?.target ?? null,
    reason,
  });
  const first = lines[0];
  const ready = lines.findIndex((line) => line.status === "ready");
  if (ready === 0 && first) return using(0, choiceReason(first));
  if (ready > 0) return using(ready, `backup: ${first?.detail ?? ""}`);
  const named = lines.findIndex((line) => line.target !== undefined);
  if (named >= 0) return using(named, lines[named]?.detail ?? "");
  const { whenNone } = JOBS[job];
  return {
    job,
    lines,
    uses: -1,
    target: whenNone === "session" ? input.session : (whenNone ?? null),
    reason: first?.detail ?? `${sentenceCase(JOBS[job].noun)} is turned off.`,
  };
}

/** The sign-in a job resolution targets: extra id, null for fixed standard, undefined for follow. */
export function jobSignInId(resolution: JobResolution): string | null | undefined {
  const { target, lines, uses } = resolution;
  if (target === null || target.provider === DUCKDUCKGO) return undefined;
  const follows = uses >= 0 ? (lines[uses]?.follows ?? false) : false;
  if (follows) return undefined;
  return "signInId" in target && typeof target.signInId === "string" ? target.signInId : null;
}

/** The route a model job runs on; a model job always names a model. */
export function jobRoute(resolution: JobResolution): JobModelTarget | null {
  const { target } = resolution;
  if (target === null || !("model" in target)) return null;
  const signInId = jobSignInId(resolution);
  return {
    provider: target.provider,
    model: target.model,
    ...(signInId !== undefined ? { signInId } : {}),
  };
}

/** The provider and optional sign-in a provider job runs on, or null when off or DuckDuckGo. */
export function jobProviderTarget(resolution: JobResolution): JobProviderTarget | null {
  const { target } = resolution;
  if (target === null || target.provider === DUCKDUCKGO) return null;
  const signInId = jobSignInId(resolution);
  return {
    provider: target.provider,
    ...(signInId !== undefined ? { signInId } : {}),
  };
}

/** The provider a provider job runs on, or null when it is off or runs on the search service. */
export function jobProvider(resolution: JobResolution): ProviderId | null {
  return jobProviderTarget(resolution)?.provider ?? null;
}

/** The provider a provider job runs on for a session on `provider`; such a job reads no model. */
export function providerJobResolution(
  job: JobId,
  provider: string,
  config: UserConfig,
  sessionId?: string,
): JobResolution {
  const session = isProviderId(provider) ? { provider, model: "" } : null;
  return resolveJob(job, { session, config, sessionId });
}

export function providerJobTargetFor(
  job: JobId,
  provider: string,
  config: UserConfig,
  sessionId?: string,
): JobProviderTarget | null {
  return jobProviderTarget(providerJobResolution(job, provider, config, sessionId));
}

export function providerJobFor(
  job: JobId,
  provider: string,
  config: UserConfig,
  sessionId?: string,
): ProviderId | null {
  return jobProvider(providerJobResolution(job, provider, config, sessionId));
}
