import { WebSocket as WsClient } from "ws";
import { resolveSessionSignIn, type SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { ConversationOpening } from "@/engine/contract/voice-conversation.ts";
import { socketProxyOptions } from "@/engine/transport/socket-proxy.ts";
import {
  type CallListener,
  type ConversationCall,
  type ConversationProvider,
  ConversationRefusal,
  type SessionNews,
  type WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import { type AudioPacket, FRAME_MILLISECONDS } from "@/engine/voice/conversation/format.ts";
import { createVoicePeer, type VoicePeer } from "@/engine/voice/conversation/peer.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { VOICE_SCOPE } from "../_infra/fingerprint.ts";
import { ScopeNotGrantedError } from "../_infra/oauth.ts";
import { currentRequestAuth, voiceTokens } from "../auth.ts";
import { AgentPeer, type AgentPeerTimers, type PeerTimerName } from "./agent-peer.ts";
import {
  agentChatLineResultFrame,
  agentChatRowsFrame,
  agentPeerFrame,
  clientMetricsFrame,
  clockSyncPingFrame,
  closeStreamFrame,
  keepAliveFrame,
  mediaOfferFrame,
  playbackCompleteFrame,
  type ReplyAudioMetrics,
  VOICE_MEDIA,
  VOICE_PROTOCOL,
  VoiceFrameReader,
  voiceCallUrl,
  voiceSocketHeaders,
} from "./wire.ts";

const OPEN_TIMEOUT_MS = 10_000;
const INIT_TIMEOUT_MS = 10_000;
const ANSWER_TIMEOUT_MS = 10_000;
const PEER_CONNECT_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_MS = 4_000;
const CLOCK_SYNC_MS = 5_000;
const NORMAL_CLOSURE = 1000;
const RTP_SEQUENCE_RANGE = 0x1_0000;
const MIN_OPUS_PAYLOAD_BYTES = 2;
const SCORE_PRECISION = 10_000;

function sequenceDistance(from: number, to: number): number {
  const forward = (to - from + RTP_SEQUENCE_RANGE) % RTP_SEQUENCE_RANGE;
  return forward >= RTP_SEQUENCE_RANGE / 2 ? forward - RTP_SEQUENCE_RANGE : forward;
}

class ActivePlayback {
  ended = false;
  private anchorSeq: number | null = null;
  private minOffset = 0;
  private maxOffset = 0;
  private readonly seenOffsets = new Set<number>();
  private totalBytes = 0;

  constructor(public turnId: string | null) {}

  record(packet: AudioPacket): void {
    if (packet.payload.byteLength < MIN_OPUS_PAYLOAD_BYTES) return;
    const seq = packet.sequence & 0xffff;
    if (this.anchorSeq === null) {
      this.anchorSeq = seq;
      this.seenOffsets.add(0);
      this.totalBytes += packet.payload.byteLength;
      return;
    }
    const offset = sequenceDistance(this.anchorSeq, seq);
    if (this.seenOffsets.has(offset)) return;
    this.seenOffsets.add(offset);
    if (offset < this.minOffset) this.minOffset = offset;
    if (offset > this.maxOffset) this.maxOffset = offset;
    this.totalBytes += packet.payload.byteLength;
  }

  metrics(): ReplyAudioMetrics | null {
    if (this.turnId === null || this.seenOffsets.size === 0) return null;
    const received = this.seenOffsets.size;
    const expected = this.maxOffset - this.minOffset + 1;
    const bps = Math.round((this.totalBytes * 8 * 1000) / (received * FRAME_MILLISECONDS));
    const score = Math.round((received / expected) * SCORE_PRECISION) / SCORE_PRECISION;
    return {
      received_audio_reply_bps: bps,
      received_audio_reply_score: score,
      received_audio_reply_turn_id: this.turnId,
    };
  }
}

export const VOICE_REFUSED = "Claude refused voice for this sign-in.";
export const VOICE_NOT_GRANTED = "Claude did not grant voice to this sign-in.";
const CALL_LOST = "The Claude voice call closed.";
const MEDIA_LOST = "The voice connection was lost.";
const AGENT_CHANNEL_LOST = "The Claude voice agent channel closed.";

export interface AnthropicConversationTimings {
  keepAliveMs?: number;
  clockSyncMs?: number;
  openTimeoutMs?: number;
  initTimeoutMs?: number;
  answerTimeoutMs?: number;
  peerConnectTimeoutMs?: number;
}

export interface AnthropicConversationOptions extends ConversationOpening {
  timezone?: string;
  createPeer?: () => VoicePeer;
  createPeerTimers?: () => AgentPeerTimers;
  timings?: AnthropicConversationTimings;
  now?: () => number;
}

interface VoiceIdentity {
  accessToken: string;
  organizationUuid: string;
}

type CallPhase =
  | "opening"
  | "initializing"
  | "offering"
  | "answering"
  | "connecting"
  | "live"
  | "closed";

function refused(detail: string): ConversationRefusal {
  return new ConversationRefusal(`${VOICE_REFUSED} ${detail}`);
}

function decodeMessage(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

function createRealPeerTimers(wallNow: () => number): AgentPeerTimers {
  const handles = new Map<PeerTimerName, ReturnType<typeof setTimeout>>();
  return {
    wallNow,
    monotonicNow: () => performance.now(),
    schedule(name, delayMs, run) {
      const prior = handles.get(name);
      if (prior !== undefined) clearTimeout(prior);
      const handle = setTimeout(() => {
        if (handles.get(name) !== handle) return;
        handles.delete(name);
        run();
      }, delayMs);
      handles.set(name, handle);
    },
    cancel(name) {
      const prior = handles.get(name);
      if (prior === undefined) return;
      handles.delete(name);
      clearTimeout(prior);
    },
    has: (name) => handles.has(name),
  };
}

async function resolveIdentity(signIn: SessionSignIn): Promise<VoiceIdentity> {
  let auth: Awaited<ReturnType<typeof currentRequestAuth>>;
  try {
    auth = await currentRequestAuth(signIn);
  } catch (error) {
    if (error instanceof ConversationRefusal) throw error;
    throw refused(errorMessage(error));
  }
  if (auth.kind === "api_key") {
    throw refused(
      "A spoken conversation requires a claude.ai sign-in; API keys are not supported.",
    );
  }
  let tokens = auth.credential;
  if (tokens.scopes?.includes(VOICE_SCOPE) !== true) {
    try {
      tokens = await voiceTokens(signIn);
    } catch (error) {
      if (error instanceof ScopeNotGrantedError) throw refused(VOICE_NOT_GRANTED);
      throw refused(errorMessage(error));
    }
  }
  const { accessToken, organizationUuid } = tokens;
  if (!organizationUuid) {
    throw refused("The sign-in names no organization.");
  }
  return { accessToken, organizationUuid };
}

class AnthropicCallSession implements ConversationCall {
  private phase: CallPhase = "opening";
  private readonly reader = new VoiceFrameReader();
  private agentPeer: AgentPeer | null = null;
  private initialized = false;
  private peerReady = false;
  private activePlayback: ActivePlayback | null = null;
  private interruptedPlayback = false;
  private phaseTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private clockSyncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly keepAliveMs: number;
  private readonly clockSyncMs: number;
  private readonly openTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private readonly peerConnectTimeoutMs: number;

  constructor(
    private readonly socket: WsClient,
    private readonly peer: VoicePeer,
    private readonly listener: CallListener,
    private readonly opening: AnthropicConversationOptions,
  ) {
    this.keepAliveMs = opening.timings?.keepAliveMs ?? KEEP_ALIVE_MS;
    this.clockSyncMs = opening.timings?.clockSyncMs ?? CLOCK_SYNC_MS;
    this.openTimeoutMs = opening.timings?.openTimeoutMs ?? OPEN_TIMEOUT_MS;
    this.initTimeoutMs = opening.timings?.initTimeoutMs ?? INIT_TIMEOUT_MS;
    this.answerTimeoutMs = opening.timings?.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    this.peerConnectTimeoutMs = opening.timings?.peerConnectTimeoutMs ?? PEER_CONNECT_TIMEOUT_MS;
  }

  connect(signal: AbortSignal): Promise<ConversationCall> {
    return new Promise<ConversationCall>((resolve, reject) => {
      const onAbort = (): void => fail(new Error("aborted"));

      const fail = (error: Error): void => {
        if (this.phase === "closed" || this.phase === "live") return;
        this.phase = "closed";
        signal.removeEventListener("abort", onAbort);
        this.cleanupResources();
        this.socket.terminate();
        void this.peer.close().catch(() => {});
        reject(error);
      };

      const closeLive = (reason: string): void => {
        if (this.phase !== "live") return;
        this.phase = "closed";
        this.cleanupResources();
        this.socket.terminate();
        void this.peer.close().catch(() => {});
        this.listener.onClosed(reason);
      };

      const startPhaseTimeout = (delayMs: number, message: string): void => {
        this.clearPhaseTimer();
        this.phaseTimer = setTimeout(() => fail(refused(message)), delayMs);
      };

      const maybeSendOffer = (): void => {
        if (this.phase !== "initializing" || !this.initialized || !this.peerReady) return;
        this.phase = "offering";
        this.clearPhaseTimer();
        void this.peer.createOffer().then(
          (sdp) => {
            if (this.phase !== "offering") return;
            this.phase = "answering";
            startPhaseTimeout(this.answerTimeoutMs, "The voice service did not answer the offer.");
            if (!this.sendRaw(mediaOfferFrame(sdp))) {
              fail(refused("The voice socket closed before sending the offer."));
            }
          },
          (error: unknown) => {
            fail(
              refused(`The peer connection could not create an offer (${errorMessage(error)}).`),
            );
          },
        );
      };

      const applyMediaAnswer = (sdp: string): void => {
        if (this.phase !== "answering") return;
        this.phase = "connecting";
        this.clearPhaseTimer();
        this.startClockSync();
        this.peer.onAudio((packet) => {
          if (this.phase !== "closed") {
            this.activePlayback?.record(packet);
            this.listener.onAudio({ encoding: "opus", packet });
          }
        });
        void this.peer
          .applyAnswer(sdp)
          .then(() => this.peer.connected(this.peerConnectTimeoutMs))
          .then(
            () => {
              if (this.phase !== "connecting") return;
              this.phase = "live";
              signal.removeEventListener("abort", onAbort);
              this.peer.onEnded(() => closeLive(MEDIA_LOST));
              resolve(this);
            },
            (error: unknown) => {
              fail(refused(`The audio connection did not open (${errorMessage(error)}).`));
            },
          );
      };

      const onSocketOpen = (): void => {
        if (this.phase !== "opening") return;
        this.phase = "initializing";
        startPhaseTimeout(this.initTimeoutMs, "The voice session did not initialize.");
        this.startKeepAlive();
        this.agentPeer = new AgentPeer({
          timers:
            this.opening.createPeerTimers?.() ?? createRealPeerTimers(this.opening.now ?? Date.now),
          send: (data) => this.sendRaw(agentPeerFrame(data)),
          onSignal: (callSignal) => {
            if (this.phase === "live") this.listener.onSignal(callSignal);
          },
          onReady: () => {
            this.peerReady = true;
            maybeSendOffer();
          },
          onEnded: () => {
            if (this.phase === "live") closeLive(AGENT_CHANNEL_LOST);
            else fail(refused("The agent channel closed before the call connected."));
          },
          history: this.opening.history,
        });
      };

      const onSocketMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
        if (isBinary || this.phase === "closed") return;
        const frame = this.reader.read(decodeMessage(data));
        switch (frame.kind) {
          case "initialized": {
            if (this.phase !== "initializing") return;
            if (frame.protocol !== VOICE_PROTOCOL || frame.media !== VOICE_MEDIA) {
              fail(refused("The voice service returned an unsupported protocol."));
              return;
            }
            if (frame.agentPath === null || frame.agentPath === "none") {
              fail(refused("The voice service has no agent available for this session."));
              return;
            }
            this.initialized = true;
            maybeSendOffer();
            return;
          }
          case "agentPeer":
            this.agentPeer?.receive(frame.data);
            return;
          case "chatRead":
            this.sendRaw(agentChatRowsFrame(frame.readId));
            return;
          case "mediaAnswer":
            applyMediaAnswer(frame.sdp);
            return;
          case "chatLine":
            this.sendRaw(
              agentChatLineResultFrame(frame.messageUuid, frame.repeated ? "already" : "taken"),
            );
            if (frame.signal && this.phase === "live") this.listener.onSignal(frame.signal);
            return;
          case "playbackStart":
            this.interruptedPlayback = false;
            this.activePlayback = new ActivePlayback(frame.turnId);
            return;
          case "playbackEnd": {
            const reply = this.activePlayback;
            if (this.phase === "live") this.listener.onSignal({ kind: "playbackEnded" });
            if (!reply || reply.ended) return;
            if (reply.turnId === null && frame.turnId !== null) reply.turnId = frame.turnId;
            reply.ended = true;
            const drained = this.listener.playbackDrained?.() ?? Promise.resolve();
            void drained.then(() => {
              if (this.phase === "closed" || this.activePlayback !== reply) return;
              this.activePlayback = null;
              this.sendReplyAudioMetrics(reply);
              this.sendRaw(playbackCompleteFrame());
            });
            return;
          }
          case "playbackStop": {
            this.abandonPlayback();
            const alreadyInterrupted = this.interruptedPlayback;
            this.interruptedPlayback = false;
            if (!alreadyInterrupted && this.phase === "live") {
              this.listener.onSignal({ kind: "interrupted" });
            }
            return;
          }
          case "signal":
            if (frame.signal.kind === "interrupted") {
              this.abandonPlayback();
              this.interruptedPlayback = true;
            }
            if (this.phase === "live") this.listener.onSignal(frame.signal);
            return;
          case "error": {
            if (frame.errorType === "error_temporary") {
              if (this.phase === "live") this.listener.onSignal({ kind: "replyDropped" });
              return;
            }
            if (this.phase === "answering" && frame.code === "bad_request") {
              fail(refused("The voice service refused the media offer."));
              return;
            }
            const detail = frame.message ?? "The voice service returned an error.";
            if (this.phase === "live") closeLive(detail);
            else fail(refused(detail));
            return;
          }
          case "ignored":
            return;
        }
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      startPhaseTimeout(this.openTimeoutMs, "The voice socket did not open in time.");

      this.socket.on("open", onSocketOpen);
      this.socket.on("message", onSocketMessage);
      this.socket.on("close", () => {
        if (this.phase === "live") closeLive(CALL_LOST);
        else fail(refused("The voice socket closed before the session connected."));
      });
      this.socket.on("error", (error: Error) => {
        if (this.phase === "live") return;
        fail(refused(`The voice socket was refused (${error.message}).`));
      });
    });
  }

  sendAudio(frame: Uint8Array): void {
    if (this.phase === "live") this.peer.sendAudio(frame);
  }

  answerWork(requestId: string, reply: WorkReply): void {
    if (this.phase !== "live") return;
    this.agentPeer?.answerWork(requestId, reply);
  }

  reportSession(news: SessionNews): void {
    if (this.phase !== "live") return;
    this.agentPeer?.reportSession(news);
  }

  async close(): Promise<void> {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.cleanupResources();
    this.socket.removeAllListeners("close");
    this.socket.removeAllListeners("error");
    if (this.socket.readyState === WsClient.OPEN) {
      this.socket.send(closeStreamFrame());
      this.socket.close(NORMAL_CLOSURE);
    } else {
      this.socket.terminate();
    }
    await this.peer.close().catch(() => {});
  }

  private abandonPlayback(): void {
    const reply = this.activePlayback;
    if (!reply) return;
    this.activePlayback = null;
    this.sendReplyAudioMetrics(reply);
  }

  private sendReplyAudioMetrics(reply: ActivePlayback): void {
    const metrics = reply.metrics();
    if (metrics !== null) this.sendRaw(clientMetricsFrame(metrics));
  }

  private sendRaw(payload: string): boolean {
    if (this.phase === "closed" || this.socket.readyState !== WsClient.OPEN) return false;
    try {
      this.socket.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      this.sendRaw(keepAliveFrame());
    }, this.keepAliveMs);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private startClockSync(): void {
    this.stopClockSync();
    this.clockSyncTimer = setInterval(() => {
      this.sendRaw(clockSyncPingFrame());
    }, this.clockSyncMs);
  }

  private stopClockSync(): void {
    if (this.clockSyncTimer !== null) {
      clearInterval(this.clockSyncTimer);
      this.clockSyncTimer = null;
    }
  }

  private clearPhaseTimer(): void {
    if (this.phaseTimer !== null) {
      clearTimeout(this.phaseTimer);
      this.phaseTimer = null;
    }
  }

  private cleanupResources(): void {
    this.clearPhaseTimer();
    this.stopKeepAlive();
    this.stopClockSync();
    this.activePlayback = null;
    this.interruptedPlayback = false;
    this.agentPeer?.close();
  }
}

export function anthropicConversationProvider(
  opening: AnthropicConversationOptions,
): ConversationProvider {
  return {
    label: "Claude",
    outgoing: { encoding: "opus" },
    reportsInterruptions: true,
    async open(listener, signal) {
      const signIn = resolveSessionSignIn(
        {
          sessionId: opening.sessionId,
          ...(opening.signInOverride ? { signInOverride: opening.signInOverride } : {}),
        },
        "anthropic",
      );
      const identity = await resolveIdentity(signIn);
      if (signal.aborted) throw new Error("aborted");

      const peer = (opening.createPeer ?? defaultPeer)();
      const url = voiceCallUrl({
        organizationUuid: identity.organizationUuid,
        sessionId: opening.sessionId,
        ...(opening.timezone !== undefined ? { timezone: opening.timezone } : {}),
        ...(opening.language !== undefined ? { language: opening.language } : {}),
        ...(opening.voice !== undefined ? { voice: opening.voice } : {}),
        ...(opening.playbackSpeed !== undefined ? { speed: opening.playbackSpeed } : {}),
      });
      const socket = new WsClient(url, {
        headers: voiceSocketHeaders(identity.accessToken),
        handshakeTimeout: opening.timings?.openTimeoutMs ?? OPEN_TIMEOUT_MS,
        perMessageDeflate: true,
        ...socketProxyOptions(),
      });
      const session = new AnthropicCallSession(socket, peer, listener, opening);
      return session.connect(signal);
    },
  };
}

function defaultPeer(): VoicePeer {
  return createVoicePeer();
}
