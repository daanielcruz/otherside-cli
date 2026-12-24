import { appendFileSync } from "node:fs";
import type { Http1Response } from "@/engine/transport/http1-socket.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { encodeRequestBody } from "./wire-json.ts";

/**
 * Diagnostics only: when this names a file, every streamed request on this route
 * appends its timing and shape there as JSON lines. Sizes, kinds, counts and
 * times are written; no text, argument, signature or credential is.
 */
export const TIMING_LOG_VAR = "OTHERSIDE_ANTIGRAVITY_TIMING_LOG";

export interface RequestTimingLog {
  headers(res: Http1Response): void;
  body(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  failed(error: unknown): void;
}

export function startRequestTiming(envelope: Record<string, unknown>): RequestTimingLog | null {
  const path = process.env[TIMING_LOG_VAR];
  if (!path) return null;
  const startedAt = performance.now();
  const requestId = typeof envelope.requestId === "string" ? envelope.requestId : "";
  const write = (event: string, fields: Record<string, unknown>): void => {
    const line = { requestId, event, ms: Math.round(performance.now() - startedAt), ...fields };
    try {
      appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {}
  };
  write("request", requestShape(envelope));
  return {
    headers(res) {
      write("headers", {
        status: res.status,
        contentEncoding: res.headers.get("content-encoding") ?? null,
        transferEncoding: res.headers.get("transfer-encoding") ?? null,
      });
    },
    body(source) {
      return timedBody(source, write);
    },
    failed(error) {
      write("failed", errorShape(error));
    },
  };
}

async function* timedBody(
  source: AsyncIterable<Uint8Array>,
  write: (event: string, fields: Record<string, unknown>) => void,
): AsyncIterable<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let chunks = 0;
  let bytes = 0;
  let ended = "consumer stopped";
  try {
    for await (const chunk of source) {
      chunks += 1;
      bytes += chunk.byteLength;
      write("chunk", { index: chunks, bytes: chunk.byteLength });
      pending += decoder.decode(chunk, { stream: true });
      let separator = pending.search(/\r?\n\r?\n/);
      while (separator >= 0) {
        const block = pending.slice(0, separator);
        pending = pending.slice(separator).replace(/^\r?\n\r?\n/, "");
        if (block.trim().length > 0) write("frame", frameShape(block));
        separator = pending.search(/\r?\n\r?\n/);
      }
      yield chunk;
    }
    if (pending.trim().length > 0) write("frame", frameShape(pending));
    ended = "body ended";
  } catch (error) {
    ended = "body failed";
    write("failed", errorShape(error));
    throw error;
  } finally {
    write("end", { how: ended, chunks, bytes });
  }
}

function requestShape(envelope: Record<string, unknown>): Record<string, unknown> {
  const request = isRecord(envelope.request) ? envelope.request : {};
  const contents = Array.isArray(request.contents) ? request.contents : [];
  const parts: Record<string, number> = {};
  const roles: Record<string, number> = {};
  for (const content of contents) {
    if (!isRecord(content)) continue;
    const role = typeof content.role === "string" ? content.role : "none";
    roles[role] = (roles[role] ?? 0) + 1;
    for (const part of Array.isArray(content.parts) ? content.parts : []) {
      for (const kind of partKinds(part)) parts[kind] = (parts[kind] ?? 0) + 1;
    }
  }
  const system = isRecord(request.systemInstruction) ? request.systemInstruction : null;
  return {
    model: envelope.model,
    bodyBytes: Buffer.byteLength(encodeRequestBody(envelope), "utf8"),
    systemInstructionBytes: system ? Buffer.byteLength(encodeRequestBody(system), "utf8") : 0,
    contents: contents.length,
    roles,
    parts,
    toolDeclarations: Array.isArray(request.tools) ? request.tools.length : 0,
    toolConfig: request.toolConfig ?? null,
    generationConfig: request.generationConfig ?? null,
    // This transport opens one TLS connection per request and closes it after the body.
    connection: "new",
  };
}

function partKinds(part: unknown): string[] {
  if (!isRecord(part)) return ["invalid"];
  const kinds: string[] = [];
  if (typeof part.text === "string") kinds.push(part.thought === true ? "thought" : "text");
  if (typeof part.thoughtSignature === "string") kinds.push("thoughtSignature");
  if (isRecord(part.functionCall)) {
    const call = part.functionCall;
    kinds.push(
      typeof call.name === "string" && call.name.length > 0
        ? call.willContinue === true
          ? "functionCallOpen"
          : "functionCall"
        : "functionCallPiece",
    );
  }
  for (const key of Object.keys(part)) {
    if (!["text", "thought", "thoughtSignature", "functionCall"].includes(key)) kinds.push(key);
  }
  return kinds.length > 0 ? kinds : ["empty"];
}

function frameShape(block: string): Record<string, unknown> {
  const data = block
    .split(/\r?\n/)
    .map((line) => (line.startsWith("data:") ? line.slice(5).trimStart() : line))
    .join("\n");
  const shape: Record<string, unknown> = { bytes: Buffer.byteLength(block, "utf8") };
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return { ...shape, kind: "unparsed" };
  }
  if (!isRecord(payload)) return { ...shape, kind: "unparsed" };
  if (isRecord(payload.error)) {
    return { ...shape, kind: "error", code: payload.error.code, status: payload.error.status };
  }
  const response = isRecord(payload.response) ? payload.response : payload;
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  const parts: string[] = [];
  const finishReasons: unknown[] = [];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (candidate.finishReason !== undefined) finishReasons.push(candidate.finishReason);
    const content = isRecord(candidate.content) ? candidate.content : {};
    for (const part of Array.isArray(content.parts) ? content.parts : []) {
      parts.push(...partKinds(part));
    }
  }
  const feedback = isRecord(response.promptFeedback) ? response.promptFeedback : null;
  return {
    ...shape,
    kind: "data",
    candidates: candidates.length,
    parts,
    ...(finishReasons.length > 0 ? { finishReasons } : {}),
    ...(feedback?.blockReason !== undefined ? { blockReason: feedback.blockReason } : {}),
    usage: isRecord(response.usageMetadata) ? response.usageMetadata : null,
  };
}

function errorShape(error: unknown): Record<string, unknown> {
  if (!isRecord(error)) return { error: typeof error };
  return {
    error: error instanceof Error ? error.name : "object",
    // A transport or abort message names the failure; an HTTP error's body may quote the request.
    ...(error instanceof Error && typeof error.status !== "number"
      ? { message: error.message.slice(0, 160) }
      : {}),
    ...(typeof error.code === "string" ? { code: error.code } : {}),
    ...(typeof error.status === "number" ? { status: error.status } : {}),
    ...(typeof error.scope === "string" ? { scope: error.scope } : {}),
    ...(typeof error.silenceMs === "number" ? { silenceMs: error.silenceMs } : {}),
  };
}
