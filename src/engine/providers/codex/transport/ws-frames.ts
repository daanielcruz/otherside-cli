import { createHash } from "node:crypto";
import type { WebSocket as WsClient } from "ws";
import {
  type CodexRawFrameContext,
  nextCodexRawOutboundFrame,
  recordCodexRawFrame,
  recordCodexRawReplayDiagnostic,
} from "@/devtools/codex-raw-stream.ts";
import type { CodexRequestMetadata } from "@/engine/providers/codex/metadata.ts";
import { codexModel, codexServiceModel } from "@/engine/providers/codex/models.ts";

/**
 * Outbound frame path: request-frame construction, send-buffer drain guard,
 * and raw-capture/replay substitution on every send.
 */

const CODEX_WS_SEND_BUFFERED_AMOUNT_LIMIT_BYTES = 4 * 1024 * 1024;
const CODEX_WS_SEND_DRAIN_TIMEOUT_MS = 5_000;
const CODEX_WS_SEND_DRAIN_POLL_MS = 20;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForWsSendDrain(ws: WsClient): Promise<void> {
  const startedAt = Date.now();
  while (ws.bufferedAmount > CODEX_WS_SEND_BUFFERED_AMOUNT_LIMIT_BYTES) {
    if (ws.readyState !== ws.OPEN) {
      throw new Error("codex ws send buffer could not drain because the socket closed");
    }
    if (Date.now() - startedAt >= CODEX_WS_SEND_DRAIN_TIMEOUT_MS) {
      throw new Error(
        `codex ws send buffer remained above ${CODEX_WS_SEND_BUFFERED_AMOUNT_LIMIT_BYTES} bytes for ${CODEX_WS_SEND_DRAIN_TIMEOUT_MS}ms`,
      );
    }
    await delay(CODEX_WS_SEND_DRAIN_POLL_MS);
  }
}

function pendingWsSendDrain(ws: WsClient): Promise<void> | null {
  if (ws.bufferedAmount <= CODEX_WS_SEND_BUFFERED_AMOUNT_LIMIT_BYTES) return null;
  return waitForWsSendDrain(ws);
}

export function sendWsJsonFrame(
  ws: WsClient,
  frame: Record<string, unknown>,
  captureContext: Omit<CodexRawFrameContext, "isBinary">,
): Promise<void> | null {
  if (frame.type === "response.create" && frame.client_metadata) {
    (frame.client_metadata as Record<string, string>)["x-codex-ws-stream-request-start-ms"] =
      String(Date.now());
  }
  const generatedPayload = JSON.stringify(frame);
  const replayFrame = nextCodexRawOutboundFrame({
    sessionId: captureContext.sessionId,
    streamId: captureContext.streamId,
    ...(captureContext.agentId ? { agentId: captureContext.agentId } : {}),
    ...(captureContext.requestRole ? { requestRole: captureContext.requestRole } : {}),
  });
  if (replayFrame) {
    const generatedBytes = Buffer.from(generatedPayload, "utf8");
    recordCodexRawReplayDiagnostic({
      event: "outbound_substitution",
      liveStreamId: captureContext.streamId,
      capturedStreamId: replayFrame.capturedStreamId,
      ...(captureContext.agentId ? { agentId: captureContext.agentId } : {}),
      generatedBytes: generatedBytes.length,
      replayBytes: replayFrame.payload.length,
      generatedSha256: createHash("sha256").update(generatedBytes).digest("hex"),
      replaySha256: createHash("sha256").update(replayFrame.payload).digest("hex"),
      byteEqual: replayFrame.payload.equals(generatedBytes),
    });
  }
  const payload = replayFrame?.payload ?? generatedPayload;
  const isBinary = replayFrame?.isBinary ?? false;
  const send = (): void => {
    recordCodexRawFrame(payload, { ...captureContext, isBinary });
    if (replayFrame) ws.send(replayFrame.payload, { binary: replayFrame.isBinary });
    else ws.send(generatedPayload);
  };
  const drain = pendingWsSendDrain(ws);
  if (!drain) {
    send();
    return null;
  }
  return drain.then(send);
}

function buildWsClientMetadata(
  model: unknown,
  requestMetadata: CodexRequestMetadata,
  turnState?: string | undefined,
): Record<string, string> {
  const metadata = { ...requestMetadata.clientMetadata };
  if (codexModel(model)?.augment?.useResponsesLite) {
    metadata.ws_request_header_x_openai_internal_codex_responses_lite = "true";
  }
  if (turnState) {
    metadata["x-codex-turn-state"] = turnState;
  }
  return metadata;
}

export interface WsLastResponse {
  responseId: string;
  itemsAdded: Record<string, unknown>[];
}

export interface WsContinuationOptions {
  previousRequest?: Record<string, unknown> | null | undefined;
  lastResponse?: WsLastResponse | null | undefined;
  turnState?: string | undefined;
}

const REQUEST_PROPERTY_KEYS = [
  "model",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "store",
  "stream",
  "include",
  "service_tier",
  "prompt_cache_key",
  "text",
] as const;

const IGNORED_ITEM_METADATA_KEYS = new Set([
  "id",
  "status",
  "encrypted_content",
  "internal_chat_message_metadata_passthrough",
]);

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function responsesRequestPropertiesMatch(
  previous: Record<string, unknown>,
  current: Record<string, unknown>,
): boolean {
  for (const key of REQUEST_PROPERTY_KEYS) {
    if (!deepEqual(previous[key], current[key])) return false;
  }
  return true;
}

function messageContentPartEqual(prev: unknown, curr: unknown): boolean {
  if (!prev || !curr || typeof prev !== "object" || typeof curr !== "object") {
    return deepEqual(prev, curr);
  }
  const p = prev as Record<string, unknown>;
  const c = curr as Record<string, unknown>;
  if (p.type !== c.type) return false;
  if (p.type === "output_text" || p.type === "input_text") {
    return p.text === c.text;
  }
  return deepEqual(p, c);
}

