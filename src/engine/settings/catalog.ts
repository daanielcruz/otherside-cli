import { ENABLE_WORKFLOWS_DEFAULT } from "@/engine/background/workflows/runtime/gate.ts";
import type {
  SpokenVoice,
  VoiceConversationCapability,
} from "@/engine/contract/voice-conversation.ts";
import {
  defaultEffortForModel,
  effortLevelDescription,
  effortLevelsForModel,
  findModel,
} from "@/engine/model/catalog.ts";
import { startingRoute } from "@/engine/model/jobs/jobs.ts";
import { resolveJob } from "@/engine/model/jobs/resolve.ts";
import {
  VOICE_NAMES as ANTIGRAVITY_VOICE_NAMES,
  type VoiceName as AntigravityVoiceName,
  DEFAULT_VOICE as DEFAULT_ANTIGRAVITY_VOICE,
  resolveVoiceName as resolveAntigravityVoice,
} from "@/engine/providers/antigravity/conversation/wire.ts";
import { callLanguage, callVoice, voicesSpeaking } from "@/engine/voice/call-voice.ts";
import { voiceConversationCapability } from "@/engine/voice/conversation-route.ts";
import {
  normalizeDefaultMode,
  normalizeWorkflowSizeClass,
  type UserConfig,
  WORKFLOW_SIZE_CLASSES,
} from "@/kernel/config/config.ts";
import { readPolicyRaw } from "@/kernel/config/resolver.ts";
import {
  type AudioDirection,
  devicesForDirection,
  effectiveAudioDevice,
} from "@/kernel/std/types/audio-device.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import {
  PERMISSION_MODE_DISPLAY,
  PERMISSION_MODES,
  type PermissionMode,
} from "@/kernel/std/types/permission-mode.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  DEFAULT_DUPLEX_MODE,
  DUPLEX_MODES,
  type DuplexMode,
} from "@/kernel/std/types/voice-duplex.ts";
import { spokenLanguageTag } from "@/kernel/std/types/voice-language.ts";
import {
  DEFAULT_VOICE_SPEED,
  presetVoiceSpeed,
  VOICE_SPEEDS,
} from "@/kernel/std/types/voice-speed.ts";
import {
  type CredentialsBundle,
  credentialSlugFor,
  hasCredential,
} from "@/kernel/storage/credentials.ts";
import { jobAnchor, jobEntries } from "./jobs.ts";
import {
  type ChoiceSetting,
  SETTING_GROUP_PAGES,
  type Setting,
  type SettingChange,
  type SettingGroup,
  type SettingOption,
  type SettingPatch,
  type SettingScope,
  type SettingsContext,
  type SettingValue,
  type TextSetting,
  type ToggleSetting,
} from "./types.ts";

/** A setting as it stands now, and how a value chosen for it is written. */
export interface SettingEntry {
  setting: Setting;
  write: (value: SettingValue) => Omit<SettingChange, "id">;
}

const USER_SCOPE: SettingScope = { kind: "user" };
/** The value of a choice the user has not made; its meaning is the setting's default. */
export const UNSET_VALUE = "default";

const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function workflowSizeGuidelineDescription(value: unknown): string {
  switch (normalizeWorkflowSizeClass(value)) {
    case "small":
      return "Advisory target: keep workflows under 5 agents.";
    case "medium":
      return "Advisory target: keep workflows under 15 agents.";
    case "large":
      return "Advisory target: keep workflows under 50 agents.";
    case "unrestricted":
      return "No advisory workflow-size target.";
    default:
      return "Default advisory target: keep workflows under 15 agents.";
  }
}

function choice(
  base: Omit<ChoiceSetting, "kind" | "page" | "current">,
  current?: SettingOption,
): ChoiceSetting {
  const offered = base.options.some((option) => option.value === base.value);
  return {
    kind: "choice",
    ...base,
    page: SETTING_GROUP_PAGES[base.group],
    ...(current && !offered ? { current } : {}),
  };
}

/** Stored credentials only: a provider configured from the environment is not offered here. */
function signedIn(credentials: CredentialsBundle | null, provider: ProviderId): boolean {
  return hasCredential(credentials, credentialSlugFor(provider));
}

function toggle(base: Omit<ToggleSetting, "kind" | "page">): ToggleSetting {
  return { kind: "toggle", ...base, page: SETTING_GROUP_PAGES[base.group] };
}

function text(base: Omit<TextSetting, "kind" | "page">): TextSetting {
  return { kind: "text", ...base, page: SETTING_GROUP_PAGES[base.group] };
}

function userWrite(patch: (value: SettingValue) => SettingPatch): SettingEntry["write"] {
  return (value) => ({ patch: patch(value), scope: USER_SCOPE });
}

