import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { openSessionSignInId } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { listProviderConfigs } from "@/engine/contract/registry.ts";
import { effortLevelsForModel, modelDisplayWithContext } from "@/engine/model/catalog.ts";
import type { OutputStyleOption } from "@/engine/output-styles/loader.ts";
import { bedrockSignInSummary } from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import {
  type LineupSetting,
  SETTING_GROUP_PAGES,
  type Setting,
  type SettingGroup,
  type SettingPage,
  type SettingsContext,
  settingsFor,
} from "@/engine/settings/index.ts";
import { type UserConfig } from "@/kernel/config/config.ts";
import {
  DEFAULT_EDITOR_MODE,
  EDITOR_MODE_VALUES,
  type EditorMode,
} from "@/kernel/config/editor-mode.ts";
import {
  NOTIFICATION_CHANNELS,
  type NotificationChannel,
} from "@/kernel/config/notification-channels.ts";
import { wrapIndex } from "@/kernel/std/math.ts";
import { maskEmail, maskSecret } from "@/kernel/std/text/mask.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import { PERMISSION_MODES, permissionModeName } from "@/kernel/std/types/permission-mode.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  type CodexTokens,
  type CredentialsBundle,
  hasConfiguredProviderCredential,
  isCodexApiKeyCredential,
  isGoogleCloudApiKeyCredential,
  isOpenCodeGoApiKeyCredential,
  isOpenCodeGoOAuthCredential,
  isUsableGoogleCloudCredential,
  type OpenAiCustomCreds,
  resolveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { Color, type ColorValue } from "@/ui/theme/theme.ts";

import { windowRows } from "./window-roles.ts";

export type TabId = "details" | "models" | "behaviour" | "voice" | "terminal";

export type RowKind =
  | "permission"
  | "bool"
  | "language"
  | "imageGeneratorProvider"
  | "webSearchFallbackProvider"
  | "voiceProvider"
  | "imageParserProvider"
  | "imageParserModel"
  | "windowRole"
  | "workflowSizeGuideline"
  | "outputStyle"
  | "job"
  | "readonly";

export interface SettingsRow {
  label: string;
  labelSuffix?: string | undefined;
  labelSuffixWidth?: number | undefined;
  value?: string | undefined;
  description?: string | undefined;
  kind: RowKind;
  id?: string | undefined;
  /** The agent setting the row changes, when it is one. */
  settingId?: string | undefined;
  active?: boolean | undefined;
  muted?: boolean | undefined;
  valueColor?: ColorValue | undefined;
  /** Every value the row steps through, as drawn; present on a row whose value is one of a fixed set. */
  choices?: readonly string[] | undefined;
}

/** Rows that open a view of their own instead of stepping a value in place. */
const PANEL_OPENING_KINDS: ReadonlySet<RowKind> = new Set(["outputStyle", "language"]);

export function rowOpensPanel(row: SettingsRow): boolean {
  return PANEL_OPENING_KINDS.has(row.kind);
}

export interface ProviderCredentialDisplay {
  value: string;
  muted?: boolean | undefined;
  valueColor?: ColorValue | undefined;
}

export function configPatch(previous: UserConfig, next: UserConfig): Partial<UserConfig> {
  const patch: Partial<UserConfig> = {};
  const keys = new Set<keyof UserConfig>([
    ...(Object.keys(previous) as (keyof UserConfig)[]),
    ...(Object.keys(next) as (keyof UserConfig)[]),
  ]);
  for (const key of keys) {
    if (JSON.stringify(next[key]) !== JSON.stringify(previous[key]))
      patch[key] = next[key] as never;
  }
  return patch;
}

/**
 * The devices a conversation can open as the panel holds them: `listing` until
 * the listing it started returns, then what it found (null without the audio component).
 */
export type PanelDevices = AudioDeviceList | null | "listing";

/** What the settings pages are built from; a row build never lists the devices itself. */
export interface PageSources {
  state: Readonly<BrokerState>;
  cfg: UserConfig;
  credentials: CredentialsBundle | null;
  audioDevices?: PanelDevices;
}

