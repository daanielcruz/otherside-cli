import { afterEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import * as auth from "@/engine/providers/antigravity/auth.ts";
import { GRPC_LIBRARY_AGENT, userAgent } from "@/engine/providers/antigravity/fingerprint.ts";
import * as rpc from "@/engine/providers/antigravity/rpc.ts";
import { grpcFrame, readGrpcFrames } from "@/engine/providers/antigravity/voice-protobuf.ts";
import { isolateTransportFixtures } from "@/engine/transport/__tests__/http1-fixture.ts";
import {
  type H2Origin,
  type H2Request,
  startH2Origin,
} from "@/engine/transport/__tests__/http2-fixture.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { openGrpcStream, type StreamEnd } from "../stream.ts";
import { TRANSCRIPTION_STREAM_PATH } from "../transcription-wire.ts";
import { VOICE_STREAM_PATH } from "../wire.ts";

isolateTransportFixtures();

const SETUP_COMPLETE = Buffer.from([0x0a, 0x00]);

let h2: H2Origin | undefined;
let spies: Mock<(...args: never[]) => unknown>[] = [];

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  await h2?.close();
  h2 = undefined;
});

/** Answers every gRPC message with the same bytes and closes with OK once the client is done. */
function echo({ stream }: H2Request): void {
  stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
  let pending: Buffer = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    const read = readGrpcFrames(Buffer.concat([pending, chunk]));
    pending = read.rest;
    for (const message of read.messages) stream.write(grpcFrame(message));
  });
  stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
  stream.on("end", () => stream.end());
}

function expectRelayedHello(origin: H2Origin): void {
  expect(origin.protocols).toEqual(["h2"]);
  expect(origin.tap.hellos).toHaveLength(1);
  expect(origin.tap.hellos[0]?.alpn).toEqual(["h2"]);
  expect(origin.tap.hellos[0]?.cipherSuites).toEqual([
    0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0x1301, 0x1302, 0x1303,
  ]);
}

describe("voice streams over the TLS relay", () => {
  it("a conversation stream handshakes through the relay and delivers what was sent while dialing", async () => {
    h2 = await startH2Origin(echo);
    const received: string[] = [];
    const ended = new Promise<StreamEnd>((resolve) => {
      const stream = openGrpcStream(
        {
          origin: h2?.origin ?? "",
          path: VOICE_STREAM_PATH,
          accessToken: "fixture-token",
          agent: "product",
          connection: { kind: "own" },
        },
        { onMessage: (message) => received.push(message.toString()), onEnd: resolve },
      );
      stream.send(Buffer.from("setup"));
      stream.send(Buffer.from("silence"));
      stream.halfClose();
    });

    expect(await ended).toEqual({ kind: "status", code: 0, message: "" });
    expect(received).toEqual(["setup", "silence"]);
    expectRelayedHello(h2);
    const headers = h2.requests[0]?.headers ?? {};
    expect(headers[":path"]).toBe(VOICE_STREAM_PATH);
    expect(headers[":scheme"]).toBe("https");
    expect(headers["content-type"]).toBe("application/grpc");
    expect(headers["user-agent"]).toBe(`${userAgent()} ${GRPC_LIBRARY_AGENT}`);
    expect(headers.te).toBe("trailers");
    expect(headers.authorization).toBe("Bearer fixture-token");
  });

  it("a reset while dialing ends the stream and sends nothing", async () => {
    h2 = await startH2Origin(echo);
    const ended = new Promise<StreamEnd>((resolve) => {
      const stream = openGrpcStream(
        {
          origin: h2?.origin ?? "",
          path: TRANSCRIPTION_STREAM_PATH,
          accessToken: "fixture-token",
          agent: "library",
          connection: { kind: "own" },
        },
        { onMessage: () => {}, onEnd: resolve },
      );
      stream.send(Buffer.from("setup"));
      stream.reset();
    });

    expect(await ended).toEqual({ kind: "broken", message: "reset by this client" });
    await Bun.sleep(50);
    expect(h2.requests).toHaveLength(0);
  });

  it("dictation handshakes through the relay with h2 alone", async () => {
    h2 = await startH2Origin(({ stream }) => {
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      stream.once("data", () => stream.write(grpcFrame(SETUP_COMPLETE)));
    });
    const folder = mkdtempSync(join(tmpdir(), "relayed-dictation-"));
    const devtools = join(folder, "devtools.json");
    writeFileSync(
      devtools,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: { antigravity: { voice: h2.origin } },
      }),
    );
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = devtools;
    resetDevtoolsForTest();
    spies = [
      spyOn(auth, "currentTokens").mockResolvedValue({
        accessToken: "fixture-token",
        refreshToken: "fixture-refresh",
        expiresAt: Date.now() + 3_600_000,
        scopes: [],
      }),
      spyOn(auth, "resolveProjectId").mockResolvedValue("fixture-project"),
      spyOn(rpc, "callCodeAssist").mockResolvedValue({
        status: 200,
        ok: true,
        headers: new Map(),
        text: JSON.stringify({ audioTranscriptionModelIds: ["fixture-audio-model"] }),
      }),
    ] as Mock<(...args: never[]) => unknown>[];
    try {
      const { connectVoice } = await import("../../voice.ts");
      const transcriber = await connectVoice({
        onInterim: () => {},
        onFinal: () => {},
        onError: () => {},
      });
      transcriber.cancel();
    } finally {
      delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      resetDevtoolsForTest();
      removeScratch(folder);
    }

    expectRelayedHello(h2);
    expect(h2.requests[0]?.headers[":path"]).toBe(
      "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent",
    );
  });
});
