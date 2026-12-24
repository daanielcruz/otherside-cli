import { playbackReports } from "@/devtools/voice-playback.ts";
import { playbackTapOpener } from "@/devtools/voice-playback-tap.ts";
import { signInOverrideRef } from "@/engine/accounts/session-sign-in.ts";
import type {
  ConversationOpening,
  SpokenVoice,
  VoiceConversationCapability,
} from "@/engine/contract/voice-conversation.ts";
import {
  type AttachmentRecord,
  appendRecord,
  type Session,
  type VoiceChatEndCause,
} from "@/engine/session/index.ts";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { DEFAULT_VOICE_SPEED, presetVoiceSpeed } from "@/kernel/std/types/voice-speed.ts";
import { tellModelCallTalk } from "./call-talk.ts";
import { callOpeningLanguage, callVoice } from "./call-voice.ts";
import type { ConversationDevices, ConversationLevels } from "./conversation/audio.ts";
import type { AudioComponent } from "./conversation/component.ts";
import type {
  ConversationEvent,
  ConversationProvider,
  ConversationUsage,
  WorkDelegate,
} from "./conversation/contract.ts";
import {
  type Conversation,
  type ConversationOptions,
  startConversation,
} from "./conversation/conversation.ts";
import { sessionHistory } from "./conversation-history.ts";
import { voiceConversationCapability } from "./conversation-route.ts";
import { SessionFollower } from "./session-news.ts";
import {
  endedVoiceChat,
  type KeptTalk,
  VoiceChatLog,
  voiceChatRecord,
  voiceChatStartedRecord,
} from "./voice-chat.ts";
import {
  closeUnfinishedVoiceChats,
  holderClosesVoiceChat,
  voiceChatLineRecord,
} from "./voice-chat-lines.ts";

export const LEVEL_REFRESH_MS = 100;
/** How often the session's records are read for the call while it is live. */
export const SESSION_READ_MS = 100;
export const CONVERSATION_BUSY = "A spoken conversation is already running in this agent.";
export const NEXT_CALL_SETTINGS_NOTICE = "That change applies to the next spoken conversation.";

/**
 * The settings a conversation reads when it starts. The microphone, the speaker and a speed the
 * call applies itself are taken on while it runs; the others wait for the next call.
 */
export type ConversationDeviceSettings = Pick<
  UserConfig,
  | "voiceDuplex"
  | "voiceInputDevice"
  | "voiceOutputDevice"
  | "voiceSpeed"
  | "language"
  | "voiceLanguage"
  | "voiceStyle"
  | "antigravityVoice"
>;

export interface HeldConversationStart {
  /** The conversation's id in the session's history; a new one when omitted. */
  id?: string;
  /** The session the conversation joins; when it went live and what was said are kept there. */
  session: Session;
  component: AudioComponent;
  provider: ConversationProvider;
  /** The provider holding the call, as the session's history names it. */
  providerName: string;
  /** The provider holding the call; its capability says where speaking speed is applied. */
  providerId: ProviderId;
  delegate: WorkDelegate;
  /**
   * Whether the session's model is working on a turn now. Given, the call is told of every
   * message the user types and of every turn's start and end while it is live.
   */
  sessionRunning?: () => boolean;
  settings: ConversationDeviceSettings;
  onEvent(event: ConversationEvent): void;
  /**
   * Each history record the conversation adds to the session, as it is added: when it went
   * live and what was said at its end. The record of a single line, kept only so the talk
   * outlives the process, is not passed.
   */
  onRecord?: (record: AttachmentRecord) => void;
  /**
   * Asked for: the level of whoever is heard, in twentieths, and each voice's level apart, in
   * hundredths, read every `levelRefreshMs` (`LEVEL_REFRESH_MS` when omitted).
   */
  onLevel?: (level: number, levels: ConversationLevels) => void;
  levelRefreshMs?: number;
  now?: () => number;
}

/** What a running call made of a change of settings. */
export interface CallSettingsChange {
  /** The microphone, the speaker or the local speed changed, and the call took it on. */
  appliedLive: boolean;
  /** A setting only a new call takes on differs from what this call started with. */
  waitsForNextCall: boolean;
}