/** The settings page each tab shows; the details and terminal tabs are the panel's own. */
const TAB_PAGES: Partial<Record<TabId, SettingPage>> = {
  models: "routing",
  behaviour: "agent",
  voice: "voice",
};

export function settingsPageOf(tab: TabId): SettingPage | null {
  return TAB_PAGES[tab] ?? null;
}

export function rowsFor(args: PageSources & { tab: TabId; version: string }): SettingsRow[] {
  const { tab, state, cfg, version, credentials } = args;
  const page = settingsPageOf(tab);
  if (page !== null) return pageRows(page, args);
  return tab === "details" ? detailsRows(state, version, credentials) : terminalRows(cfg);
}

export function detailsRows(
  state: Readonly<BrokerState>,
  version: string,
  credentials: CredentialsBundle | null,
): SettingsRow[] {
  const rows = [
    row("Version", version, "readonly"),
    row("cwd", process.cwd(), "readonly"),
    blank(),
    row(
      "Model",
      modelDisplayWithContext({ provider: state.provider, model: state.model }),
      "readonly",
    ),
    row("Permission mode", permissionLabel(state), "readonly"),
  ];
  if (effortLevelsForModel({ provider: state.provider, model: state.model }).length > 0) {
    const effortLabel = state.effort ?? "default";
    rows.push(row("Effort", effortLabel, "readonly", { valueColor: effortColor(effortLabel) }));
  }
  rows.push(
    blank(),
    row("Providers", undefined, "readonly", { muted: true }),
    ...providerAccountRows(state, credentials),
  );
  return rows;
}

function providerAccountRows(
  state: Readonly<BrokerState>,
  credentials: CredentialsBundle | null,
): SettingsRow[] {
  if (credentials === null) {
    return [row("Accounts", "checking", "readonly", { muted: true })];
  }
  const sessionId = getActiveSessionId();
  const accountRows: SettingsRow[] = [];
  for (const provider of sortProvidersByAuthKind(
    listProviderConfigs().map((config) => config.provider.id),
  )) {
    const activeSignIn =
      provider === state.provider
        ? sessionId === null
          ? null
          : openSessionSignInId(sessionId, provider)
        : undefined;
    if (hasConfiguredProviderCredential(credentials, provider)) {
      const display = providerCredentialDisplay(provider, credentials);
      const active = provider === state.provider && activeSignIn === null;
      const value = active ? `active · ${display.value}` : display.value;
      accountRows.push(
        row(providerSignInName(provider, null), value, "readonly", {
          muted: display.muted,
          valueColor: active ? Color.success : undefined,
        }),
      );
    }
    for (const entry of extraSignInSupport(provider)?.list() ?? []) {
      const active = provider === state.provider && activeSignIn === entry.id;
      const suffix = entry.ownLabel ? ` ${entry.label}` : undefined;
      const labelExtra =
        suffix !== undefined
          ? {
              labelSuffix: renderTextWithStyles(suffix, { color: Color.muted }),
              labelSuffixWidth: stringWidth(suffix),
            }
          : {};
      if (entry.unusable) {
        const value = active ? `active · ${entry.unusable.reason}` : entry.unusable.reason;
        accountRows.push(
          row(providerSignInName(provider, entry.number), value, "readonly", {
            ...labelExtra,
            muted: true,
            valueColor: active ? Color.success : undefined,
          }),
        );
        continue;
      }
      const baseValue = entry.identity ?? entry.kindLabel;
      const value = active ? `active · ${baseValue}` : baseValue;
      accountRows.push(
        row(providerSignInName(provider, entry.number), value, "readonly", {
          ...labelExtra,
          valueColor: active ? Color.success : undefined,
        }),
      );
    }
  }
  if (accountRows.length === 0) {
    return [row("Accounts", "none configured", "readonly", { muted: true })];
  }
  return accountRows;
}

/** How an agent setting sits in this panel: its row kind, and the id the panel searches by. */
const SETTING_ROWS: Record<string, { kind: RowKind; id?: string }> = {
  workflowSizeGuideline: { kind: "workflowSizeGuideline" },
  outputStyle: { kind: "outputStyle" },
  language: { kind: "language" },
};

