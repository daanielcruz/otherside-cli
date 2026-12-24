import { type AudioComponent, loadAudioComponent } from "@/engine/voice/conversation/component.ts";
import type { ConversationProvider } from "@/engine/voice/conversation/contract.ts";
import { saveConversationFallback } from "@/engine/voice/conversation-fallback.ts";
import {
  CONVERSATION_BUSY,
  heldConversation,
  openConversationProvider,
} from "@/engine/voice/conversation-holder.ts";
import {
  conversationConfirmQuestion,
  conversationUnavailableMessage,
  resolveConversationRoute,
  voiceConversationCapability,
} from "@/engine/voice/conversation-route.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { loadAll } from "@/kernel/storage/credentials.ts";
import {
  AcpLiveConversation,
  CONVERSATION_SESSION_CLOSED,
  CONVERSATION_SHUTDOWN,
  CONVERSATION_STOPPED,
} from "./conversation-live.ts";
import type { VoiceWorkPrompt } from "./conversation-work.ts";
import { invalidParams, parseParams } from "./protocol/errors.ts";
import {
  conversationParams,
  conversationStartParams,
  conversationStopParams,
  conversationUpdateParams,
} from "./protocol/schema.ts";
import type { ProtocolClient, ProtocolObject, ProtocolVersion } from "./protocol/types.ts";
import { voiceChatUpdates } from "./session/history.ts";
import type { SessionInventory } from "./session/index.ts";
import type { OpenSession } from "./session/types.ts";

export const NO_AUDIO =
  "This agent cannot open a microphone and speaker: it was built without the audio component.";
const CONFIRMATION_REQUIRED = "Confirm which provider holds spoken conversations.";

/** Where a conversation's devices and provider come from; tests replace both. */
export interface ConversationServices {
  /** The audio component, or null in a build without it. Opens no device. */
  component(): AudioComponent | null;
  provider(
    provider: ProviderId,
    opened: OpenSession,
    signInId?: string | null,
  ): Promise<ConversationProvider>;
}

const DEFAULT_SERVICES: ConversationServices = {
  component: loadAudioComponent,
  provider: (provider, opened, signInId) =>
    openConversationProvider(provider, opened.session, opened.broker.read(), undefined, signInId),
};

function ended(): never {
  return invalidParams("That spoken conversation has ended.", { reason: "ended" });
}

function candidate(provider: ProviderId): { id: ProviderId; name: string } {
  return { id: provider, name: providerDisplayName(provider) };
}

function speedsOf(provider: ProviderId): readonly number[] {
  return voiceConversationCapability(provider)?.controls.speeds ?? [];
}

function withSpeeds(provider: ProviderId): ProtocolObject {
  return { ...candidate(provider), speeds: speedsOf(provider) };
}

/**
 * A session's spoken conversation, held by this agent: which provider it uses (ready, a
 * first-time confirmation, or unavailable), and starting, controlling and ending it. The
 * agent opens the microphone and speaker; no audio crosses the connection.
 */
export class AcpConversation {
  private live: AcpLiveConversation | null = null;
  /** Conversations of this connection that ended; stopping one again is no mistake. */
  private readonly endedIds = new Set<string>();

  constructor(
    private readonly sessions: SessionInventory,
    private readonly client: ProtocolClient,
    private readonly version: () => ProtocolVersion | null,
    /** Whether a turn of the session runs now, whoever started it. */
    private readonly turnRunning: (sessionId: string) => boolean,
    private readonly services: ConversationServices = DEFAULT_SERVICES,
  ) {}

  /** Whether this agent can open a microphone and speaker at all. */
  audioAvailable(): boolean {
    return this.services.component() !== null;
  }

  async status(params: unknown): Promise<ProtocolObject> {
    const { sessionId } = parseParams(conversationParams, params);
    const route = await this.route(sessionId);
    if (route.kind === "unavailable") {
      return {
        available: false,
        message: conversationUnavailableMessage(route.capable),
        capable: route.capable.map(candidate),
      };
    }
    const audio = this.audioAvailable();
    const devices = { audio, ...(audio ? {} : { message: NO_AUDIO }) };
    if (route.kind === "ready") {
      return {
        available: true,
        ...devices,
        provider: candidate(route.provider),
        reason: route.reason,
        controls: { speeds: speedsOf(route.provider) },
      };
    }
    return {
      available: true,
      ...devices,
      confirmation: {
        question: conversationConfirmQuestion(
          route.candidates[0] as ProviderId,
          route.sessionProvider,
        ),
        candidates: route.candidates.map(withSpeeds),
      },
    };
  }

  /**
   * The provider a start uses. When a first-time confirmation is needed the client names
   * the confirmed candidate, which is saved as the conversation fallback and announced as
   * any setting change; without it the start is refused with the same candidates.
   */
  async provider(params: unknown): Promise<ProtocolObject> {
    const { sessionId, confirmedProvider } = parseParams(conversationParams, params);
    const chosen = await this.choose(sessionId, confirmedProvider);
    return { provider: candidate(chosen.provider), reason: chosen.reason };
  }

