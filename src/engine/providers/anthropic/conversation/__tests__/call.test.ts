import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { CLAUDE_CODE_VERSION } from "@/engine/contract/wire-version.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import {
  type CallListener,
  type CallSignal,
  type ConversationEvent,
  ConversationRefusal,
  type IncomingAudio,
} from "@/engine/voice/conversation/contract.ts";
import { startConversation } from "@/engine/voice/conversation/conversation.ts";
import type { AudioPacket } from "@/engine/voice/conversation/format.ts";
import { createVoicePeer, type VoicePeer } from "@/engine/voice/conversation/peer.ts";
import { sessionHistory } from "@/engine/voice/conversation-history.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveAnthropicSignIn } from "@/kernel/storage/credentials.ts";
import { REFRESH_SCOPES, VOICE_SCOPE } from "../../_infra/fingerprint.ts";
import {
  AGENT_PEER_FEATURES,
  AGENT_PEER_NAME,
  AGENT_PEER_PROTOCOL,
  type AgentPeerTimers,
  LIVENESS_GRACE_MS,
  OPENING_AGENT_NOTE,
  type PeerTimerName,
  PING_TIMEOUT_MS,
} from "../agent-peer.ts";
import { anthropicConversationProvider, VOICE_NOT_GRANTED, VOICE_REFUSED } from "../call.ts";

const LOOPBACK = "127.0.0.1";
const ORG_ID = "00000000-0000-4000-8000-000000000000";
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const ACCESS_TOKEN = "placeholder-oauth-token";
const FAKE_OFFER_SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=end-of-candidates\r\n";
const FAKE_ANSWER_SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=setup:passive\r\n";

type Frame = Record<string, unknown>;

interface RecordedUpgrade {
  path: string;
  headers: Array<[string, string]>;
}

interface FakeServerOptions {
  upgradeStatus?: number;
  agentPath?: string;
  welcomeFeatures?: readonly string[];
  autoHandshake?: boolean;
  ackPings?: boolean;
}

class FakeVoicePeer implements VoicePeer {
  offerCount = 0;
  appliedAnswers: string[] = [];
  sentAudio: Uint8Array[] = [];
  closed = false;
  private readonly audioListeners = new Set<(packet: AudioPacket) => void>();
  private readonly textListeners = new Set<(text: string) => void>();
  private readonly endedListeners = new Set<() => void>();

  async createOffer(): Promise<string> {
    this.offerCount += 1;
    return FAKE_OFFER_SDP;
  }

  async applyAnswer(sdp: string): Promise<void> {
    this.appliedAnswers.push(sdp);
  }

  async connected(_timeoutMilliseconds: number): Promise<void> {}

  sendAudio(packet: Uint8Array): void {
    this.sentAudio.push(packet);
  }

  onAudio(listener: (packet: AudioPacket) => void): () => void {
    this.audioListeners.add(listener);
    return () => this.audioListeners.delete(listener);
  }

  onText(listener: (text: string) => void): () => void {
    this.textListeners.add(listener);
    return () => this.textListeners.delete(listener);
  }

  onEnded(listener: () => void): () => void {
    this.endedListeners.add(listener);
    return () => this.endedListeners.delete(listener);
  }

  emitAudio(packet: AudioPacket): void {
    for (const listener of this.audioListeners) listener(packet);
  }

