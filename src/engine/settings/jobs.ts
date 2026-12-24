import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { listProviderConfigs } from "@/engine/contract/registry.ts";
import {
  availableModelsForProvider,
  defaultModelForProvider,
  findModel,
} from "@/engine/model/catalog.ts";
import { cheapestModel, strongestModel } from "@/engine/model/facts/cheapest-strongest.ts";
import {
  DUCKDUCKGO,
  extraSignInJobGap,
  FOLLOW_ENTRIES,
  type FollowEntry,
  formatJobEntry,
  JOBS,
  type JobId,
  type JobTarget,
  jobList,
  jobListPatch,
  parseJobEntry,
  startingRoute,
} from "@/engine/model/jobs/jobs.ts";
import { type JobLine, resolveJob } from "@/engine/model/jobs/resolve.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { MAX_JOB_CHOICES } from "@/kernel/config/job-lists.ts";
import {
  type ProviderId,
  type ProviderModelRoute,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import {
  credentialsSnapshot,
  hasConfiguredProviderCredential,
} from "@/kernel/storage/credentials.ts";
import { extraSignInNumberOf } from "@/kernel/storage/extra-sign-ins.ts";
import type { SettingEntry } from "./catalog.ts";
import {
  type JobTargetView,
  type LineupChoice,
  type LineupSetting,
  SETTING_GROUP_PAGES,
  type SettingGroup,
  type SettingsContext,
} from "./types.ts";

/** The jobs a reader can point elsewhere, each as one row of the Models page. */
const JOB_ROWS: readonly {
  job: JobId;
  label: string;
  help: string;
  group: SettingGroup;
}[] = [
  {
    job: "imageParsing",
    label: "Reading images",
    help: "Describes an image for a session whose model cannot see it.",
    group: "Overrides",
  },
  {
    job: "imageGeneration",
    label: "Generating images",
    help: "Draws an image when the agent makes one.",
    group: "Overrides",
  },
  {
    job: "webSearch",
    label: "Web search",
    help: "Searches the web for the agent.",
    group: "Overrides",
  },
  {
    job: "dictation",
    label: "Dictation",
    help: "Turns your speech into text.",
    group: "Voice",
  },
  {
    job: "voiceConversation",
    label: "Voice conversation",
    help: "Which provider you talk with. The first time the session's own cannot, you confirm the one used.",
    group: "Voice",
  },
];

const JOB_SETTING_PREFIX = "job.";

const FOLLOW_COPY: Record<FollowEntry, { label: string; help: string }> = {
  session: {
    label: "Same as the session",
    help: "The session's own model, or its provider for a job a provider does.",
  },
  "session:cheapest": {
    label: "Cheapest of the session's provider",
    help: "The light model the session's provider names.",
  },
  "session:strongest": {
    label: "Strongest of the session's provider",
    help: "The top model the session's provider names.",
  },
};

export function jobSettingId(job: JobId): string {
  return `${JOB_SETTING_PREFIX}${job}`;
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";

function providerSignInLabel(provider: ProviderId, signInId?: string | null): string {
  const name = providerDisplayName(provider);
  if (!signInId) return name;
  const number = extraSignInNumberOf(credentialsSnapshot(), provider, signInId);
  if (number === null) return name;
  return `${name}${[...String(number)].map((digit) => SUBSCRIPT_DIGITS[Number(digit)]).join("")}`;
}

function targetView(target: JobTarget): JobTargetView {
  if (target.provider === DUCKDUCKGO)
    return { label: "DuckDuckGo", provider: { id: DUCKDUCKGO, name: "DuckDuckGo" } };
  const name = providerSignInLabel(target.provider, target.signInId);
  const provider = { id: target.provider, name };
  if (!("model" in target)) return { label: provider.name, provider };
  const modelName = findModel(target)?.displayName ?? target.model;
  return {
    route: formatJobEntry(target),
    label: `${modelName} · ${provider.name}`,
    provider,
  };
}

function entryLabel(entry: string): string {
  if ((FOLLOW_ENTRIES as readonly string[]).includes(entry))
    return FOLLOW_COPY[entry as FollowEntry].label;
  if (entry === DUCKDUCKGO) return "DuckDuckGo";
  const parsed = parseJobEntry(entry);
  if (!parsed) return entry;
  const known = providerLabel(parsed.provider, parsed.signInId);
  if (parsed.model === undefined) return known ?? entry;
  const display = known ? findModel({ provider: parsed.provider, model: parsed.model }) : undefined;
  return display && known ? `${display.displayName} · ${known}` : entry;
}

function providerLabel(id: ProviderId, signInId?: string): string | undefined {
  return listProviderConfigs().some((config) => config.provider.id === id)
    ? providerSignInLabel(id, signInId)
    : undefined;
}

function choice(line: JobLine): LineupChoice {
  return {
    entry: line.entry,
    follows: line.follows,
    label: entryLabel(line.entry),
    ...(line.target ? { resolves: targetView(line.target) } : {}),
    status: line.status,
    ...(line.detail ? { detail: line.detail } : {}),
  };
}

/** Every provider and model the job can run on, among the connected accounts now. */
function fixedChoices(job: JobId, ctx: SettingsContext): LineupSetting["fixed"] {
  const definition = JOBS[job];
  const accounts: { provider: ProviderId; signInId?: string }[] = [];
  for (const config of listProviderConfigs()) {
    const id = config.provider.id;
    if (hasConfiguredProviderCredential(ctx.credentials, id)) {
      accounts.push({ provider: id });
    }
    for (const extra of extraSignInSupport(id)?.list() ?? []) {
      if (!extra.usable) continue;
      if (extraSignInJobGap(job, id, extra.kind) !== null) continue;
      accounts.push({ provider: id, signInId: extra.id });
    }
  }
  const targets: JobTarget[] =
    definition.unit === "provider"
      ? accounts
      : accounts.flatMap(({ provider, signInId }) =>
          availableModelsForProvider(provider).map((model) => ({
            provider,
            model: model.id,
            ...(signInId ? { signInId } : {}),
          })),
        );
  if (job === "webSearch") targets.push({ provider: DUCKDUCKGO });
  return targets
    .filter((target) => {
      const runs = definition.runs(target, false, ctx);
      return runs !== null && formatJobEntry(runs) === formatJobEntry(target);
    })
    .map((target) => ({
      entry: formatJobEntry(target),
      label: targetView(target).label,
      status: "ready" as const,
    }));
}

/** What a choice that follows the session gives a session on each signed-in provider. */
function byProvider(job: JobId, ctx: SettingsContext): LineupSetting["byProvider"] {
  return listProviderConfigs()
    .map((config) => config.provider.id)
    .filter((id) => hasConfiguredProviderCredential(ctx.credentials, id))
    .map((provider) => {
      const session = { provider, model: defaultModelForProvider(provider) };
      const resolution = resolveJob(job, {
        session,
        sessionId: ctx.sessionId,
        config: ctx.config,
        credentials: ctx.credentials,
      });
      return {
        provider: { id: provider, name: providerDisplayName(provider) },
        uses: resolution.target ? targetView(resolution.target) : null,
        reason: resolution.reason,
      };
    });
}

/** The session a job row resolves for: the one in view, else the model a new session starts on. */
export function jobAnchor(ctx: SettingsContext): ProviderModelRoute {
  return (
    ctx.anchor ??
    (ctx.route
      ? { provider: ctx.route.provider, model: ctx.route.model }
      : startingRoute(ctx.config))
  );
}

function lineup(row: (typeof JOB_ROWS)[number], ctx: SettingsContext): LineupSetting {
  const { job } = row;
  const definition = JOBS[job];
  const anchor = jobAnchor(ctx);
  const resolution = resolveJob(job, {
    session: anchor,
    sessionId: ctx.sessionId,
    config: ctx.config,
    credentials: ctx.credentials,
  });
  const list = jobList(job, ctx.config);
  return {
    kind: "lineup",
    id: jobSettingId(job),
    label: row.label,
    help: row.help,
    group: row.group,
    page: SETTING_GROUP_PAGES[row.group],
    unit: definition.unit,
    value: resolution.lines.map(choice),
    uses: {
      index: resolution.uses,
      ...(resolution.target ? { target: targetView(resolution.target) } : {}),
      reason: resolution.reason,
    },
    session: targetView(anchor),
    ...(resolution.native ? { native: resolution.native } : {}),
    follow:
      resolution.native === "active"
        ? []
        : definition.follows.map((entry) => ({ entry, ...FOLLOW_COPY[entry] })),
    fixed: resolution.native ? [] : fixedChoices(job, ctx),
    byProvider: byProvider(job, ctx),
    min: definition.min ?? 0,
    max: MAX_JOB_CHOICES,
    overridden:
      !resolution.native && JSON.stringify(list) !== JSON.stringify(jobList(job, DEFAULT_CONFIG)),
  };
}

/** One row per job, each listing its choices as they resolve now; saving a list writes the jobs key. */
export function jobEntries(ctx: SettingsContext, group: SettingGroup): SettingEntry[] {
  return JOB_ROWS.filter((row) => row.group === group).map((row) => ({
    setting: lineup(row, ctx),
    write: (value) => ({
      patch: jobListPatch(row.job, Array.isArray(value) ? (value as string[]) : null, ctx.config),
      scope: { kind: "user" },
    }),
  }));
}

/** The job a `job.*` setting id names. */
export function jobOfSetting(id: string): JobId | undefined {
  return JOB_ROWS.find((row) => jobSettingId(row.job) === id)?.job;
}

/** Each provider's declared cheapest and strongest model, as a reader names them. */
export function providerModelFacts(): {
  provider: { id: ProviderId; name: string };
  cheapest: JobTargetView;
  strongest: JobTargetView;
}[] {
  return listProviderConfigs().flatMap(({ provider: { id } }) => {
    const cheapest = cheapestModel(id);
    const strongest = strongestModel(id);
    if (cheapest === undefined || strongest === undefined) return [];
    return [
      {
        provider: { id, name: providerDisplayName(id) },
        cheapest: targetView({ provider: id, model: cheapest }),
        strongest: targetView({ provider: id, model: strongest }),
      },
    ];
  });
}

/** A fixed entry as the catalog names it, or null when it names no provider, model or service. */
function namedTarget(entry: string): JobTarget | null {
  if (entry === DUCKDUCKGO) return { provider: DUCKDUCKGO };
  const parsed = parseJobEntry(entry);
  if (!parsed) return null;
  const signIn = parsed.signInId ? { signInId: parsed.signInId } : {};
  if (parsed.model === undefined) return { provider: parsed.provider, ...signIn };
  const model = findModel({ provider: parsed.provider, model: parsed.model });
  return model?.provider === parsed.provider
    ? { provider: parsed.provider, model: model.id, ...signIn }
    : null;
}

/** The entries a job's list takes, as stored, or why one of them cannot be taken. */
export function acceptedEntries(
  setting: LineupSetting,
  value: readonly string[],
  ctx: SettingsContext,
): string[] | { refusal: string } {
  const job = jobOfSetting(setting.id);
  if (job === undefined) return { refusal: "That setting cannot be changed right now." };
  const definition = JOBS[job];
  const accepted: string[] = [];
  for (const entry of value) {
    let stored = entry;
    if ((FOLLOW_ENTRIES as readonly string[]).includes(entry)) {
      if (!definition.follows.includes(entry as FollowEntry))
        return { refusal: `${setting.label} cannot follow the session that way.` };
    } else {
      const named = namedTarget(entry);
      if (named === null)
        return {
          refusal: `${setting.label} takes a provider/model, a provider or a choice that follows the session, not "${entry}".`,
        };
      const signInId = "signInId" in named ? named.signInId : undefined;
      const target =
        definition.unit === "provider"
          ? { provider: named.provider, ...(signInId ? { signInId } : {}) }
          : named;
      if (definition.runs(target as JobTarget, false, ctx) === null)
        return {
          refusal: `${targetView(target as JobTarget).label} cannot do ${definition.noun}.`,
        };
      stored = formatJobEntry(target as JobTarget);
    }
    if (accepted.includes(stored))
      return { refusal: `${setting.label} lists ${stored} more than once.` };
    accepted.push(stored);
  }
  return accepted;
}