export interface HeldConversation {
  readonly id: string;
  readonly sessionId: string;
  readonly conversation: Conversation;
  /** What the call runs with: the settings it started with and every change taken on since. */
  readonly settings: ConversationDeviceSettings;
  /** Takes on what can change while the call runs; nothing is sent to the provider. */
  applySettings(now: ConversationDeviceSettings): CallSettingsChange;
  /** Ends it for a reason the conversation itself cannot see: devices released before this returns. */
  end(cause: VoiceChatEndCause, reason: string): Promise<void>;
}

let held: HeldConversation | null = null;

/** The conversation this process holds, whichever client started it. */
export function heldConversation(): HeldConversation | null {
  return held;
}

/**
 * Starts the process's one spoken conversation: devices from the settings, the level read on
 * a clock only for a caller that asks, and the session's history kept as text: a line when
 * the call goes live, each finished turn as it is said, and when it ends what was said in
 * order with the work it handed over. A call the session's records left unfinished is closed
 * first. It is let go the moment it ends. Starting while one runs is a caller's mistake.
 */
export function holdConversation(start: HeldConversationStart): HeldConversation {
  if (held) throw new Error(CONVERSATION_BUSY);
  const { session, settings, onLevel } = start;
  const now = start.now ?? Date.now;
  const id = start.id ?? crypto.randomUUID();
  const unkeptTalk: KeptTalk[] = [];
  const log = new VoiceChatLog(now, (talk) => unkeptTalk.push(talk));
  void closeUnfinishedVoiceChats(session).catch(() => {});
  let clock: ReturnType<typeof setInterval> | null = null;
  let reading: ReturnType<typeof setInterval> | null = null;
  let ended = false;
  let liveSince: number | null = null;
  let endCause: VoiceChatEndCause | null = null;
  let current: HeldConversation | null = null;
  const keep = (entry: AttachmentRecord): void => {
    void appendRecord(session, entry).catch(() => {});
  };
  const record = (entry: AttachmentRecord): void => {
    keep(entry);
    start.onRecord?.(entry);
  };
  const keepTalk = (): void => {
    for (const { line, revises } of unkeptTalk.splice(0)) {
      const said = voiceChatLineRecord(id, start.providerName, line);
      keep(said);
      const voice = start.providerName;
      tellModelCallTalk(session.id, {
        id: said.uuid,
        line,
        voice,
        ...(revises ? { revises } : {}),
      });
    }
  };
  const delegate: WorkDelegate = {
    run: (request, reply, cancel) =>
      start.delegate.run(
        request,
        (answer) => {
          log.answered(request.id, answer);
          reply(answer);
        },
        cancel,
      ),
  };
  const followSession = (): ReturnType<typeof setInterval> | null => {
    const running = start.sessionRunning;
    if (!running) return null;
    const follower = new SessionFollower(session.records.length, (news) =>
      conversation.reportSession(news),
    );
    const read = (): void => follower.read(session.records, running());
    read();
    return setInterval(read, SESSION_READ_MS);
  };
  let recorded: Promise<void> = Promise.resolve();
  const keepChat = async (startedAt: number, cause: VoiceChatEndCause): Promise<void> => {
    const stoppedAt = now();
    const told = await conversation.closed;
    const chat = endedVoiceChat({
      conversationId: id,
      provider: start.providerName,
      startedAt,
      stoppedAt,
      cause,
      lines: told ? log.linesFrom(told) : log.lines,
    });
    const closing = voiceChatRecord(chat);
    const written = appendRecord(session, closing).catch(() => {});
    start.onRecord?.(closing);
    await written;
  };
  const playbackSpeed = localPlaybackSpeed(start.providerId, settings);
  let running = settings;
  const applySettings = (now: ConversationDeviceSettings): CallSettingsChange => {
    const devices = callDevices(now);
    const devicesMoved = devicesDiffer(callDevices(running), devices);
    const speed = localPlaybackSpeed(start.providerId, now);
    const speedChanged = speed !== localPlaybackSpeed(start.providerId, running);
    if (devicesMoved) void conversation.switchDevices(devices);
    if (speedChanged) conversation.setPlaybackSpeed(speed);
    running = withLiveSettings(running, now, appliesSpeedLocally(start.providerId));
    return {
      appliedLive: devicesMoved || speedChanged,
      waitsForNextCall: nextCallSettingsChanged(settings, now, start.providerId),
    };
  };
  const conversation = startConversation({
    component: start.component,
    provider: start.provider,
    delegate,
    ...playbackDevtools(start.providerName),
    ...(settings.voiceDuplex ? { duplex: settings.voiceDuplex } : {}),
    ...(playbackSpeed !== undefined ? { playbackSpeed } : {}),
    devices: callDevices(settings),
    onEvent: (event) => {
      log.hear(event);
      const startedAt = current?.conversation.startedAt() ?? null;
      if (liveSince === null && startedAt !== null && event.kind !== "ended") {
        liveSince = startedAt;
        record(voiceChatStartedRecord(id, start.providerName, startedAt));
        reading = followSession();
      }
      if (liveSince !== null) keepTalk();
      if (event.kind === "ended") {
        ended = true;
        if (clock) clearInterval(clock);
        if (reading) clearInterval(reading);
        if (current && held === current) held = null;
        if (liveSince !== null) {
          recorded = keepChat(liveSince, endCause ?? event.cause);
          holderClosesVoiceChat(id, recorded);
        }
      }
      start.onEvent(event);
    },
    ...(start.now ? { now: start.now } : {}),
  });
  current = {
    id,
    sessionId: session.id,
    conversation,
    get settings() {
      return running;
    },
    applySettings,
    end: async (cause, reason) => {
      endCause ??= cause;
      await conversation.stop(reason);
      await recorded;
    },
  };
  if (ended) return current;
  held = current;
  if (onLevel) {
    clock = setInterval(() => {
      const { microphone, output } = conversation.levels();
      onLevel(Math.round(conversation.level() * 20) / 20, {
        microphone: hundredths(microphone),
        output: hundredths(output),
      });
    }, start.levelRefreshMs ?? LEVEL_REFRESH_MS);
  }
  return current;
}