function functionArgumentsEqual(prevArgs: unknown, currArgs: unknown): boolean {
  if (prevArgs === currArgs) return true;
  if (typeof prevArgs !== "string" || typeof currArgs !== "string") return false;
  try {
    return deepEqual(JSON.parse(prevArgs), JSON.parse(currArgs));
  } catch {
    return false;
  }
}

export function responseItemsEqualForContinuation(previous: unknown, current: unknown): boolean {
  if (deepEqual(previous, current)) return true;
  if (
    !previous ||
    !current ||
    typeof previous !== "object" ||
    typeof current !== "object" ||
    Array.isArray(previous) ||
    Array.isArray(current)
  ) {
    return false;
  }
  const prev = previous as Record<string, unknown>;
  const curr = current as Record<string, unknown>;
  if (prev.type !== curr.type) return false;

  if (prev.type === "message") {
    if (prev.role !== curr.role) return false;
    if (
      typeof prev.phase === "string" &&
      typeof curr.phase === "string" &&
      prev.phase !== curr.phase
    ) {
      return false;
    }
    if (!Array.isArray(prev.content) || !Array.isArray(curr.content)) {
      return deepEqual(prev.content, curr.content);
    }
    if (prev.content.length !== curr.content.length) return false;
    for (let i = 0; i < prev.content.length; i++) {
      if (!messageContentPartEqual(prev.content[i], curr.content[i])) return false;
    }
    return true;
  }

  if (prev.type === "function_call") {
    const prevCallId = String(prev.call_id ?? prev.id ?? "");
    const currCallId = String(curr.call_id ?? curr.id ?? "");
    return (
      prevCallId === currCallId &&
      prev.name === curr.name &&
      functionArgumentsEqual(prev.arguments, curr.arguments)
    );
  }

  if (prev.type === "reasoning") {
    return (
      typeof prev.encrypted_content === "string" &&
      prev.encrypted_content.length > 0 &&
      prev.encrypted_content === curr.encrypted_content
    );
  }

  const prevClean: Record<string, unknown> = {};
  const currClean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (!IGNORED_ITEM_METADATA_KEYS.has(k) && v !== undefined) prevClean[k] = v;
  }
  for (const [k, v] of Object.entries(curr)) {
    if (!IGNORED_ITEM_METADATA_KEYS.has(k) && v !== undefined) currClean[k] = v;
  }
  return deepEqual(prevClean, currClean);
}

export function prepareWsContinuation(
  currentBody: Record<string, unknown>,
  previousRequest: Record<string, unknown> | null | undefined,
  lastResponse: WsLastResponse | null | undefined,
): { previousResponseId: string; input: unknown[] } | null {
  if (!previousRequest || !lastResponse?.responseId) return null;
  if (!responsesRequestPropertiesMatch(previousRequest, currentBody)) return null;
  if (!Array.isArray(previousRequest.input) || !Array.isArray(currentBody.input)) return null;

  const baseline = [...previousRequest.input, ...lastResponse.itemsAdded];
  if (currentBody.input.length < baseline.length) return null;

  for (let i = 0; i < baseline.length; i++) {
    if (!responseItemsEqualForContinuation(baseline[i], currentBody.input[i])) {
      return null;
    }
  }

  return {
    previousResponseId: lastResponse.responseId,
    input: currentBody.input.slice(baseline.length),
  };
}

export function buildWsInterruptFrame(responseId: string): Record<string, unknown> {
  return {
    type: "response.interrupt",
    response_id: responseId,
    mode: "discard_partial_items",
  };
}

export function buildWsFrame(
  body: unknown,
  requestMetadata: CodexRequestMetadata,
  continuation?: WsContinuationOptions,
): Record<string, unknown> {
  const src = (body ?? {}) as Record<string, unknown>;
  const incremental = continuation
    ? prepareWsContinuation(src, continuation.previousRequest, continuation.lastResponse)
    : null;
  const frame: Record<string, unknown> = { type: "response.create" };
  if (typeof src.model === "string") frame.model = codexServiceModel(src.model);
  if (src.stream !== undefined) frame.stream = src.stream;
  if (src.service_tier !== undefined) frame.service_tier = src.service_tier;
  if (src.instructions !== undefined) frame.instructions = src.instructions;
  if (incremental) {
    frame.previous_response_id = incremental.previousResponseId;
    frame.input = incremental.input;
  } else if (src.input !== undefined) {
    frame.input = src.input;
  }
  if (src.tools !== undefined) frame.tools = src.tools;
  if (src.tool_choice !== undefined) frame.tool_choice = src.tool_choice;
  if (src.parallel_tool_calls !== undefined) frame.parallel_tool_calls = src.parallel_tool_calls;
  frame.reasoning = src.reasoning ?? null;
  if (src.store !== undefined) frame.store = src.store;
  frame.include = src.include ?? [];
  if (src.prompt_cache_key !== undefined) frame.prompt_cache_key = src.prompt_cache_key;
  if (src.text !== undefined) frame.text = src.text;
  frame.client_metadata = buildWsClientMetadata(
    src.model,
    requestMetadata,
    continuation?.turnState,
  );
  if (src.access_programs !== undefined) frame.access_programs = src.access_programs;
  return frame;
}

export function buildWsPrewarmFrame(
  body: unknown,
  requestMetadata: CodexRequestMetadata,
): Record<string, unknown> {
  // The warm-up names no access program; the turn that follows carries it.
  const { client_metadata, access_programs: _, ...frame } = buildWsFrame(body, requestMetadata);
  return { ...frame, input: [], generate: false, client_metadata };
}
