import type { AttachmentRecord, Session, VoiceChatEndCause } from "@/engine/session/index.ts";
import type { ConversationLevels } from "@/engine/voice/conversation/audio.ts";
import type { AudioComponent } from "@/engine/voice/conversation/component.ts";
import type {
  ConversationEndCause,
  ConversationEvent,
  ConversationProvider,
} from "@/engine/voice/conversation/contract.ts";
import {
  type ConversationDeviceSettings,
  type HeldConversation,
  holdConversation,
  NEXT_CALL_SETTINGS_NOTICE,
  usageNotice,
} from "@/engine/voice/conversation-holder.ts";
import {
  isAwaitingDecision,
  subscribeAwaitingDecision,
} from "@/kernel/channels/awaiting-decision.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { AcpVoiceWork, type VoiceWorkPrompt } from "./conversation-work.ts";
import { CoalescedUpdate } from "./protocol/coalesced-update.ts";
import type { ProtocolObject } from "./protocol/types.ts";

/** How often a client that asked for levels reads them: about 30 times a second. */
export const LEVELS_REFRESH_MS = 33;
/** Below this a voice counts as silent and its level is not repeated. */
const HEARD_LEVEL = 0.01;

export const CONVERSATION_STOPPED = "Spoken conversation ended.";
export const CONVERSATION_SESSION_CLOSED = "The session closed, so the spoken conversation ended.";
export const CONVERSATION_SHUTDOWN = "The agent shut down, so the spoken conversation ended.";

export interface ConversationIdentity {
  id: ProviderId;
  name: string;
}

export interface LiveConversationStart {
  session: Session;
  component: AudioComponent;
  provider: ConversationProvider;
  identity: ConversationIdentity;
  /** The speeds the provider declares; the first conversation speed is 1 when it has any. */
  speeds: readonly number[];
  levels: boolean;
  settings: ConversationDeviceSettings;
  /** Whether a turn of the session runs now, typed or handed over by voice. */
  sessionRunning(): boolean;
  notify(method: string, params: ProtocolObject): void;
  /** Each history record the conversation adds to its session. */
  onRecord(record: AttachmentRecord): void;
  /** Called once, after `conversation_ended` was sent. */
  onEnded(): void;
}

/**
 * One spoken conversation a client started over the protocol: the agent holds the devices and
 * the call, and the client reads its state, captions, turns, work and ending as notifications.
 */
export class AcpLiveConversation {
  readonly id = uuidv4();
  readonly sessionId: string;
  readonly identity: ConversationIdentity;
  readonly speeds: readonly number[];
  readonly held: HeldConversation;
  private readonly work: AcpVoiceWork;
  private readonly changes = new CoalescedUpdate(() => this.publish());
  private readonly stopWatchingDecisions: () => void;
  private speed: number | null;
  private notice: string | null = null;
  private level = 0;
  private levels: ConversationLevels = { microphone: 0, output: 0 };
  /** A level is moving: the next snapshot goes out even when it repeats the last one. */
  private levelsMoving = false;
  private announced = "";
  private starting = true;
  private endCause: VoiceChatEndCause | null = null;
  private endedValue = false;
  private failure: string | null = null;

  constructor(private readonly start: LiveConversationStart) {
    this.sessionId = start.session.id;
    this.identity = start.identity;
    this.speeds = start.speeds;
    const configuredSpeed = start.settings.voiceSpeed;
    this.speed =
      start.speeds.length > 0
        ? configuredSpeed !== undefined && start.speeds.includes(configuredSpeed)
          ? configuredSpeed
          : 1
        : null;
    this.work = new AcpVoiceWork({
      conversationId: this.id,
      session: start.session,
      notify: start.notify,
      changed: () => this.changes.schedule(),
      sessionRunning: () => start.sessionRunning(),
    });
    this.stopWatchingDecisions = subscribeAwaitingDecision(() => this.decisionChanged());
    this.held = holdConversation({
      id: this.id,
      session: start.session,
      component: start.component,
      provider: start.provider,
      providerId: start.identity.id,
      providerName: start.identity.name,
      onRecord: (record) => start.onRecord(record),
      delegate: this.work,
      sessionRunning: () => start.sessionRunning(),
      settings: start.settings,
      onEvent: (event) => this.receive(event),
      ...(start.levels
        ? {
            onLevel: (level: number, levels: ConversationLevels) =>
              this.levelChanged(level, levels),
            levelRefreshMs: LEVELS_REFRESH_MS,
          }
        : {}),
    });
  }

  /**
   * Resolves once the microphone and speaker are open, or the conversation ended without them,
   * with the state the start answers; until then nothing is announced, and a device failure is
   * kept for `deviceFailure`.
   */
  async devicesSettled(): Promise<ProtocolObject> {
    await this.held.conversation.devicesSettled;
    this.starting = false;
    return this.settle();
  }

  get ended(): boolean {
    return this.endedValue;
  }

  /** Why the devices could not open, when the conversation ended before it began. */
  deviceFailure(): string | null {
    return this.failure;
  }

  snapshot(): ProtocolObject {
    const conversation = this.held.conversation;
    const state = this.state();
    return {
      state,
      words: this.words(state),
      startedAt: conversation.startedAt(),
      microphone: this.microphone(state),
      speaker: conversation.lead() === "voice" ? "on" : "off",
      takingTurns: conversation.duplex()?.microphoneDuringPlayback === false,
      speed: this.speed,
      provider: this.identity,
      notice: this.notice,
      ...(this.start.levels ? { level: this.level, levels: { ...this.levels } } : {}),
    };
  }

