import { WebSocket as WsClient } from "ws";
import { signInQuotaAccount } from "@/engine/accounts/quota-account.ts";
import { resolveSessionSignIn, type SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { ConversationOpening } from "@/engine/contract/voice-conversation.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { socketProxyOptions } from "@/engine/transport/socket-proxy.ts";
import {
  type CallListener,
  type ConversationCall,
  type ConversationProvider,
  ConversationRefusal,
  type SessionNews,
  type WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import { createVoicePeer, type VoicePeer } from "@/engine/voice/conversation/peer.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { currentRequestAuth } from "../auth.ts";
import { chatgptOnlyRefusal } from "../lane.ts";
import { refusalDetail } from "../refusal.ts";
import { getSessionState } from "../transport/state.ts";
import { applyCodexQuotaWarning, parseCodexUsageHeaders } from "../usage.ts";
import {
  callCreateBody,
  callCreateHeaders,
  callIdFromLocation,
  isSessionDescription,
  LiveFrameReader,
  liveSocketHeaders,
  sessionAnswerFrame,
  VOICE_DATA_CHANNEL_LABEL,
  type VoiceCallIdentity,
  voiceCallsUrl,
  voiceLiveUrl,
  workReplyFrame,
} from "./wire.ts";

const CALL_CREATE_TIMEOUT_MS = 10_000;
const SESSION_START_TIMEOUT_MS = 8_000;
const PEER_CONNECT_TIMEOUT_MS = 10_000;
const NORMAL_CLOSURE = 1000;

export const VOICE_REFUSED = "Codex refused voice for this sign-in.";
const CALL_LOST = "The Codex voice call closed.";
const MEDIA_LOST = "The voice connection was lost.";

export interface CodexConversationOptions extends ConversationOpening {
  createPeer?: (dataChannelLabel: string) => VoicePeer;
}

function refused(detail: string): ConversationRefusal {
  return new ConversationRefusal(`${VOICE_REFUSED} ${detail}`);
}

async function identityFor(
  options: CodexConversationOptions,
  signIn: SessionSignIn,
): Promise<VoiceCallIdentity> {
  const auth = await currentRequestAuth(signIn);
  if (auth.kind === "api_key") throw refused(chatgptOnlyRefusal("A spoken conversation"));
  const { tokens } = auth;
  if (!tokens.accountId) throw refused("The sign-in names no ChatGPT account.");
  return {
    accessToken: tokens.accessToken,
    accountId: tokens.accountId,
    threadId: getSessionState(options.sessionId).threadId,
    voiceSessionId: uuidv4(),
    projectFolder: options.projectFolder,
    language: options.language,
    model: options.model,
    effort: options.effort,
  };
}

async function createCall(
  identity: VoiceCallIdentity,
  offer: string,
  voice: string | undefined,
  signal: AbortSignal,
  signIn: SessionSignIn,
): Promise<{ callId: string; answer: string }> {
  const account = signInQuotaAccount("codex", signIn);
  const response = await fetch(voiceCallsUrl(), {
    ...signInConnectionInit("codex", signIn),
    method: "POST",
    headers: callCreateHeaders(identity),
    body: callCreateBody(identity, offer, voice),
    signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_CREATE_TIMEOUT_MS)]),
  });
  const usage = parseCodexUsageHeaders(response.headers);
  if (usage) applyCodexQuotaWarning(usage, account);
  const answer = await response.text();
  if (response.status !== 201) throw refused(refusalDetail(response.status, answer));
  const callId = callIdFromLocation(response.headers.get("location"));
  if (callId === null || !isSessionDescription(answer)) {
    throw refused("The call was accepted without a call to join.");
  }
  return { callId, answer };
}