function configToggle(
  key: "autoCompact" | "showThinkingSummaries" | "parallelTasks" | "enableWorkflows",
  label: string,
  group: SettingGroup,
  fallback: boolean,
  ctx: SettingsContext,
  help?: string,
): SettingEntry {
  return {
    setting: toggle({
      id: key,
      label,
      group,
      ...(help ? { help } : {}),
      value: ctx.config[key] ?? fallback,
    }),
    write: userWrite((value) => ({ [key]: value })),
  };
}

/** The effort new sessions start with, among the levels of the model they start on. */
function effortEntry(config: UserConfig): SettingEntry[] {
  const route = startingRoute(config);
  const levels = effortLevelsForModel(route);
  if (levels.length === 0) return [];
  const automatic = defaultEffortForModel(route);
  const saved = config.effortLevel;
  const model = findModel(route)?.displayName ?? route.model;
  return [
    {
      setting: choice(
        {
          id: "effortLevel",
          label: "Effort",
          group: "Conversation",
          help: "How hard new sessions think. A session can change its own.",
          value: saved ?? UNSET_VALUE,
          options: [
            {
              value: UNSET_VALUE,
              label: automatic ? `Default (${EFFORT_LABEL[automatic].toLowerCase()})` : "Default",
            },
            ...levels.map((level) => ({
              value: level,
              label: EFFORT_LABEL[level],
              description: effortLevelDescription(level),
            })),
          ],
        },
        saved ? { value: saved, label: `${saved} · not offered by ${model}` } : undefined,
      ),
      write: userWrite((value) => ({
        effortLevel: value === UNSET_VALUE ? undefined : (value as EffortLevel),
      })),
    },
  ];
}

function agentEntries(ctx: SettingsContext): SettingEntry[] {
  const { config } = ctx;
  const multiProvider = ctx.route?.multiProvider ?? config.multiProvider === true;
  return [
    {
      setting: toggle({
        id: "multiProvider",
        label: "Multi-provider",
        group: "Agents",
        help: multiProvider
          ? "Agents can select any available provider and model."
          : "Agents use models from the current provider only.",
        value: multiProvider,
      }),
      write: (value) => ({
        patch: { multiProvider: value as boolean },
        scope: USER_SCOPE,
        effect: { kind: "multiProvider", enabled: value as boolean },
      }),
    },
  ];
}

const DUPLEX_LABELS: Record<DuplexMode, SettingOption> = {
  full: {
    value: "full",
    label: "Speak over the model",
    description: "The microphone stays open while the model speaks; echo is cancelled.",
  },
  half: {
    value: "half",
    label: "Take turns",
    description: "The microphone is muted while the model speaks; a key interrupts it.",
  },
  headphones: {
    value: "headphones",
    label: "Headphones",
    description: "The microphone stays open with no echo cancelling.",
  },
};

function voiceDeviceEntry(ctx: SettingsContext, direction: AudioDirection): SettingEntry {
  const key = direction === "input" ? "voiceInputDevice" : "voiceOutputDevice";
  const connected = devicesForDirection(ctx.audioDevices, direction);
  const effective = effectiveAudioDevice(ctx.config[key], connected);
  const options: SettingOption[] = [
    { value: UNSET_VALUE, label: "System default" },
    ...(connected ?? []).map((device) => ({ value: device.id, label: device.name })),
  ];
  return {
    setting: choice(
      {
        id: key,
        label: direction === "input" ? "Microphone" : "Conversation speaker",
        group: "Voice",
        value: effective ?? UNSET_VALUE,
        options,
      },
      effective ? { value: effective, label: "Saved device" } : undefined,
    ),
    write: userWrite((next) => ({ [key]: next === UNSET_VALUE ? undefined : (next as string) })),
  };
}

function conversationDuplexEntry(ctx: SettingsContext): SettingEntry {
  return {
    setting: choice({
      id: "voiceDuplex",
      label: "Conversation turn-taking",
      help: "Without an echo canceller, speaking over the model falls back to taking turns.",
      group: "Voice",
      value: ctx.config.voiceDuplex ?? DEFAULT_DUPLEX_MODE,
      options: DUPLEX_MODES.map((mode) => DUPLEX_LABELS[mode]),
    }),
    write: userWrite((next) => ({
      voiceDuplex: next === DEFAULT_DUPLEX_MODE ? undefined : (next as DuplexMode),
    })),
  };
}

function antigravityVoiceEntry(ctx: SettingsContext): SettingEntry {
  const value = resolveAntigravityVoice(ctx.config.antigravityVoice);
  return {
    setting: choice({
      id: "antigravityVoice",
      label: "Antigravity voice",
      help: "Voice used when starting an Antigravity call.",
      group: "Voice",
      value,
      options: ANTIGRAVITY_VOICE_NAMES.map((name) => ({ value: name, label: name })),
    }),
    write: userWrite((next) => ({
      antigravityVoice:
        next === DEFAULT_ANTIGRAVITY_VOICE ? undefined : (next as AntigravityVoiceName),
    })),
  };
}