  /**
   * Opens the devices and starts the call; the answer comes while it connects. One
   * conversation runs per agent, and a refusal says why in a sentence.
   */
  async start(params: unknown): Promise<ProtocolObject> {
    const { sessionId, confirmedProvider, levels } = parseParams(conversationStartParams, params);
    const opened = this.sessions.get(sessionId);
    const component = this.services.component();
    if (component === null) return invalidParams(NO_AUDIO, { reason: "noAudio" });
    this.refuseWhileBusy();
    const chosen = await this.choose(sessionId, confirmedProvider);
    const provider = await this.services.provider(chosen.provider, opened, chosen.signInId);
    this.refuseWhileBusy();
    const live = new AcpLiveConversation({
      session: opened.session,
      component,
      provider,
      identity: candidate(chosen.provider),
      speeds: speedsOf(chosen.provider),
      levels: levels === true,
      settings: loadConfigSync(),
      sessionRunning: () => this.turnRunning(sessionId),
      notify: (method, notice) => void this.notify(method, notice),
      onRecord: (record) => {
        if (this.version() !== 2) return;
        for (const update of voiceChatUpdates(record))
          void this.notify("session/update", { sessionId: opened.session.id, update });
      },
      onEnded: () => {
        this.endedIds.add(live.id);
        if (this.live === live) this.live = null;
      },
    });
    const state = await live.devicesSettled();
    const failure = live.deviceFailure();
    if (failure !== null) return invalidParams(failure, { reason: "devices" });
    this.live = live;
    return {
      conversationId: live.id,
      provider: candidate(chosen.provider),
      reason: chosen.reason,
      state,
    };
  }

  /** Releases the microphone and the speaker, then answers; the call closes after. */
  stop(params: unknown): ProtocolObject {
    const { conversationId } = parseParams(conversationStopParams, params);
    if (this.live?.id === conversationId) this.live.end("stopped", CONVERSATION_STOPPED);
    else if (!this.endedIds.has(conversationId)) ended();
    return {};
  }

  update(params: unknown): ProtocolObject {
    const input = parseParams(conversationUpdateParams, params);
    const live = this.live;
    if (live?.id !== input.conversationId || live.ended) return ended();
    if (input.speed !== undefined && !live.setSpeed(input.speed)) {
      return invalidParams(`${live.identity.name} does not offer that speed.`, {
        reason: "speed",
        speeds: live.speeds,
      });
    }
    if (input.microphone) live.setMicrophone(input.microphone);
    if (input.speaker) live.setSpeaker(input.speaker);
    if (input.silence) live.silence();
    return live.settle();
  }

  /** The prompt carrying `workId` begins; null when no running conversation asked for it. */
  beginWork(workId: string, opened: OpenSession, text: string): VoiceWorkPrompt | null {
    return this.live?.beginWork(workId, opened.session.id, text) ?? null;
  }

  /** The session closes: its conversation ends first, devices released. */
  sessionClosing(sessionId: string): void {
    if (this.live?.sessionId === sessionId)
      this.live.end("sessionClosed", CONVERSATION_SESSION_CLOSED);
  }

  /** Settings changed while a conversation runs: it takes on what it can, the rest waits. */
  settingsChanged(): void {
    this.live?.settingsChanged(loadConfigSync());
  }

  /** The agent shuts down or its client went away: the conversation ends, devices released. */
  close(): void {
    this.live?.end("shutdown", CONVERSATION_SHUTDOWN);
  }

  private refuseWhileBusy(): void {
    const running = heldConversation();
    if (running) invalidParams(CONVERSATION_BUSY, { reason: "busy", sessionId: running.sessionId });
  }

  private async choose(
    sessionId: string,
    confirmedProvider: ProviderId | undefined,
  ): Promise<{ provider: ProviderId; signInId?: string | null; reason: "session" | "fallback" }> {
    const route = await this.route(sessionId);
    if (route.kind === "ready") {
      return {
        provider: route.provider,
        ...(route.signInId !== undefined ? { signInId: route.signInId } : {}),
        reason: route.reason,
      };
    }
    if (route.kind === "unavailable") {
      return invalidParams(conversationUnavailableMessage(route.capable), {
        reason: "unavailable",
        capable: route.capable.map(candidate),
      });
    }
    if (confirmedProvider === undefined || !route.candidates.includes(confirmedProvider)) {
      return invalidParams(CONFIRMATION_REQUIRED, {
        reason: "confirmationRequired",
        candidates: route.candidates.map(withSpeeds),
      });
    }
    await saveConversationFallback(confirmedProvider, loadConfigSync(), await loadAll());
    return { provider: confirmedProvider, reason: "fallback" };
  }

  private async notify(method: string, params: ProtocolObject): Promise<void> {
    try {
      await this.client.notify(method, params);
    } catch (error) {
      process.stderr.write(
        `ACP conversation: ${error instanceof Error ? error.message : "Notification failed"}\n`,
      );
    }
  }

  private async route(sessionId: string) {
    const opened = this.sessions.get(sessionId);
    const sessionProvider = opened.broker.read().provider;
    const route = resolveConversationRoute({
      sessionProvider,
      sessionId,
      config: loadConfigSync(),
      credentials: await loadAll(),
    });
    return { ...route, sessionProvider };
  }
}
