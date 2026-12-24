import type { NativeJobState } from "@/engine/model/jobs/resolve.ts";
import type { OutputStyleOption } from "@/engine/output-styles/loader.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

export interface SettingOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * The screen each group of settings is shown on, groups in the order a page lists
 * them: routing holds the models chosen in place of the session's own and the
 * orchestration of agents, voice what speaking and listening use.
 */
export const SETTING_GROUP_PAGES = {
  Overrides: "routing",
  Agents: "routing",
  Permissions: "agent",
  Conversation: "agent",
  Workflows: "agent",
  Responses: "agent",
  Voice: "voice",
} as const;

export type SettingGroup = keyof typeof SETTING_GROUP_PAGES;
export type SettingPage = (typeof SETTING_GROUP_PAGES)[SettingGroup];

/** Each page as a reader names it, in order. */
export const SETTING_PAGES: readonly { id: SettingPage; label: string }[] = [
  { id: "routing", label: "Models" },
  { id: "agent", label: "Behaviour" },
  { id: "voice", label: "Voice" },
];

interface SettingBase {
  id: string;
  label: string;
  help?: string;
  group: SettingGroup;
  page: SettingPage;
}

export interface ChoiceSetting extends SettingBase {
  kind: "choice";
  value: string;
  /** What can be chosen now. */
  options: SettingOption[];
  /** The current value when it is not among the options, described as the reader sees it. */
  current?: SettingOption;
}

export interface ToggleSetting extends SettingBase {
  kind: "toggle";
  value: boolean;
}

export interface TextSetting extends SettingBase {
  kind: "text";
  value: string;
  /** What an empty value means. */
  placeholder: string;
}

export type RouteStatus = "ready" | "signedOut" | "quotaBlocked" | "unknownModel";

/** What a job runs on, as a reader names it. */
export interface JobTargetView {
  /** `provider/model`, for a job that runs on a model. */
  route?: string;
  /** "Haiku 5.5 · Anthropic", or the provider's or service's name. */
  label: string;
  provider: { id: string; name: string };
}

export type LineupStatus = RouteStatus | "cannot";

/** One choice of a job's list, as it resolves now. */
export interface LineupChoice {
  /** As stored: `session`, `session:cheapest`, `session:strongest`, `provider/model`, a provider id, or `duckduckgo`. */
  entry: string;
  /** The choice follows the session rather than naming one fixed target. */
  follows: boolean;
  label: string;
  /** What the choice runs on now, when it names something the job can run on. */
  resolves?: JobTargetView;
  status: LineupStatus;
  detail?: string;
}

/** A job's ordered choices: the first that can do the job now is used. */
export interface LineupSetting extends SettingBase {
  kind: "lineup";
  native?: NativeJobState;
  unit: "model" | "provider";
  value: LineupChoice[];
  /** The choice that runs now and why; index -1 when the job is off or runs on its fallback service. */
  uses: { index: number; target?: JobTargetView; reason: string };
  /** The session the choices resolve for. */
  session: JobTargetView;
  /** The choices that follow the session this job takes. */
  follow: { entry: string; label: string; help: string }[];
  /** Every fixed choice that can do the job, among the providers signed in now. */
  fixed: { entry: string; label: string; status: LineupStatus }[];
  /** What the job runs on for a session on each signed-in provider. */
  byProvider: {
    provider: { id: string; name: string };
    uses: JobTargetView | null;
    reason: string;
  }[];
  min: number;
  max: number;
  /** The list differs from the built-in one. */
  overridden: boolean;
}

export type Setting = ChoiceSetting | ToggleSetting | TextSetting | LineupSetting;

/** A value a setting accepted: its own kind's, entries in order, or null to return to the built-in. */
export type SettingValue = string | boolean | string[] | null;

/** The route of the session the reader is looking at, when there is one. */
export type SettingsRoute = Pick<BrokerState, "provider" | "model" | "fastMode" | "multiProvider">;

export interface SettingsContext {
  /** User settings; with a directory, the output style as that directory resolves it. */
  config: UserConfig;
  /** Null while credentials are still loading. */
  credentials: CredentialsBundle | null;
  /**
   * The working directory of the session in view. Its output style is the
   * directory's own; without one, every setting is the user's.
   */
  directory?: string;
  outputStyles: readonly OutputStyleOption[];
  route?: SettingsRoute;
  sessionId?: string | undefined;
  /** The session the job rows resolve for when no session is open; else the route's, else a new session's. */
  anchor?: ProviderModelRoute;
  /** Microphones and speakers a conversation can open; absent or null offers the system default only. */
  audioDevices?: AudioDeviceList | null;
}

/** What a session that is open applies at once, beyond the saved value. */
export type SettingEffect = { kind: "multiProvider"; enabled: boolean };

/** Keys to write; an undefined value removes the key. */
export type SettingPatch = { [K in keyof UserConfig]?: UserConfig[K] | undefined };

/** Where a change is saved: user settings, or one directory's local file. */
export type SettingScope = { kind: "user" } | { kind: "local"; directory: string };

export interface SettingChange {
  id: string;
  patch: SettingPatch;
  scope: SettingScope;
  effect?: SettingEffect;
}