function voiceSpeedEntry(
  ctx: SettingsContext,
  capability?: VoiceConversationCapability,
): SettingEntry {
  const fixed = capability?.speedMode === "fixed";
  const stored = fixed ? DEFAULT_VOICE_SPEED : (ctx.config.voiceSpeed ?? DEFAULT_VOICE_SPEED);
  return {
    setting: choice(
      {
        id: "voiceSpeed",
        label: "Speaking speed",
        help: fixed
          ? "Fixed at 1x for this voice provider."
          : "Speaking speed used when starting a call.",
        group: "Voice",
        value: String(presetVoiceSpeed(stored)),
        options: fixed
          ? []
          : VOICE_SPEEDS.map((speed) => ({
              value: String(speed),
              label: `${speed}x`,
            })),
      },
      fixed ? { value: String(stored), label: `${stored}x` } : undefined,
    ),
    write: userWrite((next) => {
      const speed = Number(next);
      return {
        voiceSpeed: speed === DEFAULT_VOICE_SPEED ? undefined : speed,
      };
    }),
  };
}

const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], { type: "language" });

function languageName(tag: string): string {
  return LANGUAGE_NAMES.of(tag) ?? tag;
}

/** The language's name as the provider shows it, else as written in English for its tag. */
function spokenLanguageName(voices: readonly SpokenVoice[], tag: string): string {
  return voices.find((voice) => voice.language === tag)?.languageLabel ?? languageName(tag);
}

function spokenLanguageOption(voices: readonly SpokenVoice[], tag: string): SettingOption {
  return { value: tag, label: spokenLanguageName(voices, tag), description: tag };
}

function followedLanguageOption(config: UserConfig, voices: readonly SpokenVoice[]): SettingOption {
  const followed = spokenLanguageTag(config.language);
  return {
    value: UNSET_VALUE,
    label: "Default",
    description: followed
      ? `${spokenLanguageName(voices, followed)} (${followed}), from the Language setting.`
      : "The Language setting is not a language tag, so the provider chooses.",
  };
}

function voiceLanguageEntry(ctx: SettingsContext, voices: readonly SpokenVoice[]): SettingEntry {
  const chosen = spokenLanguageTag(ctx.config.voiceLanguage);
  const languages = [...new Set(voices.map((voice) => voice.language))];
  return {
    setting: choice(
      {
        id: "voiceLanguage",
        label: "Spoken language",
        help: "The language a call is spoken in.",
        group: "Voice",
        value: chosen ?? UNSET_VALUE,
        options: [
          followedLanguageOption(ctx.config, voices),
          ...languages.map((tag) => spokenLanguageOption(voices, tag)),
        ],
      },
      chosen ? spokenLanguageOption(voices, chosen) : undefined,
    ),
    write: userWrite((next) => ({
      voiceLanguage: next === UNSET_VALUE ? undefined : (next as string),
    })),
  };
}

function voiceStyleEntry(ctx: SettingsContext, voices: readonly SpokenVoice[]): SettingEntry[] {
  const language = callLanguage(ctx.config);
  const offered = voicesSpeaking(voices, language);
  if (language === undefined || offered.length === 0) return [];
  return [
    {
      setting: choice({
        id: "voiceStyle",
        label: "Voice style",
        help: `The voice a call in ${spokenLanguageName(voices, language)} is spoken with.`,
        group: "Voice",
        value: callVoice(voices, ctx.config)?.style ?? UNSET_VALUE,
        options: [
          { value: UNSET_VALUE, label: "Default" },
          ...offered.map((voice) => ({
            value: voice.style,
            label: voice.label,
            ...(voice.description ? { description: voice.description } : {}),
          })),
        ],
      }),
      write: userWrite((next) => ({
        voiceStyle: next === UNSET_VALUE ? undefined : (next as string),
      })),
    },
  ];
}

/** The provider a call started now would use, if any can hold one. */
function callProvider(ctx: SettingsContext): ProviderId | undefined {
  const provider = resolveJob("voiceConversation", {
    session: jobAnchor(ctx),
    sessionId: ctx.sessionId,
    config: ctx.config,
    credentials: ctx.credentials,
  }).target?.provider;
  return isProviderId(provider) ? provider : undefined;
}

/** The voice settings of the provider a call started now would use; another provider's never show. */
function callVoiceEntries(ctx: SettingsContext): SettingEntry[] {
  const provider = callProvider(ctx);
  const capability = provider ? voiceConversationCapability(provider) : undefined;
  const speed = voiceSpeedEntry(ctx, capability);
  if (provider === "antigravity") return [speed, antigravityVoiceEntry(ctx)];
  const voices = capability?.spokenVoices;
  if (voices) return [speed, voiceLanguageEntry(ctx, voices), ...voiceStyleEntry(ctx, voices)];
  return [speed];
}

