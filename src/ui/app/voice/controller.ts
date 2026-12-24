import { subscribeSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import type { Session } from "@/engine/session/index.ts";
import { type AudioComponent, loadAudioComponent } from "@/engine/voice/conversation/component.ts";
import type {
  ConversationEvent,
  ConversationProvider,
  WorkDelegate,
} from "@/engine/voice/conversation/contract.ts";
import { CONVERSATION_ENDED } from "@/engine/voice/conversation/conversation.ts";
import { saveConversationFallback } from "@/engine/voice/conversation-fallback.ts";
import {
  CONVERSATION_BUSY,
  type HeldConversation,
  heldConversation,
  holdConversation,
  NEXT_CALL_SETTINGS_NOTICE,
  openConversationProvider,
} from "@/engine/voice/conversation-holder.ts";
import {
  conversationUnavailableMessage,
  resolveConversationRoute,
} from "@/engine/voice/conversation-route.ts";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { onSettingsChanged } from "@/kernel/config/settings-watch.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { loadAll } from "@/kernel/storage/credentials.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { transcriptActions } from "@/store/transcript/index.ts";
import { runningRef } from "@/store/turn-run/index.ts";
import {
  type VoicePanelLine,
  voiceConversationActions,
  voiceConversationStore,
} from "@/store/voice-conversation/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import {
  armCtrlXChord,
  CTRL_X_PREFIX,
  continuesCtrlXChord,
  ctrlXChordArmed,
  isCtrlXPrefix,
  releaseCtrlXChord,
} from "@/ui/input/ctrl-x-chord.ts";
import type { KeyAction, KeyContext } from "@/ui/keys/actions.ts";
import { activeBindings } from "@/ui/keys/binding-file.ts";
import { lookupAfterPrefix, lookupKey } from "@/ui/keys/resolver.ts";
import type { KeyResolution } from "@/ui/keys/types.ts";
import { confirmConversationFallback } from "@/ui/panels/conversation-fallback/string-view.ts";
import { voiceChatTalk, voiceLineEntry } from "@/ui/transcript/records/voice-chat-entries.ts";
import { createSessionDelegate } from "./delegate.ts";

export const CONVERSATION_STOPPED = "Spoken conversation ended.";
export const AUDIO_COMPONENT_MISSING =
  "Spoken conversation needs the audio component, and this build has none.";
export const CONVERSATION_DECLINED = "Spoken conversation not started; nothing was saved.";

export interface VoiceConversationHost {
  session: Session;
  broker: Broker;
}

/** What a conversation is started with; tests replace the parts that touch devices or hosts. */
export interface VoiceConversationParts {
  component: AudioComponent | null;
  provider: ConversationProvider;
  delegate: WorkDelegate;
}

/** How a start reaches the world: the defaults open devices, ask on screen and dial out. */
export interface VoiceConversationServices {
  parts: (
    host: VoiceConversationHost,
    provider: ProviderId,
    signInId?: string | null,
  ) => Promise<VoiceConversationParts>;
  confirm: (
    sessionProvider: ProviderId,
    candidates: readonly ProviderId[],
  ) => Promise<ProviderId | null>;
}

async function defaultParts(
  host: VoiceConversationHost,
  providerId: ProviderId,
  signInId?: string | null,
): Promise<VoiceConversationParts> {
  const provider = await openConversationProvider(
    providerId,
    host.session,
    host.broker.read(),
    undefined,
    signInId,
  );
  return {
    component: loadAudioComponent(),
    provider,
    delegate: createSessionDelegate({ session: host.session }),
  };
}

const DEFAULT_SERVICES: VoiceConversationServices = {
  parts: defaultParts,
  confirm: confirmConversationFallback,
};

/**
 * The provider this session's conversation uses: its own, the saved fallback, or the one
 * the user confirms the first time, which is then saved. A line is what to print instead.
 */
async function chooseProvider(
  host: VoiceConversationHost,
  config: UserConfig,
  services: VoiceConversationServices,
): Promise<{ provider: ProviderId; signInId?: string | null } | { line: string }> {
  const credentials = await loadAll();
  const sessionProvider = host.broker.read().provider;
  const route = resolveConversationRoute({
    sessionProvider,
    sessionId: host.session.id,
    config,
    credentials,
  });
  if (route.kind === "ready") {
    return {
      provider: route.provider,
      ...(route.signInId !== undefined ? { signInId: route.signInId } : {}),
    };
  }
  if (route.kind === "unavailable") return { line: conversationUnavailableMessage(route.capable) };
  const chosen = await services.confirm(sessionProvider, route.candidates);
  if (chosen === null || !route.candidates.includes(chosen)) return { line: CONVERSATION_DECLINED };
  await saveConversationFallback(chosen, config, credentials);
  return { provider: chosen };
}