function openLiveSocket(
  identity: VoiceCallIdentity,
  callId: string,
  reader: LiveFrameReader,
  listener: CallListener,
  signal: AbortSignal,
): Promise<WsClient> {
  const url = voiceLiveUrl(callId);
  const socket = new WsClient(url, {
    headers: liveSocketHeaders(identity, url),
    handshakeTimeout: SESSION_START_TIMEOUT_MS,
    perMessageDeflate: false,
    ...socketProxyOptions(),
  });
  return new Promise((resolve, reject) => {
    let started = false;
    const timer = setTimeout(
      () => fail(refused("The voice session did not start.")),
      SESSION_START_TIMEOUT_MS,
    );
    const fail = (error: Error): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.terminate();
      reject(error);
    };
    const onAbort = (): void => fail(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return;
      const frame = reader.read(String(data));
      if (frame.kind === "started" && !started) {
        started = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(socket);
      } else if (frame.kind === "signal" && started) {
        listener.onSignal(frame.signal);
      }
    });
    socket.on("close", () => {
      if (started) listener.onClosed(CALL_LOST);
      else fail(refused("The live socket was closed before the session started."));
    });
    socket.on("error", (error: Error) => {
      if (started) return;
      fail(refused(`The live socket was refused (${error.message}).`));
    });
  });
}

class CodexCall implements ConversationCall {
  private closed = false;

  constructor(
    private readonly socket: WsClient,
    private readonly peer: VoicePeer,
  ) {}

  sendAudio(frame: Uint8Array): void {
    if (!this.closed) this.peer.sendAudio(frame);
  }

  answerWork(requestId: string, reply: WorkReply): void {
    this.send(workReplyFrame(requestId, reply));
  }

  reportSession(news: SessionNews): void {
    if (news.kind === "answer" && !news.failed && news.text.trim()) {
      this.send(sessionAnswerFrame(news.text));
    }
  }

  private send(frame: string | null): void {
    if (frame !== null && !this.closed && this.socket.readyState === WsClient.OPEN) {
      this.socket.send(frame);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.socket.removeAllListeners("close");
    this.socket.close(NORMAL_CLOSURE);
    await this.peer.close().catch(() => {});
  }
}

/**
 * A spoken conversation on the session's Codex thread: call create with an Opus offer, the
 * peer connection for audio both ways, and the live socket for turns, transcripts, work
 * requests and their replies. A refusal at any step ends the attempt; nothing retries.
 */
export function codexConversationProvider(options: CodexConversationOptions): ConversationProvider {
  return {
    label: "Codex",
    outgoing: { encoding: "opus" },
    async open(listener, signal) {
      const signIn = resolveSessionSignIn(
        {
          sessionId: options.sessionId,
          ...(options.signInOverride ? { signInOverride: options.signInOverride } : {}),
        },
        "codex",
      );
      const identity = await identityFor(options, signIn);
      const peer = (options.createPeer ?? defaultPeer)(VOICE_DATA_CHANNEL_LABEL);
      let socket: WsClient | null = null;
      try {
        const { callId, answer } = await createCall(
          identity,
          await peer.createOffer(),
          options.voice,
          signal,
          signIn,
        );
        peer.onAudio((packet) => listener.onAudio({ encoding: "opus", packet }));
        const media = peer
          .applyAnswer(answer)
          .then(() => peer.connected(PEER_CONNECT_TIMEOUT_MS))
          .then(() => null, errorMessage);
        socket = await openLiveSocket(identity, callId, new LiveFrameReader(), listener, signal);
        const mediaFailure = await media;
        if (mediaFailure !== null)
          throw refused(`The audio connection did not open (${mediaFailure}).`);
        peer.onEnded(() => listener.onClosed(MEDIA_LOST));
        return new CodexCall(socket, peer);
      } catch (error) {
        socket?.removeAllListeners("close");
        socket?.terminate();
        await peer.close().catch(() => {});
        throw error;
      }
    },
  };
}

function defaultPeer(dataChannelLabel: string): VoicePeer {
  return createVoicePeer({ dataChannelLabel });
}