/** Settings whose choices are the devices listed, shown as listing until the list arrives. */
const DEVICE_SETTINGS = new Set(["voiceInputDevice", "voiceOutputDevice"]);

function listingRow(setting: Setting): SettingsRow {
  return row(setting.label, "Listing devices…", "readonly", { muted: true });
}

/** Toggles this panel names enabled/disabled; the rest read true/false. */
const ENABLED_TOGGLES = new Set(["multiProvider", "parallelTasks", "enableWorkflows"]);

function settingValueText(setting: Setting): string {
  switch (setting.kind) {
    case "toggle":
      if (ENABLED_TOGGLES.has(setting.id)) return setting.value ? "enabled" : "disabled";
      return boolText(setting.value);
    case "text":
      return setting.value || setting.placeholder;
    case "choice":
      return (
        setting.options.find((option) => option.value === setting.value)?.label ??
        setting.current?.label ??
        setting.value
      );
    case "lineup":
      if (followsSessionUnchanged(setting)) return DEFAULT_CHOICE;
      return setting.uses.target?.label ?? (setting.unit === "model" ? "None" : "Off");
  }
}

const DEFAULT_CHOICE = "Default";

/** A job left on the session's own provider or model, and served by it, shows as the default. */
function followsSessionUnchanged(setting: LineupSetting): boolean {
  return (
    setting.native !== "active" &&
    setting.value[0]?.entry === "session" &&
    setting.uses.index === 0 &&
    setting.uses.target !== undefined
  );
}

/** The lists a job row steps through: each first choice it can take, else off where the job can be. */
export function jobPresets(setting: LineupSetting): { entries: string[]; label: string }[] {
  const presets = [...setting.follow, ...setting.fixed].map((choice) => ({
    entries: [choice.entry],
    label: choice.label,
  }));
  return setting.unit === "provider" && setting.min === 0 && setting.id !== "job.webSearch"
    ? [...presets, { entries: [], label: "Off" }]
    : presets;
}

function settingDescription(setting: Setting): string | undefined {
  if (setting.kind === "lineup") {
    if (setting.native === "off") return "Enable the native generator";
    const first = setting.value[0];
    if (setting.group === "Overrides" && first && !first.follows && setting.uses.index === 0) {
      return first.status === "ready" ? "fallback" : first.detail;
    }
    const chosen = first
      ? first.follows
        ? first.label.toLowerCase()
        : first.label
      : "nothing chosen";
    return setting.uses.index === 0 ? chosen : `${chosen}; ${setting.uses.reason}`;
  }
  return setting.help;
}

/** What a choice row can show: each offer, and a saved value that is no longer offered. */
function choiceLabels(setting: Setting): string[] | undefined {
  if (setting.kind === "lineup") return jobPresets(setting).map((preset) => preset.label);
  if (setting.kind !== "choice" || setting.id === "outputStyle") return undefined;
  const labels = setting.options.map((option) => option.label);
  return setting.current ? [...labels, setting.current.label] : labels;
}

export function settingRow(setting: Setting): SettingsRow {
  const placement = SETTING_ROWS[setting.id];
  const id = placement?.id ?? setting.id;
  if (
    (setting.kind === "lineup" && setting.native === "active") ||
    (setting.kind === "choice" &&
      setting.options.length === 0 &&
      setting.current &&
      // Its options are read when its own view opens, so none here does not mean none to pick.
      !(placement !== undefined && PANEL_OPENING_KINDS.has(placement.kind)))
  ) {
    return row(setting.label, settingValueText(setting), "readonly", {
      id,
      settingId: setting.id,
      muted: true,
      description: setting.kind === "lineup" ? "native" : setting.help,
    });
  }
  const kind = setting.kind === "lineup" ? "job" : (placement?.kind ?? "bool");
  return row(setting.label, settingValueText(setting), kind, {
    id,
    settingId: setting.id,
    description: settingDescription(setting),
    choices: choiceLabels(setting),
  });
}

/** Rows only the terminal has that belong to an agent page, placed after the setting they follow. */
function terminalRowsAfter(settingId: string, state: Readonly<BrokerState>): SettingsRow[] {
  if (settingId !== "defaultMode") return [];
  return [
    row("Default permission mode", permissionLabel(state), "permission", {
      choices: PERMISSION_MODES.map(permissionModeName),
    }),
  ];
}

