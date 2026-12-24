import {
  normalizeDefaultMode,
  normalizeEnabledPlugins,
  normalizeFastModeByProvider,
  normalizeHooksConfig,
  normalizeImageGenerator,
  normalizeOptionalProviderId,
  normalizeSearchFallback,
  normalizeStatuslineConfig,
  normalizeWorkflowSizeClass,
  type SettingsPermissions,
  type SettingsSandboxConfig,
  type UserConfig,
} from "@/kernel/config/config.ts";
import { normalizeEditorMode } from "@/kernel/config/editor-mode.ts";
import { normalizeJobLists } from "@/kernel/config/job-lists.ts";
import { isNotificationChannel } from "@/kernel/config/notification-channels.ts";
import { parseHostedSearchSettings } from "@/kernel/config/search.ts";
import type {
  AnySettingDescriptor,
  SettingDescriptor,
} from "@/kernel/config/setting-descriptor.ts";
import type { ThemeSetting } from "@/kernel/config/theme-names.ts";
import type { McpServerPolicyEntry } from "@/kernel/mcp/protocol/types.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import { isVoiceProviderSelection } from "@/kernel/std/types/provider-ids.ts";

import { isDuplexMode } from "@/kernel/std/types/voice-duplex.ts";
import { spokenLanguageTag } from "@/kernel/std/types/voice-language.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

function setting<K extends keyof UserConfig>(d: SettingDescriptor<K>): SettingDescriptor<K> {
  return d;
}

const heldUntilTrusted = (): undefined => undefined;

/** Only switching a plugin off applies before trust; switching one on waits. */
function disabledPluginsOnly(value: unknown): Record<string, boolean> | undefined {
  const disabled = Object.entries(normalizeEnabledPlugins(value) ?? {}).filter(
    ([, enabled]) => !enabled,
  );
  return disabled.length > 0 ? Object.fromEntries(disabled) : undefined;
}

/** Deny and ask rules apply before trust; allow rules and extra folders wait. */
export function restrictingRulesOnly(value: unknown): SettingsPermissions | undefined {
  if (!isRecord(value)) return undefined;
  const restricting: SettingsPermissions = {};
  for (const behavior of ["deny", "ask"] as const) {
    const patterns = value[behavior];
    if (!Array.isArray(patterns)) continue;
    restricting[behavior] = patterns.filter(
      (pattern): pattern is string => typeof pattern === "string",
    );
  }
  return Object.keys(restricting).length > 0 ? restricting : undefined;
}

const isBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const isString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const isPlainObject = (v: unknown): boolean => !!v && typeof v === "object" && !Array.isArray(v);

// A valid entry has exactly one of the three matchers, ensuring they are mutually exclusive.
function isMcpServerPolicyEntry(v: unknown): v is McpServerPolicyEntry {
  if (!isPlainObject(v)) return false;
  const entry = v as Record<string, unknown>;
  const hasName = typeof entry.serverName === "string" && entry.serverName.length > 0;
  const hasCommand =
    Array.isArray(entry.serverCommand) &&
    entry.serverCommand.length > 0 &&
    entry.serverCommand.every((s) => typeof s === "string");
  const hasUrl = typeof entry.serverUrl === "string" && entry.serverUrl.length > 0;
  return [hasName, hasCommand, hasUrl].filter(Boolean).length === 1;
}

const isMcpServerPolicyEntryList = (v: unknown): McpServerPolicyEntry[] | undefined =>
  Array.isArray(v) ? v.filter(isMcpServerPolicyEntry) : undefined;

/**
 * Single source of truth for which scopes hold each setting and how its value
 * folds across scopes. `resolveConfig` and `updateSetting` both derive from it.
 * Adding a setting is one entry here — no parallel scope list to keep in sync.
 */
