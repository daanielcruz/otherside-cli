import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from "werift";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import { CALL_ID } from "./capture-script.ts";

const LOOPBACK = "127.0.0.1";
const CALLS_PATH = "/backend-api/wham/realtime/calls";
const LIVE_PATH = "/v1/live/";
const TOKEN_PATH = "/oauth/token";

type Frame = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body: string;
}

export interface FakeVoiceOptions {
  /** Status for call create; 201 answers with the call. */
  callStatus?: number;
  /** Status for the live socket upgrade; 101 upgrades. */
  upgradeStatus?: number;
  /** False keeps the upgraded socket silent: no `session.started`. */
  startSession?: boolean;
}

function placeholderJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.placeholder-signature`;
}

export const PLACEHOLDER_ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
export const REFRESHED_ACCESS_TOKEN = placeholderJwt({
  exp: Math.floor(Date.now() / 1000) + 3_600,
  purpose: "refreshed-placeholder",
});

/** The usage headers a created call carries, with placeholder figures. */
const USAGE_HEADERS: Record<string, string> = {
  "x-codex-plan-type": "plus",
  "x-codex-primary-used-percent": "10",
  "x-codex-primary-window-minutes": "10080",
  "x-codex-primary-reset-after-seconds": "3600",
  "x-codex-secondary-used-percent": "0",
  "x-codex-secondary-window-minutes": "0",
};

/** The remote media side: answers the offer from loopback and speaks 20 ms packets on request. */
class AnsweringPeer {
  readonly connection = new RTCPeerConnection({
    codecs: { audio: [useOPUS()] },
    iceServers: [],
    bundlePolicy: "max-bundle",
    iceUseIpv4: false,
    iceUseIpv6: false,
    iceAdditionalHostAddresses: [LOOPBACK],
    iceInterfaceAddresses: { udp4: LOOPBACK },
  });
  received = 0;
  private sequence = 0;

  async answer(offer: string): Promise<string> {
    this.connection.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe(() => {
        this.received += 1;
      });
    });
    await this.connection.setRemoteDescription({ type: "offer", sdp: offer });
    this.connection.getTransceivers()[0]?.setDirection("sendrecv");
    const local = await this.connection.createAnswer();
    for (const transport of this.connection.iceTransports) delete transport.connection.stunServer;
    await this.connection.setLocalDescription(local);
    if (this.connection.iceGatheringState !== "complete") {
      await this.connection.iceGatheringStateChange.watch((state) => state === "complete");
    }
    return this.connection.localDescription?.sdp ?? "";
  }

  /** Packets the client's stand-in decoder plays as a tone: each one is the frame's float bytes. */
  speak(packets: number): void {
    const sender = this.connection.getTransceivers()[0]?.sender;
    for (let index = 0; index < packets; index += 1) {
      const samples = Float32Array.from(
        { length: OPUS_FRAME_SAMPLES },
        (_, sample) => 0.25 * Math.sin((2 * Math.PI * 440 * sample) / 48_000),
      );
      const header = new RtpHeader({
        sequenceNumber: this.sequence,
        timestamp: this.sequence * OPUS_FRAME_SAMPLES,
      });
      this.sequence += 1;
      void sender?.sendRtp(new RtpPacket(header, Buffer.from(samples.buffer)));
    }
  }
}

/**
 * Both voice endpoints on loopback: call create answers from a local peer, the live socket
 * plays back the frames a test sends, and the token endpoint renews a stored sign-in.
 */
export class FakeVoiceServer {
  calls: RecordedRequest[] = [];
  upgrades: RecordedRequest[] = [];
  refreshes: RecordedRequest[] = [];
  clientFrames: Frame[] = [];
  peer = new AnsweringPeer();
  private options: FakeVoiceOptions = {};
  private readonly server: Server<undefined>;
  private socket: ServerWebSocket<undefined> | null = null;
  private socketClosed = false;

  constructor() {
    this.server = Bun.serve<undefined>({
      hostname: LOOPBACK,
      port: 0,
      fetch: (request, server) => this.handle(request, server),
      websocket: {
        open: (socket) => {
          this.socket = socket;
          if (this.options.startSession !== false) {
            socket.send(
              JSON.stringify({
                type: "session.started",
                session: { id: CALL_ID, status: "active", expires_at: 1_700_007_200 },
              }),
            );
          }
        },
        message: (_socket, message) => {
          this.clientFrames.push(JSON.parse(String(message)) as Frame);
        },
        close: () => {
          this.socketClosed = true;
        },
      },
    });
  }

  get origin(): string {
    return `http://${LOOPBACK}:${this.server.port}`;
  }

  /** A devtools file that points the Codex voice and token endpoints here. */
  devtoolsConfig(directory: string): string {
    const path = join(mkdtempSync(join(directory, "devtools-")), "devtools.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: {
          codex: {
            voiceCalls: `${this.origin}${CALLS_PATH}?intent=quicksilver&architecture=avas`,
            voiceLive: `ws://${LOOPBACK}:${this.server.port}${LIVE_PATH}`,
            token: `${this.origin}${TOKEN_PATH}`,
          },
        },
      }),
    );
    return path;
  }

  /** Forgets every recorded request and the last call, and answers the next one as told. */
  async reset(options: FakeVoiceOptions = {}): Promise<void> {
    await this.peer.connection.close();
    this.peer = new AnsweringPeer();
    this.options = options;
    this.calls = [];
    this.upgrades = [];
    this.refreshes = [];
    this.clientFrames = [];
    this.socket = null;
    this.socketClosed = false;
  }

  send(frames: readonly Frame[]): void {
    for (const frame of frames) this.socket?.send(JSON.stringify(frame));
  }

  /** Closes the live socket from the server's side. */
  hangUp(): void {
    this.socket?.close(1000);
  }

  get liveSocketClosed(): boolean {
    return this.socketClosed;
  }

  async stop(): Promise<void> {
    await this.peer.connection.close();
    this.server.stop(true);
  }

  private async handle(request: Request, server: Server<undefined>): Promise<Response | undefined> {
    const url = new URL(request.url);
    const recorded: RecordedRequest = {
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: [...request.headers.entries()],
      body: request.method === "POST" ? await request.text() : "",
    };
    if (url.pathname === CALLS_PATH) {
      this.calls.push(recorded);
      const status = this.options.callStatus ?? 201;
      if (status !== 201) return new Response('{"detail":"placeholder refusal"}', { status });
      const { sdp } = JSON.parse(recorded.body) as { sdp: string };
      return new Response(await this.peer.answer(sdp), {
        status: 201,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          ...USAGE_HEADERS,
          location: `/v1/realtime/calls/${CALL_ID}`,
        },
      });
    }
    if (url.pathname.startsWith(LIVE_PATH)) {
      this.upgrades.push(recorded);
      const status = this.options.upgradeStatus ?? 101;
      if (status !== 101) return new Response("placeholder refusal", { status });
      return server.upgrade(request) ? undefined : new Response("not a websocket", { status: 400 });
    }
    if (url.pathname === TOKEN_PATH) {
      this.refreshes.push(recorded);
      return Response.json({
        access_token: REFRESHED_ACCESS_TOKEN,
        refresh_token: "refresh-placeholder-renewed",
        id_token: placeholderJwt({
          "https://api.openai.com/auth": { chatgpt_account_id: PLACEHOLDER_ACCOUNT_ID },
        }),
      });
    }
    return new Response("not found", { status: 404 });
  }
}

export function placeholderAccessToken(expiresInSeconds: number): string {
  return placeholderJwt({ exp: Math.floor(Date.now() / 1000) + expiresInSeconds });
}

export async function waitUntil(
  condition: () => boolean,
  what: string,
  timeoutMilliseconds = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}