/** Rows that change only this terminal. */
export function terminalRows(cfg: UserConfig): SettingsRow[] {
  const editorMode = cfg.editorMode ?? DEFAULT_EDITOR_MODE;
  const channel = cfg.preferredNotifChannel ?? "auto";
  return [
    row("Show tips", boolText(cfg.showTips ?? true), "bool", { id: "showTips" }),
    row("Verbose output", boolText(cfg.verbose ?? false), "bool", { id: "verbose" }),
    row("Editor mode", editorMode, "bool", {
      id: "editorMode",
      description: editorModeDescription(editorMode),
      choices: EDITOR_MODE_VALUES,
    }),
    row("Local notifications", NOTIFICATION_CHANNEL_LABEL[channel], "bool", {
      id: "notificationChannel",
      choices: NOTIFICATION_CHANNELS.map((option) => NOTIFICATION_CHANNEL_LABEL[option]),
    }),
  ];
}

/** Each group as its heading reads. */
const GROUP_HEADING: Partial<Record<SettingGroup, string>> = {
  Agents: "Subagents",
};

function heading(group: SettingGroup): SettingsRow {
  return row(GROUP_HEADING[group] ?? group, undefined, "readonly", { muted: true });
}

export function configSettingsContext(
  { state, cfg, credentials, audioDevices = null }: PageSources,
  outputStyles: readonly OutputStyleOption[] = [],
): SettingsContext {
  return {
    config: cfg,
    credentials,
    sessionId: getActiveSessionId() ?? undefined,
    directory: process.cwd(),
    outputStyles,
    audioDevices: audioDevices === "listing" ? null : audioDevices,
    route: {
      provider: state.provider,
      model: state.model,
      fastMode: state.fastMode,
      multiProvider: state.multiProvider,
    },
  };
}

/** Agent settings this panel leaves to its own rows. */
const OWN_ROW_SETTINGS = new Set(["defaultMode"]);

function listedHere(setting: Setting): boolean {
  return !OWN_ROW_SETTINGS.has(setting.id);
}

/** One page's rows in group order, each group under a heading; the terminal's own rows sit beside theirs. */
export function pageRows(page: SettingPage, sources: PageSources): SettingsRow[] {
  const { state } = sources;
  const settings = settingsFor(configSettingsContext(sources));
  const rows: SettingsRow[] = [];
  for (const [group, groupPage] of Object.entries(SETTING_GROUP_PAGES) as [
    SettingGroup,
    SettingPage,
  ][]) {
    if (groupPage !== page) continue;
    const inGroup = settings.filter((setting) => setting.group === group);
    const own: SettingsRow[] = [];
    for (const setting of inGroup) {
      if (sources.audioDevices === "listing" && DEVICE_SETTINGS.has(setting.id))
        own.push(listingRow(setting));
      else if (listedHere(setting)) own.push(settingRow(setting));
      own.push(...terminalRowsAfter(setting.id, state));
    }
    if (own.length > 0) rows.push(heading(group), ...own);
  }
  if (page === "routing" && process.platform === "darwin") rows.push(...windowRows(sources.cfg));
  return rows;
}

export function filterRows(rows: SettingsRow[], query: string): SettingsRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => {
    if (row.label.length === 0) return false;
    return `${row.label} ${row.value ?? ""} ${row.id ?? ""}`.toLowerCase().includes(q);
  });
}

export function keyedRows(
  rows: SettingsRow[],
): { row: SettingsRow; position: number; key: string }[] {
  const seen = new Map<string, number>();
  const keyed: { row: SettingsRow; position: number; key: string }[] = [];
  for (const row of rows) {
    const stem = `${row.id ?? row.label}:${row.value ?? ""}:${row.kind}`;
    const count = seen.get(stem) ?? 0;
    seen.set(stem, count + 1);
    keyed.push({ row, position: keyed.length, key: `${stem}:${count}` });
  }
  return keyed;
}

export function row(
  label: string,
  value: string | undefined,
  kind: RowKind,
  extra: Partial<SettingsRow> = {},
): SettingsRow {
  return { label, value, kind, ...extra };
}