export const CALL_ENDED_LINE = "Ended the call.";
export const CALL_MOVED_LINE = "Moved the call to the new sign-in.";
const CALL_MOVED_REASON = "The call moved to another sign-in.";

export function callStartedLine(voiceName: string): string {
  return `Started a call with ${voiceName}.`;
}

function resetSentence(resetsAt: number | null): string {
  const text = resetsAt === null ? null : formatResetTime(resetsAt);
  return text === null ? "" : ` Resets ${text}.`;
}

export function callLimitLine(voiceName: string, resetsAt: number | null): string {
  return `${voiceName} voice reached its usage limit.${resetSentence(resetsAt)}`;
}

export function callLimitEndedLine(resetsAt: number | null): string {
  return `Ended the call: usage limit reached.${resetSentence(resetsAt)}`;
}

function callFailureRow(text: string): void {
  transcriptActions.update((entries) => [
    ...entries,
    { id: `voice_${Date.now()}_${entries.length}`, kind: "api_error", text },
  ]);
}

function callNoticeRow(text: string): void {
  transcriptActions.update((entries) => [
    ...entries,
    { id: `voice_${Date.now()}_${entries.length}`, kind: "compact_done", text, muted: true },
  ]);
}

function finishTalkLine(callId: string, line: VoicePanelLine): void {
  const before = voiceConversationStore.getState().lines;
  voiceConversationActions.finishLine(line);
  const { lines, provider } = voiceConversationStore.getState();
  if (lines === before) return;
  const index =
    lines.length > before.length
      ? before.length
      : lines.findLastIndex((value, i) => value !== before[i]);
  const finished = lines[index];
  if (!finished) return;
  const id = `voice_${callId}_${index}`;
  const row = voiceLineEntry(id, finished.speaker, provider, finished.text);
  transcriptActions.update((entries) =>
    lines.length > before.length
      ? [...entries, row]
      : entries.map((entry) => (entry.id === id ? row : entry)),
  );
}

function onEvent(event: ConversationEvent, callId: string): void {
  const conversation = heldConversation()?.conversation;
  switch (event.kind) {
    case "state":
      voiceConversationActions.update({
        state: event.state,
        startedAt: conversation?.startedAt() ?? null,
        takingTurns: conversation?.duplex()?.microphoneDuringPlayback === false,
      });
      return;
    case "microphone":
      voiceConversationActions.update({ microphoneOpen: event.open, muted: event.muted });
      return;
    case "lead":
      voiceConversationActions.update({ lead: event.lead });
      return;
    case "transcript":
      if (event.final) {
        const { speaker, text, turnId } = event;
        finishTalkLine(callId, { speaker, text, turnId });
      } else voiceConversationActions.setForming(event.speaker, event.text, event.turnId);
      return;
    case "notice":
      voiceConversationActions.update({ notice: event.message });
      if (event.devices) callNoticeRow(event.message);
      return;
    case "usage":
    case "work":
    case "workSettled":
    case "ended":
      return;
  }
}

/**
 * Starts a spoken conversation on the session, or ends the one running. The answer is the
 * line the command prints when no call starts, in plain words; a call prints its own start
 * once connected, and its end or failure however it ends.
 */
export async function toggleVoiceConversation(
  host: VoiceConversationHost,
  services: VoiceConversationServices = DEFAULT_SERVICES,
): Promise<string | null> {
  const running = heldConversation();
  if (running) {
    await running.conversation.stop(CONVERSATION_STOPPED);
    return null;
  }
  if (voiceConversationStore.getState().active) return CONVERSATION_BUSY;
  // The status row answers the command at once; choosing and opening the call come after.
  voiceConversationActions.begin("");
  const config = loadConfigSync();
  const chosen = await chooseProvider(host, config, services).catch((error: unknown) => {
    voiceConversationActions.end();
    throw error;
  });
  if ("line" in chosen) {
    voiceConversationActions.end();
    return chosen.line;
  }
  const parts = await services
    .parts(host, chosen.provider, chosen.signInId)
    .catch((error: unknown) => {
      voiceConversationActions.end();
      throw error;
    });
  const { component, provider, delegate } = parts;
  if (component === null) {
    voiceConversationActions.end();
    return AUDIO_COMPONENT_MISSING;
  }
  if (heldConversation()) {
    voiceConversationActions.end();
    return CONVERSATION_BUSY;
  }
  voiceConversationActions.begin(provider.label);
  startCall({
    host,
    services,
    config,
    providerId: chosen.provider,
    component,
    provider,
    delegate,
    announce: callStartedLine(provider.label),
  });
  return null;
}