  emitEnded(): void {
    for (const listener of this.endedListeners) listener();
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeAnthropicVoiceServer {
  upgrades: RecordedUpgrade[] = [];
  clientFrames: Frame[] = [];
  socketClosed = false;
  private options: FakeServerOptions = {};
  private socket: ServerWebSocket<undefined> | null = null;
  private readonly server: Server<undefined>;

  constructor() {
    this.server = Bun.serve<undefined>({
      hostname: LOOPBACK,
      port: 0,
      fetch: (request, server) => this.handleUpgrade(request, server),
      websocket: {
        open: (socket) => {
          this.socket = socket;
          const agentPath = this.options.agentPath ?? "local";
          this.sendFrame({
            type: "session_server_initialized",
            data: {
              session_id: "sess-placeholder-001",
              protocol: "2.1",
              media: "webrtc",
              agent_path: agentPath,
              input_end_ahead_of_typed: true,
              repeats_client_message_id: true,
            },
          });
          if (agentPath !== "none") {
            this.sendFrame({
              type: "agent_peer",
              data: { type: "agent_peer.state", state: "waiting" },
            });
            this.sendFrame({
              type: "agent_chat_read",
              read_id: 1,
              limit: 1,
              max_bytes: 262_144,
            });
          }
        },
        message: (_socket, message) => {
          const frame = JSON.parse(String(message)) as Frame;
          this.clientFrames.push(frame);
          this.react(frame);
        },
        close: () => {
          this.socketClosed = true;
        },
      },
    });
  }

  devtoolsConfig(directory: string): string {
    const path = join(directory, "devtools.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: {
          anthropic: {
            voiceCall: `ws://${LOOPBACK}:${this.server.port}/api/ws/voice/webrtc/app/organizations/`,
          },
        },
      }),
    );
    return path;
  }

  reset(options: FakeServerOptions = {}): void {
    this.options = options;
    this.upgrades = [];
    this.clientFrames = [];
    this.socket = null;
    this.socketClosed = false;
  }

  sendFrame(frame: Frame): void {
    this.socket?.send(JSON.stringify(frame));
  }

  hangUp(): void {
    this.socket?.close(1000);
  }

  stop(): void {
    this.server.stop(true);
  }

  private react(frame: Frame): void {
    if (this.options.autoHandshake === false) return;
    if (frame.type === "agent_peer" && typeof frame.data === "object" && frame.data !== null) {
      const inner = frame.data as Frame;
      if (inner.type === "agent.hello") {
        this.sendFrame({
          type: "agent_peer",
          data: {
            type: "agent.welcome",
            session_id: "sess-placeholder-001",
            protocol: AGENT_PEER_PROTOCOL,
            liveness_s: 30,
            up_to_seq: 0,
            features: [
              ...(this.options.welcomeFeatures ?? [
                "news",
                "written",
                "written_earlier",
                "written_talk",
                "written_earlier_more",
                "activity",
                "halt",
              ]),
            ],
          },
        });
        this.sendFrame({
          type: "agent_peer",
          data: { type: "agent_peer.state", state: "connected" },
        });
      } else if (typeof inner.seq === "number") {
        if (inner.type === "agent.ping" && this.options.ackPings === false) return;
        this.sendFrame({
          type: "agent_peer",
          data: { type: "agent.ack", up_to_seq: inner.seq },
        });
      }
    } else if (frame.type === "media_offer") {
      this.sendFrame({
        type: "media_answer",
        data: { sdp: FAKE_ANSWER_SDP },
      });
    }
  }

  private handleUpgrade(request: Request, server: Server<undefined>): Response | undefined {
    const url = new URL(request.url);
    this.upgrades.push({
      path: `${url.pathname}${url.search}`,
      headers: [...request.headers.entries()],
    });
    const status = this.options.upgradeStatus ?? 101;
    if (status !== 101) return new Response("refused", { status });
    return server.upgrade(request) ? undefined : new Response("not a websocket", { status: 400 });
  }
}

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

function headerValue(headers: Array<[string, string]>, name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

const server = new FakeAnthropicVoiceServer();
const tempRoot = mkdtempSync(join(tmpdir(), "anthropic-voice-call-"));
const originalDevtools = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
const originalApiKey = process.env.ANTHROPIC_API_KEY;
const originalOthersideApiKey = process.env.OTHERSIDE_ANTHROPIC_API_KEY;
const originalBedrock = process.env.OTHERSIDE_USE_BEDROCK;

process.env.OTHERSIDE_DEVTOOLS_CONFIG = server.devtoolsConfig(tempRoot);
resetDevtoolsForTest();

afterAll(() => {
  server.stop();
  if (originalDevtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = originalDevtools;
  if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalApiKey;
  if (originalOthersideApiKey === undefined) delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
  else process.env.OTHERSIDE_ANTHROPIC_API_KEY = originalOthersideApiKey;
  if (originalBedrock === undefined) delete process.env.OTHERSIDE_USE_BEDROCK;
  else process.env.OTHERSIDE_USE_BEDROCK = originalBedrock;
  resetDevtoolsForTest();
  removeScratch(tempRoot);
});

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
  delete process.env.OTHERSIDE_USE_BEDROCK;
  server.reset();
  await saveAnthropicSignIn({
    lane: "oauth",
    credential: {
      accessToken: ACCESS_TOKEN,
      refreshToken: "placeholder-refresh",
      expiresAt: Date.now() + 3_600_000,
      organizationUuid: ORG_ID,
      scopes: [VOICE_SCOPE],
    },
  });
});

afterEach(() => {
  server.reset();
});

function createListener(playbackDrained?: () => Promise<void>): {
  listener: CallListener;
  signals: CallSignal[];
  audio: IncomingAudio[];
  closedReasons: string[];
} {
  const signals: CallSignal[] = [];
  const audio: IncomingAudio[] = [];
  const closedReasons: string[] = [];
  return {
    signals,
    audio,
    closedReasons,
    listener: {
      onAudio: (packet) => audio.push(packet),
      onSignal: (signal) => signals.push(signal),
      onClosed: (reason) => closedReasons.push(reason),
      ...(playbackDrained ? { playbackDrained } : {}),
    },
  };
}