  setMicrophone(microphone: "open" | "muted"): void {
    this.held.conversation.setMuted(microphone === "muted");
  }

  setSpeaker(speaker: "on" | "off"): void {
    this.held.conversation.setLead(speaker === "on" ? "voice" : "text");
  }

  /** False when the provider does not offer that speed. */
  setSpeed(speed: number): boolean {
    if (!this.speeds.includes(speed)) return false;
    this.speed = speed;
    this.held.conversation.setSpeed(speed);
    return true;
  }

  silence(): void {
    this.held.conversation.silence();
  }

  /** The current state, sent at once with whatever the controls changed. */
  settle(): ProtocolObject {
    const snapshot = this.snapshot();
    this.announced = JSON.stringify(snapshot);
    return snapshot;
  }

  beginWork(workId: string, sessionId: string, text: string): VoiceWorkPrompt | null {
    return this.endedValue ? null : this.work.begin(workId, sessionId, text);
  }

  /** Ends the conversation: both devices are released before this returns. */
  end(cause: VoiceChatEndCause, message: string): void {
    if (this.endedValue) return;
    this.endCause = cause;
    void this.held.end(cause, message);
  }

  /**
   * Settings changed: the devices and a local speed are taken on at once, without a word; a
   * setting only the next conversation takes on is told.
   */
  settingsChanged(now: ConversationDeviceSettings): void {
    if (this.endedValue || !this.held.applySettings(now).waitsForNextCall) return;
    this.notice = NEXT_CALL_SETTINGS_NOTICE;
    this.changes.schedule();
  }

  /** Muted is the user's choice; closed is a microphone not yet, or no longer, open. */
  private microphone(state: string): "open" | "muted" | "closed" {
    const conversation = this.held.conversation;
    if (state === "ended") return "closed";
    if (conversation.microphoneOpen()) return "open";
    return conversation.muted() ? "muted" : "closed";
  }

  /** The client's state: a reply begun or heard is speaking; idle with work running is working. */
  private state(): string {
    const conversation = this.held.conversation;
    const state = conversation.state();
    if (state === "thinking" || state === "speaking") return "speaking";
    if (state !== "listening" || !conversation.workPending()) return state;
    return this.waitingForApproval() ? "waitingForApproval" : "working";
  }

  private waitingForApproval(): boolean {
    return this.work.hasRunningPrompt() && isAwaitingDecision();
  }

  private words(state: string): string {
    switch (state) {
      case "connecting":
        return "Connecting";
      case "listening":
        return this.held.conversation.muted() ? "Microphone muted" : "Listening";
      case "speaking":
        return this.held.conversation.lead() === "voice"
          ? `${this.identity.name} is speaking`
          : `${this.identity.name} is answering in text`;
      case "working":
        return "Working on your request";
      case "waitingForApproval":
        return "Waiting for your approval on screen";
      default:
        return "Ended";
    }
  }

  private decisionChanged(): void {
    this.work.waitChanged(this.waitingForApproval());
    this.changes.schedule();
  }

  /** Sent at every reading while either voice is heard, and once more when both fall silent. */
  private levelChanged(level: number, levels: ConversationLevels): void {
    const changed =
      level !== this.level ||
      levels.microphone !== this.levels.microphone ||
      levels.output !== this.levels.output;
    const moving = levels.microphone > HEARD_LEVEL || levels.output > HEARD_LEVEL;
    this.level = level;
    this.levels = levels;
    if (!changed && !moving) return;
    this.levelsMoving ||= moving;
    this.changes.schedule();
  }

  private receive(event: ConversationEvent): void {
    switch (event.kind) {
      case "transcript":
        if (event.final) this.sendTurn(event);
        else
          this.send("_otherside/conversation_caption", {
            speaker: event.speaker,
            turnId: event.turnId,
            text: event.text,
          });
        break;
      case "usage": {
        const notice = usageNotice(event.usage);
        if (notice !== null) this.notice = notice;
        break;
      }
      case "notice":
        this.notice = event.message;
        break;
      case "ended":
        this.finish(event.reason, event.cause);
        return;
      default:
        break;
    }
    if (!this.starting) this.changes.schedule();
  }

  private sendTurn(event: Extract<ConversationEvent, { kind: "transcript" }>): void {
    const text = event.text.trim();
    if (text.length === 0) return;
    this.send("_otherside/conversation_turn", {
      speaker: event.speaker,
      turnId: event.turnId,
      text,
      ...(event.interrupted ? { interrupted: true } : {}),
    });
  }

  private finish(reason: string, cause: ConversationEndCause): void {
    this.endedValue = true;
    this.level = 0;
    this.levels = { microphone: 0, output: 0 };
    this.changes.close();
    this.stopWatchingDecisions();
    this.work.dispose();
    if (this.starting) {
      if (cause === "devices") this.failure = reason;
      return;
    }
    this.publish();
    this.start.notify("_otherside/conversation_ended", {
      conversationId: this.id,
      sessionId: this.sessionId,
      cause: this.endCause ?? cause,
      message: reason,
    });
    this.start.onEnded();
  }

  private publish(): void {
    const snapshot = this.snapshot();
    const text = JSON.stringify(snapshot);
    const repeat = this.levelsMoving;
    this.levelsMoving = false;
    if (text === this.announced && !repeat) return;
    this.announced = text;
    this.start.notify("_otherside/conversation_changed", {
      conversationId: this.id,
      sessionId: this.sessionId,
      state: snapshot,
    });
  }

  private send(method: string, params: ProtocolObject): void {
    if (this.starting) return;
    this.start.notify(method, { conversationId: this.id, ...params });
  }
}
