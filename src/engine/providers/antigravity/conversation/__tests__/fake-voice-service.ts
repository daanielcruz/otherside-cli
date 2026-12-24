import { mkdtempSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { grpcFrame, readGrpcFrames } from "../../voice-protobuf.ts";
import { fieldOf, nestedFields, readFields } from "../protobuf.ts";
import { TRANSCRIPTION_STREAM_PATH } from "../transcription-wire.ts";
import { VOICE_STREAM_PATH } from "../wire.ts";
import {
  type CapturedMessage,
  type CapturedStream,
  encodeCaptured,
  isMessage,
  type JsonObject,
} from "./captured-wire.ts";

const LOOPBACK = "127.0.0.1";
const VOICE_RESPONSE = "google.gca.aicode.v1main.StreamVoiceResponse";
/** A reply's audio is replayed this many times shorter, so a test does not last its seconds. */
const AUDIO_SHRINK = 50;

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

/** One stream a client opened on the fake, with everything it sent. */
export class FakeStream {
  readonly received: Buffer[] = [];
  halfClosed = false;
  reset = false;
  private incoming: Buffer = Buffer.alloc(0);

  constructor(
    readonly path: string,
    readonly headers: Array<[string, string]>,
    private readonly stream: http2.ServerHttp2Stream,
  ) {
    stream.respond(
      { ":status": 200, "content-type": "application/grpc" },
      { waitForTrailers: true },
    );
    stream.on("wantTrailers", () => stream.sendTrailers(this.trailers));
    stream.on("data", (chunk: Buffer) => {
      const parsed = readGrpcFrames(Buffer.concat([this.incoming, chunk]));
      this.incoming = parsed.rest;
      this.received.push(...parsed.messages.map((message) => Buffer.from(message)));
    });
    stream.on("end", () => {
      this.halfClosed = true;
    });
    stream.on("aborted", () => {
      this.reset = true;
    });
    stream.on("close", () => {
      if (stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR) this.reset = true;
    });
    stream.on("error", () => {});
  }

  private trailers: Record<string, string> = { "grpc-status": "0" };

  send(message: Buffer): void {
    if (!this.stream.closed && !this.stream.writableEnded) this.stream.write(grpcFrame(message));
  }

  /** Ends the stream with a status, as the service does after its last message. */
  end(status = 0, message = ""): void {
    this.trailers = {
      "grpc-status": String(status),
      ...(message === "" ? {} : { "grpc-message": encodeURIComponent(message) }),
    };
    if (!this.stream.closed && !this.stream.writableEnded) this.stream.end();
  }

  /** The client messages of one kind, by the field number of `VoiceClientMessage` they set. */
  clientMessages(field: number): Buffer[] {
    return this.received.filter(
      (message) => nestedFields(readFields(message), 1)[0]?.number === field,
    );
  }

  /** The audio of every microphone message, in order. */
  get microphoneFrames(): Buffer[] {
    return this.clientMessages(2).map(
      (message) => nestedFields(readFields(message), 1)[0]?.bytes ?? Buffer.alloc(0),
    );
  }

  /** How many calls the client has ended. */
  callEnds(): number {
    return this.clientMessages(4).filter((reply) =>
      fieldOf(nestedFields(nestedFields(readFields(reply), 1), 4), 3),
    ).length;
  }
}

export function voiceMessage(message: JsonObject): Buffer {
  return encodeCaptured(VOICE_RESPONSE, { message });
}

/** A reply's audio, and every mark of where its sound has reached, shortened alike. */
function shrunk(event: CapturedMessage): Buffer {
  const content = event.msg.message as JsonObject | undefined;
  const audio = content?.voice_audio as JsonObject | undefined;
  if (audio) {
    const bytes = Math.max(2, Math.floor(Number(audio.bytes) / AUDIO_SHRINK / 2) * 2);
    return voiceMessage({ voice_audio: { bytes } });
  }
  for (const kind of ["audio_timing", "voice_transcript"]) {
    const marked = content?.[kind] as JsonObject | undefined;
    if (typeof marked?.audio_ms !== "number") continue;
    const audio_ms = Math.floor(marked.audio_ms / AUDIO_SHRINK);
    return voiceMessage({ [kind]: { ...marked, audio_ms } });
  }
  return encodeCaptured(event.type, event.msg);
}

function isCallEnd(event: CapturedMessage): boolean {
  const reply = (event.msg.message as JsonObject | undefined)?.language_server_reply;
  return typeof reply === "object" && reply !== null && "end" in reply;
}

/**
 * Replays a captured voice stream to a client in the captured order. The service's
 * messages go out as fast as they can; where the capture shows the client closing a call
 * first, the replay waits for this client to have closed as many. After the client's
 * half-close it sends what the capture has after it, then the trailers. A client that never
 * does what the capture waits for leaves the replay where it stopped.
 */
export function replayVoiceStream(stream: FakeStream, captured: CapturedStream): void {
  void replay(stream, captured).catch(() => {});
}

async function replay(stream: FakeStream, captured: CapturedStream): Promise<void> {
  let callEnds = 0;
  for (const event of captured.events) {
    if (stream.reset) return;
    if (!isMessage(event)) {
      if (event.end === "half-close") await waitUntil(() => stream.halfClosed, "the half-close");
      continue;
    }
    if (event.dir === "c2s") {
      if (!isCallEnd(event)) continue;
      callEnds += 1;
      const wanted = callEnds;
      await waitUntil(() => stream.callEnds() >= wanted || stream.halfClosed, `call end ${wanted}`);
      continue;
    }
    stream.send(shrunk(event));
    await Bun.sleep(0);
  }
  await waitUntil(() => stream.halfClosed || stream.reset, "the client's ending");
  stream.end();
}

/** A local stand-in for the voice service: it accepts the two streams and does what a test scripts. */
export class FakeVoiceService {
  readonly voiceStreams: FakeStream[] = [];
  readonly transcriptionStreams: FakeStream[] = [];
  /** What the fake does with each voice stream a client opens. */
  onVoiceStream: (stream: FakeStream) => void = () => {};
  onTranscriptionStream: (stream: FakeStream) => void = () => {};
  private readonly server = http2.createServer();
  private readonly sessions = new Set<http2.ServerHttp2Session>();

  constructor() {
    this.server.on("session", (session) => {
      this.sessions.add(session);
      session.on("close", () => this.sessions.delete(session));
    });
    this.server.on(
      "stream",
      (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
        const path = String(headers[":path"]);
        const listed = Object.entries(headers).map(([name, value]): [string, string] => [
          name,
          String(value),
        ]);
        const opened = new FakeStream(path, listed, stream);
        if (path === VOICE_STREAM_PATH) {
          this.voiceStreams.push(opened);
          this.onVoiceStream(opened);
        } else if (path === TRANSCRIPTION_STREAM_PATH) {
          this.transcriptionStreams.push(opened);
          this.onTranscriptionStream(opened);
        } else {
          opened.end(12, "unimplemented");
        }
      },
    );
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, LOOPBACK, resolve));
  }

  get origin(): string {
    return `http://${LOOPBACK}:${(this.server.address() as AddressInfo).port}`;
  }

  /** A devtools file that points this provider's voice streams at the fake. */
  devtoolsConfig(directory: string): string {
    const path = join(mkdtempSync(join(directory, "devtools-")), "devtools.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: { antigravity: { voice: this.origin } },
      }),
    );
    return path;
  }

  async stop(): Promise<void> {
    for (const session of this.sessions) session.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