export function blank(): SettingsRow {
  return { label: "", kind: "readonly" };
}

export function cycle<T extends string>(items: readonly T[], current: T, direction: number): T {
  if (items.length === 0) return current;
  const idx = Math.max(0, items.indexOf(current));
  return items[wrapIndex(idx + direction, items.length)] ?? current;
}

export function boolText(value: boolean): string {
  return value ? "true" : "false";
}

/**
 * What each editing model gives the prompt. The mode is resolved once when the
 * prompt is built, so the row says plainly when a change starts applying rather
 * than leaving the reader to wonder why nothing moved.
 */
export function editorModeDescription(mode: EditorMode): string {
  const editing =
    mode === "vim"
      ? "Modal editing in the prompt: normal, insert and visual, with counts, operators and text objects."
      : "The prompt keeps its readline editing throughout.";
  return `${editing} Takes effect from the next session.`;
}

/** How the terminal raises an alert when a turn needs the reader, as the row names it. */
export const NOTIFICATION_CHANNEL_LABEL: Record<NotificationChannel, string> = {
  auto: "Auto",
  iterm2: "iTerm2 (OSC 9)",
  terminal_bell: "Terminal Bell (\\a)",
  iterm2_with_bell: "iTerm2 w/ Bell",
  kitty: "Kitty (OSC 99)",
  ghostty: "Ghostty (OSC 777)",
  notifications_disabled: "Disabled",
};

export function permissionLabel(state: Readonly<BrokerState>): string {
  return permissionModeName(state.permissionMode);
}

export function effortColor(value: string): ColorValue {
  if (value === "medium") return Color.success;
  if (value === "high") return Color.primary;
  if (value === "xhigh") return Color.panelAccent;
  if (value === "max") return Color.error;
  if (value === "low") return Color.text;
  return Color.muted;
}

export const PROVIDER_AUTH_RANK: Record<ProviderId, number> = {
  anthropic: 0,
  antigravity: 0,
  codex: 0,
  xai: 0,
  deepseek: 1,
  kimi: 1,
  minimax: 1,
  zai: 1,
  "opencode-go": 1,
  openai: 2,
  "google-cloud": 2,
  "aws-bedrock": 2,
};

export function sortProvidersByAuthKind(ids: readonly ProviderId[]): ProviderId[] {
  return [...ids].sort((a, b) => {
    const ra = PROVIDER_AUTH_RANK[a] ?? 99;
    const rb = PROVIDER_AUTH_RANK[b] ?? 99;
    if (ra !== rb) return ra - rb;
    const aLabel = providerDisplayName(a);
    const bLabel = providerDisplayName(b);
    return aLabel.localeCompare(bLabel);
  });
}