interface CallOpening {
  host: VoiceConversationHost;
  services: VoiceConversationServices;
  config: UserConfig;
  providerId: ProviderId;
  component: AudioComponent;
  provider: ConversationProvider;
  delegate: WorkDelegate;
  /** The notice printed once the call is connected. */
  announce: string;
}

/** Holds a call on the parts it was opened with and follows it until it ends or moves. */
function startCall(opening: CallOpening): void {
  const { host, config, providerId, component, provider, delegate, announce } = opening;
  const voiceName = provider.label;
  const signIn = host.session.signIns[providerId] ?? null;
  let connected = false;
  let moved = false;
  let limit: { resetsAt: number | null } | null = null;
  const callId = crypto.randomUUID();
  const held = holdConversation({
    id: callId,
    session: host.session,
    component,
    provider,
    providerId,
    providerName: voiceName,
    delegate,
    sessionRunning: () => runningRef.current,
    settings: config,
    onRecord: (record) => {
      // A call whose talk only arrives with its record still fills the panel's transcript.
      if (voiceConversationStore.getState().lines.length > 0) return;
      for (const line of voiceChatTalk(record)) {
        finishTalkLine(callId, { speaker: line.speaker, text: line.text });
      }
    },
    onEvent: (event) => {
      if (moved) return;
      if (
        event.kind === "state" &&
        event.state !== "connecting" &&
        event.state !== "ended" &&
        !connected
      ) {
        connected = true;
        callNoticeRow(announce);
      }
      if (event.kind === "usage" && event.usage.limit?.reached && limit === null) {
        const resetSeconds = event.usage.limit.resetSeconds;
        limit = { resetsAt: resetSeconds === null ? null : Date.now() / 1000 + resetSeconds };
        callFailureRow(callLimitLine(voiceName, limit.resetsAt));
      }
      onEvent(event, callId);
    },
  });
  const { conversation } = held;
  const unwatchSettings = followSettings(held);
  const unfollow = subscribeSessionSignIns(() => {
    if (moved || (host.session.signIns[providerId] ?? null) === signIn) return;
    moved = true;
    unfollow();
    unwatchSettings();
    void moveCall(opening, held);
  });
  void conversation.ended.then((reason) => {
    unfollow();
    unwatchSettings();
    if (moved) return;
    voiceConversationActions.end();
    if (limit !== null) callNoticeRow(callLimitEndedLine(limit.resetsAt));
    else if (reason === CONVERSATION_STOPPED || reason === CONVERSATION_ENDED)
      callNoticeRow(CALL_ENDED_LINE);
    else callFailureRow(reason);
  });
}

/**
 * While the call runs, a saved device or local speed is taken on at once and without a word;
 * a setting only the next call takes on is told once, until it is changed back.
 */
function followSettings(held: HeldConversation): () => void {
  let toldNextCall = false;
  return onSettingsChanged((change) => {
    if (change.scope !== "user") return;
    const { waitsForNextCall } = held.applySettings(loadConfigSync());
    if (waitsForNextCall && !toldNextCall) callNoticeRow(NEXT_CALL_SETTINGS_NOTICE);
    toldNextCall = waitsForNextCall;
  });
}

function failedMove(text: string): void {
  voiceConversationActions.end();
  callFailureRow(text);
}

/**
 * Closes the call and opens it again the way a start does, now that the session signs with
 * another sign-in, on the devices and speed the call had taken on.
 */
async function moveCall(opening: CallOpening, old: HeldConversation): Promise<void> {
  voiceConversationActions.reconnect();
  await old.conversation.stop(CALL_MOVED_REASON);
  let parts: VoiceConversationParts;
  try {
    parts = await opening.services.parts(opening.host, opening.providerId);
  } catch (error) {
    failedMove(error instanceof Error ? error.message : String(error));
    return;
  }
  const { component, provider, delegate } = parts;
  if (component === null) return failedMove(AUDIO_COMPONENT_MISSING);
  if (heldConversation()) return failedMove(CONVERSATION_BUSY);
  startCall({
    ...opening,
    config: { ...opening.config, ...old.settings },
    component,
    provider,
    delegate,
    announce: CALL_MOVED_LINE,
  });
}

interface VoiceKeyPress {
  key: KeyEventData;
  stripVisible: boolean;
  permissionFocused: boolean;
  promptFocused?: boolean;
}

const SINGLE_ASCII_LETTER = /^[a-z]$/i;
const SINGLE_UPPERCASE_LETTER = /^[A-Z]$/;

function bindsCtrlXChord(contexts: readonly KeyContext[]): boolean {
  const bindings = activeBindings();
  const prefix = `${CTRL_X_PREFIX} `;
  return contexts.some((context) =>
    Object.keys(bindings[context] ?? {}).some((chord) => chord.startsWith(prefix)),
  );
}