/** What the lab's playout diagnostic and audio tap add to a conversation; nothing when both are off. */
function playbackDevtools(
  provider: string,
): Pick<ConversationOptions, "reportCall" | "reportPlayback" | "openPlaybackTap"> {
  const reports = playbackReports(provider);
  const openTap = playbackTapOpener();
  return {
    ...(reports ? { reportCall: reports.reportCall, reportPlayback: reports.reportPlayback } : {}),
    ...(openTap ? { openPlaybackTap: openTap } : {}),
  };
}

function hundredths(level: number): number {
  return Math.round(level * 100) / 100;
}

/** The sentence a provider's usage limit shows while a conversation runs, if it reports one. */
export function usageNotice(usage: ConversationUsage): string | null {
  if (!usage.limit) return null;
  const reset = usage.limit.resetSeconds;
  return `Voice usage limit: ${usage.limit.status}${reset === null ? "" : `, resets in ${Math.ceil(reset / 60)} min`}`;
}

function callDevices(settings: ConversationDeviceSettings): ConversationDevices {
  return {
    ...(settings.voiceInputDevice ? { input: settings.voiceInputDevice } : {}),
    ...(settings.voiceOutputDevice ? { output: settings.voiceOutputDevice } : {}),
  };
}

function devicesDiffer(left: ConversationDevices, right: ConversationDevices): boolean {
  return left.input !== right.input || left.output !== right.output;
}

/** `running` with what a call takes on from `now` while it runs: devices, and a local speed. */
function withLiveSettings(
  running: ConversationDeviceSettings,
  now: ConversationDeviceSettings,
  speedIsLocal: boolean,
): ConversationDeviceSettings {
  const { voiceInputDevice: _input, voiceOutputDevice: _output, voiceSpeed, ...rest } = running;
  const speed = speedIsLocal ? now.voiceSpeed : voiceSpeed;
  return {
    ...rest,
    ...(now.voiceInputDevice !== undefined ? { voiceInputDevice: now.voiceInputDevice } : {}),
    ...(now.voiceOutputDevice !== undefined ? { voiceOutputDevice: now.voiceOutputDevice } : {}),
    ...(speed !== undefined ? { voiceSpeed: speed } : {}),
  };
}