export function providerCredentialDisplay(
  provider: ProviderId,
  credentials: CredentialsBundle | null,
): ProviderCredentialDisplay {
  if (credentials === null) return { value: "checking", muted: true };
  if (provider === "anthropic") {
    const signIn = resolveAnthropicSignIn(credentials);
    if (signIn?.lane === "bedrock")
      return { value: bedrockSignInSummary(signIn.credential), valueColor: Color.success };
    if (signIn?.lane === "api_key")
      return { value: "API key configured", valueColor: Color.success };
    const email = signIn?.lane === "oauth" ? signIn.credential.accountEmail : undefined;
    return email
      ? { value: maskEmail(email), valueColor: Color.success }
      : { value: "not logged in", muted: true };
  }
  if (provider === "codex") {
    const tokens = credentials.codex;
    if (!tokens) return { value: "not logged in", muted: true };
    if (isCodexApiKeyCredential(tokens))
      return { value: `API key ${maskSecret(tokens.apiKey)}`, valueColor: Color.success };
    const email = codexEmail(tokens);
    if (email) return { value: maskEmail(email), valueColor: Color.success };
    if (tokens.accountId) {
      return {
        value: `account ${maskSecret(tokens.accountId)}`,
        valueColor: Color.success,
      };
    }
    return { value: "email unavailable", valueColor: Color.success };
  }
  if (provider === "xai") {
    const tokens = credentials.xai;
    if (!tokens) return { value: "not logged in", muted: true };
    const email = tokens.idToken
      ? (decodeJwtPayload(tokens.idToken)?.email as string | undefined)
      : undefined;
    if (email) return { value: maskEmail(email), valueColor: Color.success };
    if (tokens.accountId) {
      return { value: `account ${maskSecret(tokens.accountId)}`, valueColor: Color.success };
    }
    return { value: "signed in", valueColor: Color.success };
  }
  if (provider === "antigravity") {
    const email = credentials.antigravity?.email;
    return email
      ? { value: maskEmail(email), valueColor: Color.success }
      : { value: "not logged in", muted: true };
  }
  if (provider === "google-cloud") {
    const stored = credentials["google-cloud"];
    if (!isUsableGoogleCloudCredential(stored)) return { value: "not configured", muted: true };
    const value = isGoogleCloudApiKeyCredential(stored)
      ? `Gemini API key ${maskSecret(stored.apiKey)}`
      : `project ${stored.project}`;
    return { value, valueColor: Color.success };
  }
  if (provider === "kimi") {
    const apiKey = credentials.kimi?.apiKey;
    return apiKey
      ? { value: `API key ${maskSecret(apiKey)}`, valueColor: Color.success }
      : { value: "not configured", muted: true };
  }
  if (provider === "deepseek") {
    const apiKey = credentials.deepseek?.apiKey;
    return apiKey
      ? { value: `API key ${maskSecret(apiKey)}`, valueColor: Color.success }
      : { value: "not configured", muted: true };
  }
  if (provider === "minimax") {
    const apiKey = credentials.minimax?.apiKey;
    return apiKey
      ? { value: `API key ${maskSecret(apiKey)}`, valueColor: Color.success }
      : { value: "not configured", muted: true };
  }
  if (provider === "zai") {
    const apiKey = credentials.zai?.apiKey;
    return apiKey
      ? { value: `API key ${maskSecret(apiKey)}`, valueColor: Color.success }
      : { value: "not configured", muted: true };
  }
  if (provider === "opencode-go") {
    const stored = credentials["opencode-go"];
    if (isOpenCodeGoApiKeyCredential(stored)) {
      return { value: `API key ${maskSecret(stored.apiKey)}`, valueColor: Color.success };
    }
    if (isOpenCodeGoOAuthCredential(stored)) {
      const email = stored.accountEmail ? maskEmail(stored.accountEmail) : undefined;
      const org = stored.orgName?.trim() || undefined;
      const value = email && org ? `${email} · ${org}` : (email ?? org ?? "signed in");
      return { value, valueColor: Color.success };
    }
    return { value: "not configured", muted: true };
  }
  if (provider === "openai") {
    const custom = credentials.openai as (OpenAiCustomCreds & { model?: string }) | undefined;
    if (!custom?.baseUrl) return { value: "not configured", muted: true };
    const keyLabel = custom.apiKey ? `API key ${maskSecret(custom.apiKey)}` : "no API key";
    const modelSuffix = custom.model ? ` · ${custom.model}` : "";
    const contextSuffix = custom.contextWindow
      ? ` · ${formatContextWindow(custom.contextWindow)}`
      : "";
    const outputSuffix = custom.outputTokenLimit
      ? ` · ${formatTokens(custom.outputTokenLimit)}`
      : "";
    return {
      value: `${keyLabel} · ${custom.baseUrl}${modelSuffix}${contextSuffix}${outputSuffix}`,
      valueColor: Color.success,
    };
  }
  return { value: "not configured", muted: true };
}

export const formatContextWindow = (value: number): string => {
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}M context`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K context`;
  return `${value} context`;
};

export function formatTokens(value: number): string {
  if (value >= 1_000) return `${Math.round(value / 1_000)}K max output`;
  return `${value} max output`;
}

export function codexEmail(tokens: CodexTokens): string | null {
  if (!tokens.idToken) return null;
  const payload = decodeJwtPayload(tokens.idToken);
  const email = payload?.email;
  return typeof email === "string" ? email : null;
}

export function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  const segment = parts[1];
  if (!segment) return null;
  const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    return JSON.parse(
      Buffer.from(padded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}
