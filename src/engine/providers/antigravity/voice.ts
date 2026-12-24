import type { ClientHttp2Session } from "node:http2";
import { providerEndpoint } from "@/devtools/config.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { connectHttp2 } from "@/engine/transport/http2-session.ts";
import type { VoiceTranscriber, VoiceTranscriberCallbacks } from "@/engine/voice/index.ts";
import { currentTokens, resolveProjectId } from "./auth.ts";
import { backendHost, userAgent } from "./fingerprint.ts";
import { callCodeAssist, replyJson } from "./rpc.ts";
import {
  activityEndMessage,
  activityStartMessage,
  audioMessage,
  grpcFrame,
  parseServerMessage,
  readGrpcFrames,
  setupMessage,
} from "./voice-protobuf.ts";

const GRPC_ORIGIN = providerEndpoint("antigravity", "voice", "https://aicode.googleapis.com");
const GRPC_PATH = "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent";

async function audioModel(
  accessToken: string,
  project: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await callCodeAssist({
    url: `${backendHost()}/v1internal:fetchAvailableModels`,
    accessToken,
    body: { project },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    if (response.status === 403 && /insufficient authentication scopes/i.test(response.text)) {
      throw new Error("Antigravity voice needs additional Google authorization.");
    }
    const suffix =
      response.status === 401 || response.status === 403
        ? ` — ${signInGuidance("antigravity")} to grant voice access`
        : "";
    throw new Error(
      `Antigravity voice model discovery failed with HTTP ${response.status}${suffix}`,
    );
  }
  const payload = (replyJson(response) ?? {}) as { audioTranscriptionModelIds?: unknown };
  const model = Array.isArray(payload.audioTranscriptionModelIds)
    ? payload.audioTranscriptionModelIds.find(
        (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
      )
    : undefined;
  if (!model)
    throw new Error("no Antigravity voice transcription model is available for this account");
  return model;
}

async function openSession(signal: AbortSignal | undefined): Promise<ClientHttp2Session> {
  try {
    return await connectHttp2(GRPC_ORIGIN, signal ? { signal } : {});
  } catch (error) {
    if (signal?.aborted) throw new Error("voice transcription aborted");
    throw error;
  }
}

export async function connectVoice(
  callbacks: VoiceTranscriberCallbacks,
  signal?: AbortSignal,
): Promise<VoiceTranscriber> {
  signal?.throwIfAborted();
  const tokens = await currentTokens();
  const project = await resolveProjectId(tokens, undefined, signal);
  const model = await audioModel(tokens.accessToken, project, signal);
  const client = await openSession(signal);
  const stream = client.request({
    ":method": "POST",
    ":path": GRPC_PATH,
    "content-type": "application/grpc",
    te: "trailers",
    authorization: `Bearer ${tokens.accessToken}`,
    "user-agent": userAgent(),
  });
  let incoming: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let transcript = "";
  let settled = false;
  let connecting = true;
  let closed = false;
  let finalized = false;
  let resolveFinish: ((text: string) => void) | null = null;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReady: (() => void) | null = null;
  let rejectReady: ((error: Error) => void) | null = null;

  const closeTransport = (): void => {
    if (closed) return;
    closed = true;
    if (!stream.closed) stream.close();
    if (!client.closed) client.close();
  };
  const settle = (): void => {
    if (settled) return;
    settled = true;
    if (finishTimer) clearTimeout(finishTimer);
    resolveFinish?.(transcript);
    closeTransport();
  };

  stream.on("data", (chunk: Buffer) => {
    incoming = Buffer.concat([incoming, chunk]);
    const parsed = readGrpcFrames(incoming);
    incoming = parsed.rest;
    for (const message of parsed.messages) {
      const event = parseServerMessage(message);
      if (event?.type === "ready") {
        stream.write(grpcFrame(activityStartMessage()));
        connecting = false;
        resolveReady?.();
      } else if (event?.type === "transcript") {
        transcript = event.text || transcript;
        if (event.final) {
          callbacks.onFinal(transcript);
          settle();
        } else {
          callbacks.onInterim(transcript);
        }
      }
    }
  });
  stream.on("trailers", (headers) => {
    const status = headers["grpc-status"];
    if (status !== undefined && status !== "0") {
      const error = new Error(
        String(headers["grpc-message"] ?? `Antigravity voice gRPC status ${status}`),
      );
      if (connecting) rejectReady?.(error);
      else callbacks.onError(error.message);
      settle();
    }
  });
  stream.on("error", (error) => {
    if (connecting) rejectReady?.(error);
    else callbacks.onError(error.message);
    settle();
  });
  stream.on("close", settle);
  client.on("error", (error) => {
    if (connecting) rejectReady?.(error);
    else callbacks.onError(error.message);
    settle();
  });

  const cancel = (): void => {
    signal?.removeEventListener("abort", cancel);
    if (connecting) rejectReady?.(new Error("voice transcription aborted"));
    else settle();
  };
  signal?.addEventListener("abort", cancel, { once: true });
  stream.write(grpcFrame(setupMessage(model)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => rejectReady?.(new Error("Antigravity voice setup timed out")),
      15_000,
    );
    resolveReady = () => {
      clearTimeout(timer);
      resolve();
    };
    rejectReady = (error) => {
      clearTimeout(timer);
      settle();
      reject(error);
    };
  });
  resolveReady = null;
  rejectReady = null;

  return {
    sampleRate: 16_000,
    send(chunk) {
      if (!settled && !finalized && !stream.closed) {
        stream.write(grpcFrame(audioMessage(Buffer.from(chunk))));
      }
    },
    finish() {
      if (settled) {
        signal?.removeEventListener("abort", cancel);
        return Promise.resolve(transcript);
      }
      setTimeout(() => {
        finalized = true;
        if (!settled && !stream.closed) {
          stream.write(grpcFrame(activityEndMessage()));
          stream.end();
        }
      }, 0);
      return new Promise<string>((resolve) => {
        resolveFinish = resolve;
        finishTimer = setTimeout(settle, 10_000);
      }).finally(() => {
        signal?.removeEventListener("abort", cancel);
        settle();
      });
    },
    cancel,
  };
}