/** A provider whose speed is applied here, at playback, can take a new speed mid-call. */
function appliesSpeedLocally(provider: string | undefined): boolean {
  if (provider === undefined || !isProviderId(provider)) return false;
  return voiceConversationCapability(provider)?.speedMode === "local";
}

/**
 * Whether a setting only a new call takes on has changed since the running call started:
 * turn-taking, voice, language, and a speed the provider applies from the call's opening.
 */
export function nextCallSettingsChanged(
  started: ConversationDeviceSettings,
  now: ConversationDeviceSettings,
  provider?: string,
): boolean {
  if (started.voiceDuplex !== now.voiceDuplex) return true;
  if (started.voiceSpeed !== now.voiceSpeed) {
    const mode =
      provider && isProviderId(provider)
        ? voiceConversationCapability(provider)?.speedMode
        : undefined;
    if (mode === undefined || mode === "native") return true;
  }
  if (provider === undefined || provider === "antigravity") {
    if (started.antigravityVoice !== now.antigravityVoice) {
      return true;
    }
  }
  const voices = provider === undefined ? undefined : spokenVoicesOf(provider);
  if (callOpeningLanguage(voices, started) !== callOpeningLanguage(voices, now)) return true;
  if (provider === undefined || voices !== undefined) {
    if (started.voiceStyle !== now.voiceStyle) return true;
  }
  return false;
}

function spokenVoicesOf(provider: string): readonly SpokenVoice[] | undefined {
  if (!isProviderId(provider)) return undefined;
  return voiceConversationCapability(provider)?.spokenVoices;
}

/**
 * The local playback speed to pass to the audio layer: defined only when the provider declares
 * local speed handling and the resolved speed differs from 1x. Native-speed providers receive
 * speed in `ConversationOpening` instead, never both.
 */
export function localPlaybackSpeed(
  providerId: ProviderId,
  settings: Pick<UserConfig, "voiceSpeed">,
): number | undefined {
  if (settings.voiceSpeed === undefined) return undefined;
  const capability = voiceConversationCapability(providerId);
  if (capability?.speedMode !== "local") return undefined;
  const speed = presetVoiceSpeed(settings.voiceSpeed);
  return speed === DEFAULT_VOICE_SPEED ? undefined : speed;
}

function providerVoice(provider: ProviderId, config: UserConfig): string | undefined {
  if (provider === "antigravity") return config.antigravityVoice || undefined;
  return undefined;
}

/** What the call is opened with: its voice and language, and its speed where the wire carries it. */
function voicePreferencesFor(
  provider: ProviderId,
  capability: VoiceConversationCapability,
  config: UserConfig,
): Pick<ConversationOpening, "voice" | "language" | "playbackSpeed"> {
  const { spokenVoices } = capability;
  const voice = spokenVoices
    ? callVoice(spokenVoices, config)?.voice
    : providerVoice(provider, config);
  const language = callOpeningLanguage(spokenVoices, config);
  const playbackSpeed =
    capability.speedMode === "native" && config.voiceSpeed !== undefined
      ? presetVoiceSpeed(config.voiceSpeed)
      : undefined;
  return {
    ...(voice !== undefined ? { voice } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(playbackSpeed !== undefined ? { playbackSpeed } : {}),
  };
}

/**
 * The provider's side of a conversation on `session`, told what was said so far; the
 * session's model and effort are named only to the provider that serves them.
 */
export async function openConversationProvider(
  provider: ProviderId,
  session: Session,
  route: { provider: ProviderId; model: string; effort?: string | null | undefined },
  config: UserConfig = loadConfigSync(),
  signInId?: string | null,
): Promise<ConversationProvider> {
  const capability = voiceConversationCapability(provider);
  if (!capability) throw new Error(`${provider} cannot hold a spoken conversation`);
  const ownProvider = provider === route.provider;
  return capability.open({
    sessionId: session.id,
    ...signInOverrideRef(provider, signInId),
    projectFolder: session.cwd,
    history: () => sessionHistory(session.records),
    ...(ownProvider ? { model: route.model, effort: route.effort ?? undefined } : {}),
    ...voicePreferencesFor(provider, capability, config),
  });
}