function permissionModeOption(mode: PermissionMode): SettingOption {
  const { name, description } = PERMISSION_MODE_DISPLAY[mode];
  return { value: mode, label: name, description };
}

/** A mode the organization's policy sets is the only one offered. */
function permissionModeEntry(ctx: SettingsContext): SettingEntry {
  const pinned = normalizeDefaultMode(readPolicyRaw().defaultMode);
  const modes = pinned ? [pinned] : PERMISSION_MODES;
  return {
    setting: choice({
      id: "defaultMode",
      label: "Permission mode",
      group: "Permissions",
      help: pinned
        ? "New sessions start in this mode, which your organization's policy sets."
        : "New sessions start in this mode.",
      value: pinned ?? normalizeDefaultMode(ctx.config.defaultMode) ?? "accept-edits",
      options: modes.map(permissionModeOption),
    }),
    write: userWrite((value) => ({ defaultMode: value as PermissionMode })),
  };
}

function workflowEntries(ctx: SettingsContext): SettingEntry[] {
  const { config } = ctx;
  const size = normalizeWorkflowSizeClass(config.workflowSizeGuideline);
  return [
    configToggle(
      "parallelTasks",
      "Encourage parallel tasks",
      "Workflows",
      false,
      ctx,
      config.parallelTasks === true
        ? "The agent is told to split independent work into parallel tasks when it helps."
        : "The agent decides on its own when to run tasks in parallel.",
    ),
    configToggle(
      "enableWorkflows",
      "Workflows",
      "Workflows",
      ENABLE_WORKFLOWS_DEFAULT,
      ctx,
      "Lets the agent plan and run multi-step workflows.",
    ),
    {
      setting: choice({
        id: "workflowSizeGuideline",
        label: "Dynamic workflow size",
        group: "Workflows",
        help: workflowSizeGuidelineDescription(size),
        value: size ?? UNSET_VALUE,
        options: [
          {
            value: UNSET_VALUE,
            label: "Default (medium)",
            description: workflowSizeGuidelineDescription(undefined),
          },
          ...WORKFLOW_SIZE_CLASSES.map((value) => ({
            value,
            label: sentenceCase(value),
            description: workflowSizeGuidelineDescription(value),
          })),
        ],
      }),
      write: userWrite((value) => ({
        workflowSizeGuideline: normalizeWorkflowSizeClass(value),
      })),
    },
  ];
}

function responseEntries(ctx: SettingsContext): SettingEntry[] {
  const { config, outputStyles, directory } = ctx;
  const style = config.outputStyle ?? "default";
  const scope: SettingScope = directory === undefined ? USER_SCOPE : { kind: "local", directory };
  return [
    {
      setting: choice(
        {
          id: "outputStyle",
          label: "Output style",
          group: "Responses",
          help: "How replies are written.",
          value: style,
          options: outputStyles.map(({ value, label, description }) => ({
            value,
            label,
            description,
          })),
        },
        { value: style, label: style },
      ),
      write: (value) => ({ patch: { outputStyle: value as string }, scope }),
    },
    {
      setting: text({
        id: "language",
        label: "Language",
        group: "Responses",
        help: "The language replies and dictation use.",
        value: config.language?.trim() ?? "",
        placeholder: "Default (English)",
      }),
      write: userWrite((value) => ({ language: (value as string).trim() || undefined })),
    },
  ];
}

/** Every setting a reader can change now, in the order the terminal panel lists them. */
export function settingEntries(ctx: SettingsContext): SettingEntry[] {
  return [
    ...jobEntries(ctx, "Overrides"),
    ...agentEntries(ctx),
    ...jobEntries(ctx, "Voice"),
    voiceDeviceEntry(ctx, "input"),
    voiceDeviceEntry(ctx, "output"),
    conversationDuplexEntry(ctx),
    ...callVoiceEntries(ctx),
    permissionModeEntry(ctx),
    ...effortEntry(ctx.config),
    configToggle(
      "autoCompact",
      "Auto-compact",
      "Conversation",
      true,
      ctx,
      "Summarises the conversation when it nears the model's context limit.",
    ),
    configToggle(
      "showThinkingSummaries",
      "Thinking summaries",
      "Conversation",
      true,
      ctx,
      "Shows a summary of the model's thinking while it works.",
    ),
    ...workflowEntries(ctx),
    ...responseEntries(ctx),
  ];
}

export function settingsFor(ctx: SettingsContext): Setting[] {
  return settingEntries(ctx).map((entry) => entry.setting);
}

function sentenceCase(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}