describe("Anthropic spoken conversation call against a local 127.0.0.1 WebSocket server", () => {
  it("replays a complete call and checks every client frame in order, fields and seq", async () => {
    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => fakePeer,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });

    expect(provider.label).toBe("Claude");
    expect(provider.outgoing).toEqual({ encoding: "opus" });
    expect(provider.reportsInterruptions).toBe(true);

    const { listener, signals, audio, closedReasons } = createListener();
    const call = await provider.open(listener, new AbortController().signal);

    expect(server.upgrades).toHaveLength(1);
    const upgrade = server.upgrades[0];
    expect(upgrade?.path).toBe(
      `/api/ws/voice/webrtc/app/organizations/${ORG_ID}/agent_chat` +
        "?capabilities=webrtc_media%2Cagent_peer%2Cagent_chat_store%2Cagent_chat_marks" +
        "&agent_path=local" +
        "&agent_chat=code-local" +
        `&agent_subject=${SESSION_ID}` +
        "&connect_reason=initial" +
        "&client_platform=claude_code_cli" +
        "&entry_source=code_composer" +
        "&timezone=Etc%2FUTC",
    );
    const upgradeHeaders = upgrade?.headers ?? [];
    expect(headerValue(upgradeHeaders, "authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headerValue(upgradeHeaders, "user-agent")).toBe(
      `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
    );
    expect(headerValue(upgradeHeaders, "anthropic-client-platform")).toBe("claude_code_cli");
    expect(headerValue(upgradeHeaders, "x-app")).toBe("cli");
    expect(headerValue(upgradeHeaders, "sec-websocket-extensions")).toContain("permessage-deflate");

    expect(fakePeer.offerCount).toBe(1);
    expect(fakePeer.appliedAnswers).toEqual([FAKE_ANSWER_SDP]);

    expect(server.clientFrames).toEqual([
      {
        type: "agent_peer",
        data: {
          type: "agent.hello",
          protocol: AGENT_PEER_PROTOCOL,
          name: AGENT_PEER_NAME,
          features: [...AGENT_PEER_FEATURES],
          up_to_seq: 0,
        },
      },
      {
        type: "agent_chat_rows",
        data: { read_id: 1, outcome: "read", rows: [] },
      },
      {
        type: "agent_peer",
        data: {
          type: "agent.message",
          seq: 1,
          text: OPENING_AGENT_NOTE,
          delivery: "silent",
        },
      },
      {
        type: "media_offer",
        data: { sdp: FAKE_OFFER_SDP },
      },
    ]);

    call.sendAudio(new Uint8Array([1, 2, 3]));
    expect(fakePeer.sentAudio).toEqual([new Uint8Array([1, 2, 3])]);
    fakePeer.emitAudio({ sequence: 7, payload: new Uint8Array([9, 8]) });
    expect(audio).toEqual([
      { encoding: "opus", packet: { sequence: 7, payload: new Uint8Array([9, 8]) } },
    ]);

    server.clientFrames.length = 0;

    // Turn 1: user speaks, model streams and is interrupted before playback completes.
    server.sendFrame({ type: "transcription_start" });
    server.sendFrame({ type: "transcript_interim", text: "hi", utterance_seq: 0 });
    server.sendFrame({ type: "transcript_interim", text: "hi there", utterance_seq: 1 });
    server.sendFrame({
      type: "agent_chat_line",
      data: { message_uuid: "msg-u1", speaker: "user", text: "hi there" },
    });
    server.sendFrame({
      type: "message_sse",
      event: {
        type: "message_start",
        data: { type: "message_start", message: { uuid: "msg-a1", id: "msg-a1" } },
      },
    });
    server.sendFrame({
      type: "message_sse",
      event: {
        type: "content_block_delta",
        data: { index: 0, delta: { type: "text_delta", text: "Hello " } },
      },
    });
    server.sendFrame({
      type: "message_sse",
      event: {
        type: "content_block_delta",
        data: { index: 0, delta: { type: "text_delta", text: "back!" } },
      },
    });
    server.sendFrame({
      type: "agent_chat_line",
      data: { message_uuid: "msg-a1", speaker: "assistant", text: "Hello back!" },
    });
    // The user's line arrives a second time: it is told as already taken and not heard again.
    server.sendFrame({
      type: "agent_chat_line",
      data: { message_uuid: "msg-u1", speaker: "user", text: "hi there" },
    });
    server.sendFrame({ type: "playback_start", turn_id: "msg-a1", kind: "reply" });
    server.sendFrame({ type: "server_interrupt" });
    server.sendFrame({ type: "playback_stop" });

    await waitUntil(() => server.clientFrames.length >= 3, "chat line results for turn 1");
    expect(server.clientFrames).toEqual([
      { type: "agent_chat_line_result", data: { message_uuid: "msg-u1", outcome: "taken" } },
      { type: "agent_chat_line_result", data: { message_uuid: "msg-a1", outcome: "taken" } },
      { type: "agent_chat_line_result", data: { message_uuid: "msg-u1", outcome: "already" } },
    ]);
    expect(signals).toEqual([
      { kind: "speech", speaker: "user", turnId: "user-1", text: "hi", final: false },
      { kind: "speech", speaker: "user", turnId: "user-1", text: "hi there", final: false },
      {
        kind: "speech",
        speaker: "user",
        turnId: "user-1",
        text: "hi there",
        final: true,
        lineId: "msg-u1",
      },
      { kind: "speech", speaker: "model", turnId: "msg-a1", text: "Hello ", final: false },
      { kind: "speech", speaker: "model", turnId: "msg-a1", text: "Hello back!", final: false },
      { kind: "speech", speaker: "model", turnId: "msg-a1", text: "Hello back!", final: true },
      { kind: "interrupted" },
    ]);

    server.clientFrames.length = 0;
    signals.length = 0;

    // Turn 2: delegated work, completed playback, task replies, session news, halt, and usage limit.
    server.sendFrame({
      type: "agent_chat_line",
      data: { message_uuid: "msg-u2", speaker: "user", text: "run tests" },
    });
    server.sendFrame({ type: "playback_start", turn_id: "msg-a2", kind: "reply" });
    server.sendFrame({
      type: "agent_peer",
      data: { type: "agent.task", seq: 1, task_id: "t1", text: "run tests" },
    });
    server.sendFrame({ type: "playback_end", turn_id: "msg-a2", kind: "reply" });
    server.sendFrame({
      type: "agent_chat_line",
      data: { message_uuid: "msg-a2", speaker: "assistant", text: "On it." },
    });

    await waitUntil(() => server.clientFrames.length >= 5, "turn 2 client frames including ack");
    expect(server.clientFrames).toEqual([
      { type: "agent_chat_line_result", data: { message_uuid: "msg-u2", outcome: "taken" } },
      { type: "agent_peer", data: { type: "agent.accepted", seq: 2, task_id: "t1" } },
      { type: "playback_complete" },
      { type: "agent_chat_line_result", data: { message_uuid: "msg-a2", outcome: "taken" } },
      { type: "agent_peer", data: { type: "agent.ack", up_to_seq: 1 } },
    ]);
    expect(signals).toContainEqual({ kind: "work", request: { id: "t1", text: "run tests" } });

    server.clientFrames.length = 0;

    call.answerWork("t1", { kind: "progress", text: "Approval needed on screen." });
    call.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "call-1", name: "Bash", input: {}, title: "Bash", done: false },
    });
    call.answerWork("t1", { kind: "final", text: "All tests passed." });
    call.reportSession?.({ kind: "message", text: "Check lint" });
    call.reportSession?.({ kind: "answer", text: "Lint is clean." });
    call.reportSession?.({ kind: "activity", running: true });

    server.sendFrame({ type: "agent_peer", data: { type: "agent.halt", seq: 2 } });
    server.sendFrame({
      type: "message_sse",
      event: {
        type: "message_limit",
        data: { message_limit: { type: "reached", reset_seconds: 120 } },
      },
    });

    await waitUntil(
      () => server.clientFrames.length >= 7,
      "work replies, session news, halt and ack",
    );
    expect(server.clientFrames).toEqual([
      {
        type: "agent_peer",
        data: {
          type: "agent.message",
          seq: 3,
          task_id: "t1",
          text: "Approval needed on screen.",
          delivery: "fyi",
          priority: "next",
        },
      },
      {
        type: "agent_peer",
        data: {
          type: "agent.result",
          seq: 4,
          task_id: "t1",
          outcome: "done",
          text: "All tests passed.",
          used_tools: true,
        },
      },
      {
        type: "agent_peer",
        data: {
          type: "agent.written",
          seq: 5,
          message_id: "written-1",
          by: "user",
          text: "Check lint",
        },
      },
      {
        type: "agent_peer",
        data: {
          type: "agent.written",
          seq: 6,
          message_id: "written-2",
          by: "agent",
          text: "Lint is clean.",
          answers: "written-1",
        },
      },
      {
        type: "agent_peer",
        data: { type: "agent.activity", seq: 7, state: "working" },
      },
      {
        type: "agent_peer",
        data: { type: "agent.halted", seq: 8, ref_seq: 2, outcome: "stopped" },
      },
      {
        type: "agent_peer",
        data: { type: "agent.ack", up_to_seq: 2 },
      },
    ]);
    expect(signals).toContainEqual({ kind: "cancelWork" });
    expect(signals).toContainEqual({
      kind: "usage",
      usage: {
        audioMilliseconds: 0,
        limit: { status: "reached", resetSeconds: 120, reached: true },
      },
    });

    server.clientFrames.length = 0;
    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
    expect(server.clientFrames).toEqual([{ type: "close_stream" }]);
    expect(fakePeer.closed).toBe(true);
    expect(closedReasons).toEqual([]);
  });

  it("opens the socket with the call's language, voice and speed, and the same headers", async () => {
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      language: "pt-BR",
      voice: "pt-BR-suave",
      playbackSpeed: 1.25,
      createPeer: () => new FakeVoicePeer(),
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });

    const { listener } = createListener();
    const call = await provider.open(listener, new AbortController().signal);

    const upgrade = server.upgrades[0];
    expect(
      upgrade?.path.endsWith("&timezone=Etc%2FUTC&language=pt-BR&voice=pt-BR-suave&tts_speed=1.25"),
    ).toBe(true);
    expect(headerValue(upgrade?.headers ?? [], "anthropic-client-platform")).toBe(
      "claude_code_cli",
    );
    expect(headerValue(upgrade?.headers ?? [], "x-app")).toBe("cli");

    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
  });

  it("sends periodic keep_alive and clock_sync_ping frames while open", async () => {
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => new FakeVoicePeer(),
      timings: { keepAliveMs: 30, clockSyncMs: 40 },
    });

    const { listener } = createListener();
    const call = await provider.open(listener, new AbortController().signal);

    await waitUntil(
      () =>
        server.clientFrames.some((frame) => frame.type === "keep_alive") &&
        server.clientFrames.some((frame) => frame.type === "clock_sync_ping"),
      "keep_alive and clock_sync_ping frames",
    );

    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
  });

  it("refuses API key sign-ins and OAuth sign-ins without an organization", async () => {
    await saveAnthropicSignIn({
      lane: "api_key",
      credential: { apiKey: "sk-ant-placeholder" },
    });
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      createPeer: () => new FakeVoicePeer(),
    });
    const { listener } = createListener();
    await expect(provider.open(listener, new AbortController().signal)).rejects.toBeInstanceOf(
      ConversationRefusal,
    );
    expect(server.upgrades).toHaveLength(0);

    await saveAnthropicSignIn({
      lane: "oauth",
      credential: {
        accessToken: ACCESS_TOKEN,
        refreshToken: "placeholder-refresh",
        expiresAt: Date.now() + 3_600_000,
        scopes: [VOICE_SCOPE],
      },
    });
    await expect(provider.open(listener, new AbortController().signal)).rejects.toThrow(
      `${VOICE_REFUSED} The sign-in names no organization.`,
    );
    expect(server.upgrades).toHaveLength(0);
  });

  it("asks for the voice scope before connecting and refuses when it is not granted", async () => {
    await saveAnthropicSignIn({
      lane: "oauth",
      credential: {
        accessToken: ACCESS_TOKEN,
        refreshToken: "placeholder-refresh",
        expiresAt: Date.now() + 3_600_000,
        organizationUuid: ORG_ID,
        scopes: ["user:profile", "user:inference"],
      },
    });
    const scopes: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      scopes.push((JSON.parse(String(init?.body)) as { scope: string }).scope);
      return new Response(
        JSON.stringify({
          token_type: "Bearer",
          access_token: "placeholder-renewed",
          refresh_token: "placeholder-renewed-refresh",
          expires_in: 3600,
          scope: REFRESH_SCOPES.join(" "),
          token_uuid: "placeholder",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    try {
      const provider = anthropicConversationProvider({
        sessionId: SESSION_ID,
        projectFolder: "/placeholder/project",
        createPeer: () => new FakeVoicePeer(),
      });
      const { listener } = createListener();
      await expect(provider.open(listener, new AbortController().signal)).rejects.toThrow(
        `${VOICE_REFUSED} ${VOICE_NOT_GRANTED}`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(scopes).toEqual([[...REFRESH_SCOPES, VOICE_SCOPE].join(" ")]);
    expect(server.upgrades).toHaveLength(0);
  });

  it("refuses when session_server_initialized reports agent_path none or upgrade is rejected", async () => {
    server.reset({ agentPath: "none" });
    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      createPeer: () => fakePeer,
    });
    const { listener } = createListener();
    await expect(provider.open(listener, new AbortController().signal)).rejects.toBeInstanceOf(
      ConversationRefusal,
    );
    expect(fakePeer.offerCount).toBe(0);
    expect(fakePeer.closed).toBe(true);

    server.reset({ upgradeStatus: 403 });
    await expect(provider.open(listener, new AbortController().signal)).rejects.toBeInstanceOf(
      ConversationRefusal,
    );
  });

  it("notifies listener when the server closes the socket during an open call", async () => {
    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      createPeer: () => fakePeer,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });
    const { listener, closedReasons } = createListener();
    await provider.open(listener, new AbortController().signal);

    server.hangUp();
    await waitUntil(() => closedReasons.length === 1, "onClosed notification");
    expect(closedReasons[0]).toBe("The Claude voice call closed.");
    expect(fakePeer.closed).toBe(true);
  });

  it("waits for playbackDrained before sending playback_complete and skips it if interrupted or superseded", async () => {
    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => fakePeer,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });

    let releaseDrain: (() => void) | null = null;
    const { listener } = createListener(
      () =>
        new Promise<void>((resolve) => {
          releaseDrain = resolve;
        }),
    );
    const call = await provider.open(listener, new AbortController().signal);
    server.clientFrames.length = 0;

    // Reply 1: playback_end waits until speaker playout finishes.
    server.sendFrame({ type: "playback_start", turn_id: "turn-1", kind: "reply" });
    server.sendFrame({ type: "playback_end", turn_id: "turn-1", kind: "reply" });
    await waitUntil(() => releaseDrain !== null, "playbackDrained called for turn-1");
    await Bun.sleep(20);
    expect(server.clientFrames).toEqual([]);

    const finishFirst = releaseDrain as (() => void) | null;
    releaseDrain = null;
    finishFirst?.();
    await waitUntil(
      () => server.clientFrames.some((frame) => frame.type === "playback_complete"),
      "playback_complete after drain",
    );
    expect(server.clientFrames).toEqual([{ type: "playback_complete" }]);

    // Reply 2: interrupted after playback_end before drain completes -> no playback_complete.
    server.clientFrames.length = 0;
    server.sendFrame({ type: "playback_start", turn_id: "turn-2", kind: "reply" });
    server.sendFrame({ type: "playback_end", turn_id: "turn-2", kind: "reply" });
    await waitUntil(() => releaseDrain !== null, "playbackDrained called for turn-2");
    server.sendFrame({ type: "server_interrupt" });
    await Bun.sleep(20);
    const finishSecond = releaseDrain as (() => void) | null;
    releaseDrain = null;
    finishSecond?.();
    await Bun.sleep(20);
    expect(server.clientFrames).toEqual([]);

    // Reply 3: superseded by a new playback_start before drain -> only reply 4 completes.
    server.sendFrame({ type: "playback_start", turn_id: "turn-3", kind: "reply" });
    server.sendFrame({ type: "playback_end", turn_id: "turn-3", kind: "reply" });
    await waitUntil(() => releaseDrain !== null, "playbackDrained called for turn-3");
    const finishThird = releaseDrain as (() => void) | null;
    releaseDrain = null;
    server.sendFrame({ type: "playback_start", turn_id: "turn-4", kind: "reply" });
    server.sendFrame({ type: "playback_end", turn_id: "turn-4", kind: "reply" });
    await waitUntil(() => releaseDrain !== null, "playbackDrained called for turn-4");
    finishThird?.();
    await Bun.sleep(20);
    expect(server.clientFrames).toEqual([]);

    const finishFourth = releaseDrain as (() => void) | null;
    releaseDrain = null;
    finishFourth?.();
    await waitUntil(
      () => server.clientFrames.some((frame) => frame.type === "playback_complete"),
      "playback_complete for turn-4",
    );
    expect(server.clientFrames).toEqual([{ type: "playback_complete" }]);

    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
  });

  it("measures reply audio bitrate and delivery score for client_metrics on drain and interrupt", async () => {
    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => fakePeer,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });

    let releaseDrain: (() => void) | null = null;
    const { listener } = createListener(
      () =>
        new Promise<void>((resolve) => {
          releaseDrain = resolve;
        }),
    );
    const call = await provider.open(listener, new AbortController().signal);
    server.clientFrames.length = 0;

    // Completed reply: 4 unique 125-byte packets across 16-bit sequence wrap (65534..1) with 1 duplicate -> 50000 bps, score 1.
    server.sendFrame({ type: "playback_start", turn_id: "turn-complete", kind: "reply" });
    await Bun.sleep(10);
    const packet125 = new Uint8Array(125).fill(1);
    fakePeer.emitAudio({ sequence: 65_534, payload: packet125 });
    fakePeer.emitAudio({ sequence: 65_535, payload: packet125 });
    fakePeer.emitAudio({ sequence: 65_535, payload: packet125 });
    fakePeer.emitAudio({ sequence: 0, payload: packet125 });
    fakePeer.emitAudio({ sequence: 1, payload: packet125 });
    server.sendFrame({ type: "playback_end", turn_id: "turn-complete", kind: "reply" });
    await waitUntil(() => releaseDrain !== null, "playbackDrained for turn-complete");
    expect(server.clientFrames).toEqual([]);

    const drainComplete = releaseDrain as (() => void) | null;
    releaseDrain = null;
    drainComplete?.();
    await waitUntil(() => server.clientFrames.length >= 2, "client_metrics then playback_complete");
    expect(server.clientFrames).toEqual([
      {
        type: "client_metrics",
        data: {
          received_audio_reply_bps: 50_000,
          received_audio_reply_score: 1,
          received_audio_reply_turn_id: "turn-complete",
        },
      },
      { type: "playback_complete" },
    ]);

    // Interrupted reply with a missing packet (seq 10, 11, 13, 14 => 4 of 5 = 0.8, 100 bytes => 40000 bps).
    server.clientFrames.length = 0;
    server.sendFrame({ type: "playback_start", turn_id: "turn-cut", kind: "reply" });
    await Bun.sleep(10);
    const packet100 = new Uint8Array(100).fill(2);
    fakePeer.emitAudio({ sequence: 10, payload: packet100 });
    fakePeer.emitAudio({ sequence: 11, payload: packet100 });
    fakePeer.emitAudio({ sequence: 13, payload: packet100 });
    fakePeer.emitAudio({ sequence: 14, payload: packet100 });
    server.sendFrame({ type: "server_interrupt" });
    server.sendFrame({ type: "playback_stop" });

    await waitUntil(() => server.clientFrames.length >= 1, "client_metrics on interrupt");
    await Bun.sleep(20);
    expect(server.clientFrames).toEqual([
      {
        type: "client_metrics",
        data: {
          received_audio_reply_bps: 40_000,
          received_audio_reply_score: 0.8,
          received_audio_reply_turn_id: "turn-cut",
        },
      },
    ]);

    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
  });

  it("emits earlier history with age_s derived from session record timestamps", async () => {
    const wallMs = Date.parse("2030-01-01T12:05:00.000Z");
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2030-01-01T12:03:00.000Z",
        content: "Summarize the build.",
      },
      {
        type: "assistant_message",
        ts: "2030-01-01T12:04:15.500Z",
        content: "All packages compile.",
      },
      {
        type: "user_message",
        ts: "not-a-timestamp",
        content: "No timestamp row.",
      },
    ];
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => new FakeVoicePeer(),
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
      history: () => sessionHistory(records),
      now: () => wallMs,
    });

    const { listener } = createListener();
    const call = await provider.open(listener, new AbortController().signal);

    const written = server.clientFrames
      .filter((frame) => frame.type === "agent_peer")
      .map((frame) => frame.data as Frame)
      .filter((data) => data.type === "agent.written");

    expect(written).toEqual([
      {
        type: "agent.written",
        seq: 2,
        message_id: "earlier-1",
        by: "user",
        text: "Summarize the build.",
        earlier: { n: 1, of: 3, age_s: 120 },
      },
      {
        type: "agent.written",
        seq: 3,
        message_id: "earlier-2",
        by: "agent",
        text: "All packages compile.",
        answers: "earlier-1",
        earlier: { n: 2, of: 3, age_s: 44 },
      },
      {
        type: "agent.written",
        seq: 4,
        message_id: "earlier-3",
        by: "user",
        text: "No timestamp row.",
        earlier: { n: 3, of: 3 },
      },
    ]);

    await call.close();
    await waitUntil(() => server.socketClosed, "socket closing");
  });

  it("sends agent.ping on stale write intervals and closes the call if unanswered", async () => {
    server.reset({ ackPings: false });
    const scheduled = new Map<PeerTimerName, { at: number; run: () => void }>();
    let monotonic = 0;
    let wall = 1_700_000_000_000;
    const timers: AgentPeerTimers = {
      wallNow: () => wall,
      monotonicNow: () => monotonic,
      schedule(name, delayMs, run) {
        scheduled.set(name, { at: monotonic + delayMs, run });
      },
      cancel(name) {
        scheduled.delete(name);
      },
      has: (name) => scheduled.has(name),
    };
    const advance = (ms: number): void => {
      const target = monotonic + ms;
      while (true) {
        let nextName: PeerTimerName | null = null;
        let nextAt = Infinity;
        for (const [name, entry] of scheduled) {
          if (entry.at <= target && entry.at < nextAt) {
            nextAt = entry.at;
            nextName = name;
          }
        }
        if (nextName === null) break;
        const entry = scheduled.get(nextName);
        scheduled.delete(nextName);
        const delta = nextAt - monotonic;
        monotonic = nextAt;
        wall += delta;
        entry?.run();
      }
      const remaining = target - monotonic;
      monotonic = target;
      wall += remaining;
    };

    const fakePeer = new FakeVoicePeer();
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => fakePeer,
      createPeerTimers: () => timers,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });

    const { listener, closedReasons } = createListener();
    await provider.open(listener, new AbortController().signal);
    server.clientFrames.length = 0;

    // Jump wall clock past liveness (30s) + grace (5s), then fire peerKeepalive (15s).
    wall += 30_000 + LIVENESS_GRACE_MS + 1;
    advance(15_000);
    await waitUntil(() => server.clientFrames.length >= 1, "agent.ping frame");
    expect(server.clientFrames).toEqual([
      { type: "agent_peer", data: { type: "agent.ping", seq: 2 } },
    ]);

    // Unanswered ping closes the call after PING_TIMEOUT_MS (3s).
    advance(PING_TIMEOUT_MS - 1);
    expect(closedReasons).toEqual([]);
    advance(1);
    expect(closedReasons).toEqual(["The Claude voice agent channel closed."]);
    expect(fakePeer.closed).toBe(true);
  });

  it("creates an audio-only offer without a data channel when dataChannelLabel is omitted", async () => {
    const peer = createVoicePeer({ hostAddress: LOOPBACK });
    try {
      const offer = await peer.createOffer();
      expect(offer).toContain("m=audio ");
      expect(offer).not.toContain("m=application ");
    } finally {
      await peer.close();
    }
  });

  async function startLiveAnthropicCall() {
    const fakePeer = new FakeVoicePeer();
    const component = new FakeAudioComponent();
    const events: ConversationEvent[] = [];
    const provider = anthropicConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      timezone: "Etc/UTC",
      createPeer: () => fakePeer,
      timings: { keepAliveMs: 60_000, clockSyncMs: 60_000 },
    });
    const conversation = startConversation({
      component,
      provider,
      delegate: { run: async () => {} },
      onEvent: (event) => events.push(event),
    });
    await waitUntil(() => conversation.state() === "listening", "call reaches listening");
    const opusPacket = (sequence: number): AudioPacket => ({
      sequence,
      payload: new Uint8Array(Float32Array.from(tone(48_000, 20)).buffer),
    });
    return { fakePeer, component, events, conversation, opusPacket };
  }

  it("(a) returns to listening on server playback_stop without server_interrupt", async () => {
    const { fakePeer, component, conversation, opusPacket } = await startLiveAnthropicCall();
    try {
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-a", id: "msg-a" } },
        },
      });
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "content_block_delta",
          data: { index: 0, delta: { type: "text_delta", text: "Hello there." } },
        },
      });
      server.sendFrame({ type: "playback_start", turn_id: "msg-a", kind: "reply" });
      await waitUntil(() => conversation.state() === "thinking", "turn starts thinking");
      for (let seq = 0; seq < 5; seq += 1) fakePeer.emitAudio(opusPacket(seq));
      await waitUntil(() => conversation.state() === "speaking", "turn enters speaking");

      server.sendFrame({ type: "playback_stop" });
      await waitUntil(
        () => conversation.state() === "listening" && component.io.queuedSamples() === 0,
        "playback_stop ends speaking",
        500,
      );
      expect(conversation.state()).toBe("listening");
    } finally {
      await conversation.stop();
    }
  });

  it("returns to listening when the voice service reports a passing error mid-reply", async () => {
    const { conversation } = await startLiveAnthropicCall();
    try {
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-t", id: "msg-t" } },
        },
      });
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "content_block_delta",
          data: { index: 0, delta: { type: "text_delta", text: "Let me think." } },
        },
      });
      await waitUntil(() => conversation.state() === "thinking", "turn starts thinking");
      server.sendFrame({ type: "error", data: { type: "error_temporary", message: "Try again." } });
      await waitUntil(() => conversation.state() === "listening", "the error returns to listening");
      expect(conversation.state()).toBe("listening");
    } finally {
      await conversation.stop();
    }
  });

  it("(b) returns to listening after playback_end drains even when assistant agent_chat_line never arrives", async () => {
    const { fakePeer, component, conversation, opusPacket } = await startLiveAnthropicCall();
    try {
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-b", id: "msg-b" } },
        },
      });
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "content_block_delta",
          data: { index: 0, delta: { type: "text_delta", text: "Spoken without final line." } },
        },
      });
      server.sendFrame({ type: "playback_start", turn_id: "msg-b", kind: "reply" });
      await waitUntil(() => conversation.state() === "thinking", "turn starts thinking");
      for (let seq = 0; seq < 5; seq += 1) fakePeer.emitAudio(opusPacket(seq));
      await waitUntil(() => conversation.state() === "speaking", "turn enters speaking");

      server.sendFrame({ type: "playback_end", turn_id: "msg-b", kind: "reply" });
      await Bun.sleep(20);
      component.io.drain();

      await waitUntil(
        () =>
          server.clientFrames.some((frame) => frame.type === "playback_complete") &&
          conversation.state() === "listening",
        "playback_end drains and returns to listening",
        500,
      );
      expect(conversation.state()).toBe("listening");
    } finally {
      await conversation.stop();
    }
  });

  it("(c) does not stay stuck speaking when a new message_start replaces an unfinalized turn", async () => {
    const { fakePeer, component, conversation, opusPacket } = await startLiveAnthropicCall();
    try {
      // Turn 1: text delta + audio, never gets agent_chat_line.
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-c1", id: "msg-c1" } },
        },
      });
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "content_block_delta",
          data: { index: 0, delta: { type: "text_delta", text: "First turn." } },
        },
      });
      server.sendFrame({ type: "playback_start", turn_id: "msg-c1", kind: "reply" });
      await waitUntil(() => conversation.state() === "thinking", "turn 1 thinking");
      for (let seq = 0; seq < 5; seq += 1) fakePeer.emitAudio(opusPacket(seq));
      await waitUntil(() => conversation.state() === "speaking", "turn 1 speaking");
      component.io.drain();
      await Bun.sleep(50);

      // Turn 2: new message_start with no deltas and no agent_chat_line closes turn 1.
      server.sendFrame({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-c2", id: "msg-c2" } },
        },
      });

      await waitUntil(
        () => conversation.state() === "listening",
        "state returns to listening after turn 2 replaces unfinalized turn 1",
        500,
      );
      expect(conversation.state()).toBe("listening");
    } finally {
      await conversation.stop();
    }
  });

  it("(d) returns to listening when short reply audio (< 100ms playout hold) arrives after assistant agent_chat_line", async () => {
    const { fakePeer, component, conversation, opusPacket } = await startLiveAnthropicCall();
    try {
      server.sendFrame({
        type: "agent_chat_line",
        data: { message_uuid: "msg-d", speaker: "assistant", text: "Ok." },
      });
      server.sendFrame({ type: "playback_start", turn_id: "msg-d", kind: "reply" });
      await Bun.sleep(20);
      // Only 2 packets (40ms < 100ms PLAYOUT_START_MILLISECONDS), so jitter buffer holds them until JITTER_DRAIN_MILLISECONDS.
      fakePeer.emitAudio(opusPacket(0));
      fakePeer.emitAudio(opusPacket(1));
      expect(component.io.queuedSamples()).toBe(0);
      expect(conversation.state()).toBe("listening");
      server.sendFrame({ type: "playback_end", turn_id: "msg-d", kind: "reply" });

      // Wait for jitter drain timer (120ms) to flush into speaker, then drain speaker.
      await waitUntil(
        () => component.io.queuedSamples() > 0,
        "jitter buffer drains to speaker",
        500,
      );
      expect(conversation.state()).toBe("speaking");
      component.io.drain();

      await waitUntil(
        () => conversation.state() === "listening",
        "short late audio drains and returns to listening",
        500,
      );
      expect(conversation.state()).toBe("listening");
    } finally {
      await conversation.stop();
    }
  });
});