/**
 * Normalizes a chord's second key when Ctrl was kept held (`ctrl+h`, `ctrl+m`,
 * including legacy ASCII `0x08` / `0x0d`) or CapsLock / Shift produced an uppercase letter.
 */
function normalizedContinuationKey(key: KeyEventData): KeyEventData | null {
  if (key.meta || key.option || key.super || key.isPasted) return null;
  let letter: string | null = null;
  if (key.name === "backspace" && key.sequence === "\b") {
    letter = "h";
  } else if (key.name === "return" && !key.ctrl && key.sequence === "\r") {
    letter = "m";
  } else if (key.ctrl && key.name !== undefined && SINGLE_ASCII_LETTER.test(key.name)) {
    letter = key.name.toLowerCase();
  } else if (
    !key.ctrl &&
    key.sequence !== undefined &&
    SINGLE_UPPERCASE_LETTER.test(key.sequence)
  ) {
    letter = key.sequence.toLowerCase();
  } else if (
    !key.ctrl &&
    key.shift &&
    key.name !== undefined &&
    SINGLE_ASCII_LETTER.test(key.name)
  ) {
    letter = key.name.toLowerCase();
  }
  if (letter === null) return null;
  return { ...key, ctrl: false, shift: false, name: letter, sequence: letter };
}

function lookupVoiceContinuation(
  key: KeyEventData,
  contexts: readonly KeyContext[],
): KeyResolution {
  const exact = lookupAfterPrefix({ prefix: CTRL_X_PREFIX, key, contexts });
  if (exact.kind === "action") return exact;
  const normalized = normalizedContinuationKey(key);
  if (normalized === null) return exact;
  return lookupAfterPrefix({ prefix: CTRL_X_PREFIX, key: normalized, contexts });
}

function continuesPromptCtrlXChord(key: KeyEventData): boolean {
  if (continuesCtrlXChord(key)) return true;
  return lookupAfterPrefix({ prefix: CTRL_X_PREFIX, key, contexts: ["prompt"] }).kind === "action";
}

export function handleVoiceConversationKey(input: VoiceKeyPress): boolean {
  const { active, controlsOpen } = voiceConversationStore.getState();
  if (!active) return false;
  const { key, stripVisible, permissionFocused, promptFocused = !permissionFocused } = input;
  // Other full-screen panels and the detailed reader own every key.
  if (!stripVisible) {
    voiceConversationActions.closeControls();
    releaseCtrlXChord();
    return false;
  }
  // Paste belongs to the prompt, never to the controls or a permission behind them.
  if (key.isPasted) {
    releaseCtrlXChord();
    return stripVisible && controlsOpen && permissionFocused;
  }
  const activeControls = stripVisible && controlsOpen;
  const contexts: readonly KeyContext[] = activeControls ? ["voiceControls", "voice"] : ["voice"];
  if (ctrlXChordArmed()) {
    const continued = lookupVoiceContinuation(key, contexts);
    if (continued.kind === "action" && performVoiceAction(continued.action)) {
      releaseCtrlXChord();
      return true;
    }
    if (promptFocused && continuesPromptCtrlXChord(key)) return false;
    releaseCtrlXChord();
  }
  const resolved = lookupKey({ key, contexts });
  if (resolved.kind === "action" && performVoiceAction(resolved.action)) {
    releaseCtrlXChord();
    return true;
  }
  if (isCtrlXPrefix(key) && bindsCtrlXChord(contexts)) {
    armCtrlXChord();
    return true;
  }

  // Keep stray letters, Enter and selection keys off the surface behind the controls.
  const swallow =
    activeControls && (permissionFocused || !(key.ctrl || key.meta || key.option || key.super));
  if (swallow) releaseCtrlXChord();
  return swallow;
}

function performVoiceAction(action: KeyAction): boolean {
  const { controlsOpen } = voiceConversationStore.getState();
  if (action === "voice:toggleControls") {
    voiceConversationActions.update({ controlsOpen: !controlsOpen });
    return true;
  }
  if (action === "voice:togglePanel") {
    voiceConversationActions.togglePanel();
    return true;
  }
  const conversation = heldConversation()?.conversation;
  if (!conversation || !action.startsWith("voice:")) return false;
  voiceConversationActions.closeControls();
  switch (action) {
    case "voice:toggleMicrophone":
      conversation.setMuted(!conversation.muted());
      return true;
    case "voice:switchLead":
      conversation.setLead(conversation.lead() === "voice" ? "text" : "voice");
      return true;
    case "voice:silence":
      conversation.silence();
      return true;
    case "voice:end":
      void conversation.stop(CONVERSATION_STOPPED);
      return true;
    default:
      return false;
  }
}