export const SETTING_REGISTRY: readonly AnySettingDescriptor[] = [
  // Scalar/object, user-only, override.
  setting({
    key: "outputStyle",
    scopes: ["user", "project", "local"],
    merge: "override",
    validate: isString,
  }),
  setting({ key: "language", scopes: ["user"], merge: "override", validate: isString }),
  setting({ key: "autoCompact", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "showTips", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "preferredNotifChannel",
    scopes: ["user", "project", "local", "session", "policy"],
    merge: "override",
    validate: (value) => (isNotificationChannel(value) ? value : undefined),
  }),
  setting({
    key: "messageIdleNotifThresholdMs",
    scopes: ["user"],
    merge: "override",
    validate: (value) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined,
  }),
  setting({
    key: "showThinkingSummaries",
    scopes: ["user", "session"],
    merge: "override",
    validate: isBool,
  }),
  setting({ key: "verbose", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "fastMode", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "antigravityGoogleOneAi",
    scopes: ["user"],
    merge: "override",
    validate: isBool,
  }),
  setting({
    key: "imageGenProvider",
    scopes: ["user"],
    merge: "override",
    validate: normalizeImageGenerator,
  }),
  setting({
    key: "voiceProvider",
    scopes: ["user"],
    merge: "override",
    validate: (v) => (isVoiceProviderSelection(v) ? v : undefined),
  }),
  setting({ key: "voiceInputDevice", scopes: ["user"], merge: "override", validate: isString }),
  setting({ key: "voiceOutputDevice", scopes: ["user"], merge: "override", validate: isString }),
  setting({
    key: "voiceDuplex",
    scopes: ["user"],
    merge: "override",
    validate: (v) => (isDuplexMode(v) ? v : undefined),
  }),
  setting({
    key: "voiceSpeed",
    scopes: ["user"],
    merge: "override",
    validate: (value) =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined,
  }),
  setting({
    key: "voiceLanguage",
    scopes: ["user"],
    merge: "override",
    validate: spokenLanguageTag,
  }),
  setting({ key: "voiceStyle", scopes: ["user"], merge: "override", validate: isString }),
  setting({ key: "antigravityVoice", scopes: ["user"], merge: "override", validate: isString }),
  setting({
    key: "webSearchFallbackProvider",
    scopes: ["user"],
    merge: "override",
    validate: normalizeSearchFallback,
  }),
  setting({
    key: "xaiSearch",
    scopes: ["user", "project", "local", "session", "policy"],
    merge: "override",
    validate: parseHostedSearchSettings,
  }),
  setting({ key: "memoryRecall", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "autoMemoryEnabled", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "instructionFileExcludes",
    scopes: ["user", "project", "local", "policy"],
    merge: "union",
    validate: (v) =>
      Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined,
  }),
  setting({ key: "ultracode", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "goalTools", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "enableWorkflows", scopes: ["user"], merge: "override", validate: isBool }),
  setting({ key: "parallelTasks", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "workflowSizeGuideline",
    scopes: ["user"],
    merge: "override",
    validate: (value) => {
      const normalized = normalizeWorkflowSizeClass(value);
      return normalized === value ? normalized : undefined;
    },
  }),
  setting({ key: "enableUserWorkflows", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "enableProjectWorkflows",
    scopes: ["user"],
    merge: "override",
    validate: isBool,
  }),
  setting({
    key: "cachedExtraUsageDisabledReason",
    scopes: ["user"],
    merge: "override",
    validate: (v) => (v === null || typeof v === "string" ? v : undefined),
  }),
  setting({
    key: "cleanupPeriodDays",
    scopes: ["user"],
    merge: "override",
    // 0 turns retention off: nothing expires.
    validate: (v) =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined,
  }),
  setting({ key: "multiProvider", scopes: ["user"], merge: "override", validate: isBool }),
  setting({
    key: "statusline",
    scopes: ["user"],
    merge: "override",
    validate: normalizeStatuslineConfig,
  }),
  setting({
    key: "editorMode",
    scopes: ["user"],
    merge: "override",
    validate: normalizeEditorMode,
  }),
  setting({
    key: "theme",
    scopes: ["user"],
    merge: "override",
    validate: (v) => (typeof v === "string" ? (v as ThemeSetting) : undefined),
  }),
  setting({
    key: "enabledPlugins",
    scopes: ["user", "project", "local", "session", "policy"],
    merge: "map-override",
    validate: normalizeEnabledPlugins,
    beforeTrust: disabledPluginsOnly,
  }),
  setting({ key: "jobs", scopes: ["user"], merge: "override", validate: normalizeJobLists }),
  setting({
    key: "imageParserModel",
    scopes: ["user"],
    merge: "override",
    validate: (v) => (typeof v === "string" && v.length > 0 ? v : undefined),
  }),
  setting({
    key: "terminalProgressBarEnabled",
    scopes: ["user"],
    merge: "override",
    validate: isBool,
  }),

  // Internal engine state — user-only, no external scope ever supplies it.
  setting({ key: "global", scopes: ["user"], merge: "override" }),
  setting({ key: "projects", scopes: ["user"], merge: "override" }),

  // User + session (session write path deferred to owner UX ratification).
  setting({
    key: "defaultProvider",
    scopes: ["user", "session"],
    merge: "override",
    validate: normalizeOptionalProviderId,
  }),
  setting({
    key: "defaultModel",
    scopes: ["user", "session"],
    merge: "override",
    validate: (v) => (typeof v === "string" && v.length > 0 ? v : undefined),
  }),
  setting({
    key: "conversationFallbackProvider",
    scopes: ["user"],
    merge: "override",
    validate: normalizeOptionalProviderId,
  }),
  setting({
    key: "imageParserProvider",
    scopes: ["user", "session"],
    merge: "override",
    validate: normalizeOptionalProviderId,
  }),
  setting({
    key: "ultracodeEffort",
    scopes: ["user", "session"],
    merge: "override",
    validate: (v) =>
      typeof v === "string" && (EFFORT_LEVEL_VALUES as readonly string[]).includes(v)
        ? (v as UserConfig["ultracodeEffort"])
        : undefined,
  }),
  setting({
    key: "effortLevel",
    scopes: ["user"],
    merge: "override",
    validate: (v) =>
      typeof v === "string" && (EFFORT_LEVEL_VALUES as readonly string[]).includes(v)
        ? (v as UserConfig["effortLevel"])
        : undefined,
  }),
  setting({
    key: "fastModeByProvider",
    scopes: ["user", "session"],
    merge: "override",
    validate: normalizeFastModeByProvider,
  }),

  // User + policy ceiling (policy is last in precedence → admin wins).
  setting({
    key: "defaultMode",
    scopes: ["user", "policy"],
    merge: "override",
    validate: normalizeDefaultMode,
  }),
  setting({
    key: "sandbox",
    scopes: ["user", "policy"],
    merge: "override",
    validate: (v) => (isPlainObject(v) ? (v as SettingsSandboxConfig) : undefined),
  }),
  setting({
    key: "worktree",
    scopes: ["user", "project", "local"],
    merge: "override",
    validate: (v) => {
      if (!isPlainObject(v)) return undefined;
      const { baseRef, sparsePaths, symlinkDirectories } = v as {
        baseRef?: unknown;
        sparsePaths?: unknown;
        symlinkDirectories?: unknown;
      };
      if (baseRef !== undefined && baseRef !== "fresh" && baseRef !== "head") return undefined;
      const stringList = (value: unknown): boolean =>
        value === undefined ||
        (Array.isArray(value) && value.every((entry) => typeof entry === "string"));
      if (!stringList(sparsePaths) || !stringList(symlinkDirectories)) return undefined;
      return v as UserConfig["worktree"];
    },
  }),
  // Hook definitions accumulate rather than replace: a project's hooks for an
  // event run after the user's, and policy hooks after both.
  setting({
    key: "hooks",
    scopes: ["user", "project", "local", "session", "policy"],
    merge: "map-append",
    validate: normalizeHooksConfig,
    beforeTrust: heldUntilTrusted,
  }),

  // Set-union across user + project + local.
  setting({
    key: "disabledMcpServers",
    scopes: ["user", "project", "local"],
    merge: "union",
    validate: (v) =>
      Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined,
  }),
  // Project MCP trust applies every enabled persistent scope. Explicit server
  // decisions accumulate, while blanket trust follows scope precedence.
  setting({
    key: "disabledMcpjsonServers",
    scopes: ["user", "project", "local", "policy"],
    merge: "union",
    validate: (v) =>
      Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined,
  }),
  setting({
    key: "enabledMcpjsonServers",
    scopes: ["user", "project", "local", "policy"],
    merge: "union",
    validate: (v) =>
      Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined,
  }),
  setting({
    key: "enableAllProjectMcpServers",
    scopes: ["user", "project", "local", "policy"],
    merge: "override",
    validate: isBool,
  }),
  setting({
    key: "mcpTrustAccepted",
    scopes: ["user", "project", "local", "policy"],
    merge: "override",
    validate: isBool,
  }),
  // Enterprise MCP server allow/deny-list, policy-scope only: sourced solely
  // from managed-settings.json (see resolver.ts readPolicyRaw), never from
  // user/project/local settings.json, so a repo's own .mcp.json cannot grant
  // itself an exemption. Consulted in kernel/mcp/config.ts before a server is
  // ever added to the enabled/connectable config.
  setting({
    key: "deniedMcpServers",
    scopes: ["policy"],
    merge: "override",
    validate: isMcpServerPolicyEntryList,
  }),
  setting({
    key: "allowedMcpServers",
    scopes: ["policy"],
    merge: "override",
    validate: isMcpServerPolicyEntryList,
  }),
  setting({
    key: "allowManagedMcpServersOnly",
    scopes: ["policy"],
    merge: "override",
    validate: isBool,
  }),

  // Permissions block is carried coarsely; persist.ts does the rule-level merge.
  setting({
    key: "permissions",
    scopes: ["user", "project", "local", "policy"],
    merge: "override",
    validate: (v) => (isPlainObject(v) ? (v as SettingsPermissions) : undefined),
    beforeTrust: restrictingRulesOnly,
  }),
];

export function descriptorFor(key: keyof UserConfig): AnySettingDescriptor | undefined {
  return SETTING_REGISTRY.find((d) => d.key === key);
}
