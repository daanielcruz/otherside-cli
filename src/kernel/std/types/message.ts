import type { AvailabilityNotice } from "@/kernel/std/types/availability-notice.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { ImageDimensions, ImageMediaType } from "@/kernel/std/types/image.ts";
import type { OpeningNotice } from "@/kernel/std/types/opening-notice.ts";
import type { ImageGeneratorProviderId, ProviderId } from "@/kernel/std/types/provider-ids.ts";

export interface MessageUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens?: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** Total active context including output, finite and nonnegative; never billing.
   * null invalidates an earlier snapshot and requires estimation; absent leaves it unchanged. */
  contextTokens?: number | null;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: ContentBlock[];
  id?: string;
  requestId?: string;
  usage?: MessageUsageSnapshot;
  producedBy?: ProviderId;
  producedModel?: string;
  producedAccount?: string;
  ts?: number;
}

export function lastAssistantRequestId(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && msg.requestId) return msg.requestId;
  }
  return undefined;
}

/** The text of the conversation's last assistant message, or undefined when it has none. */
export function lastAssistantText(messages: readonly Message[]): string | undefined {
  const message = messages.findLast((entry) => entry.role === "assistant");
  if (message === undefined) return undefined;
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text || undefined;
}

export interface CacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
  scope?: "global";
}

export type ToolResultContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: ImageMediaType; data: string };
      dimensions?: ImageDimensions;
    }
  | {
      type: "pdf";
      source: { type: "base64"; media_type: "application/pdf"; data: string };
      filename: string;
      pageCount: number | null;
      bytes: number;
    }
  | { type: "tool_reference"; tool_name: string };

export const ASSISTANT_PHASES = ["commentary", "partial_answer", "final_answer"] as const;
export type AssistantPhase = (typeof ASSISTANT_PHASES)[number];

const ASSISTANT_PHASE_SET: ReadonlySet<string> = new Set(ASSISTANT_PHASES);

export function isAssistantPhase(value: unknown): value is AssistantPhase {
  return typeof value === "string" && ASSISTANT_PHASE_SET.has(value);
}

export interface AssistantTextRun {
  text: string;
  phase?: AssistantPhase;
  itemId?: string;
}

export function appendAssistantTextRun(
  runs: AssistantTextRun[],
  delta: { text: string; phase?: AssistantPhase; itemId?: string },
): void {
  if (delta.text.length === 0) return;
  if (delta.itemId !== undefined && delta.itemId.length > 0) {
    const existing = runs.find((run) => run.itemId === delta.itemId);
    if (existing) {
      existing.text += delta.text;
      if (delta.phase !== undefined) existing.phase = delta.phase;
      return;
    }
    runs.push({
      text: delta.text,
      itemId: delta.itemId,
      ...(delta.phase !== undefined ? { phase: delta.phase } : {}),
    });
    return;
  }
  const last = runs[runs.length - 1];
  if (last && last.itemId === undefined && last.phase === delta.phase) {
    last.text += delta.text;
    return;
  }
  runs.push({
    text: delta.text,
    ...(delta.phase !== undefined ? { phase: delta.phase } : {}),
  });
}

export function applyAssistantTextPhase(
  runs: AssistantTextRun[],
  itemId: string,
  phase: AssistantPhase,
): void {
  if (itemId.length === 0) return;
  for (const run of runs) {
    if (run.itemId === itemId) run.phase = phase;
  }
}

export function persistedTextRuns(
  runs: readonly AssistantTextRun[],
): Array<{ text: string; phase?: AssistantPhase }> {
  return runs
    .filter((run) => run.text.length > 0)
    .map((run) => ({
      text: run.text,
      ...(run.phase !== undefined ? { phase: run.phase } : {}),
    }));
}

export function assistantTextBlocksFromRuns(
  runs: readonly { text: string; phase?: AssistantPhase }[] | undefined,
  fallbackText: string,
): Array<Extract<ContentBlock, { type: "text" }>> {
  const nonEmptyRuns = runs?.filter((run) => run.text.length > 0);
  if (nonEmptyRuns && nonEmptyRuns.length > 0) {
    return nonEmptyRuns.map((run) => ({
      type: "text" as const,
      text: run.text,
      ...(run.phase !== undefined ? { phase: run.phase } : {}),
    }));
  }
  if (fallbackText.length > 0) {
    return [{ type: "text", text: fallbackText }];
  }
  return [];
}

export const PDF_UNAVAILABLE_PLACEHOLDER =
  "[PDF content is unavailable on this provider. Re-read the file to provide page images.]";

/** The tools a tool result loaded, named by its `tool_reference` blocks. */
export function toolReferenceNames(content: string | ToolResultContentBlock[]): string[] {
  if (typeof content === "string") return [];
  return content.flatMap((block) => (block.type === "tool_reference" ? [block.tool_name] : []));
}

// A tool_reference names a tool whose schema this result loaded. Providers that
// expand references read them server-side; every other wire sees only this text,
// so a load must say itself — an empty string reads as a failed search.
export function toolReferenceText(toolName: string): string {
  return `Loaded: ${toolName}`;
}

export function toolResultText(content: string | ToolResultContentBlock[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "tool_reference") parts.push(toolReferenceText(block.tool_name));
    else if (block.type === "image") {
      const dims = block.dimensions;
      const w = dims?.displayWidth ?? dims?.originalWidth;
      const h = dims?.displayHeight ?? dims?.originalHeight;
      const dimStr = w !== undefined && h !== undefined ? ` ${w}x${h}` : "";
      parts.push(`[image: ${block.source.media_type}${dimStr}]`);
    } else if (block.type === "pdf") {
      parts.push(PDF_UNAVAILABLE_PLACEHOLDER);
    }
  }
  return parts.join("\n");
}

export type ContentBlock =
  // reminder_type marks harness-injected guidance (steer/queued, task nudges):
  // a text-only user message carrying one is provider-promotable to a
  // mid-conversation system message. Never set on genuine user input.
  // availabilityNotice is the change a notice block announced; the conversation
  // rebuilds what it was told from these, and no wire carries the field.
  | {
      type: "text";
      text: string;
      phase?: AssistantPhase;
      cache_control?: CacheControl;
      reminder_type?: string;
      availabilityNotice?: AvailabilityNotice;
      openingNotice?: OpeningNotice;
    }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | ToolResultContentBlock[];
      is_error?: boolean;
      cache_control?: CacheControl;
    }
  // Thinking replay is bound to the provider, model, and credential that
  // produced the block, and message-level stamps do not survive history
  // rebuilds that merge assistant messages from different producers, so the
  // block carries its own stamp. Builders gate replay on the block stamp and
  // fall back to the message stamp only for legacy unstamped blocks.
  | {
      type: "thinking";
      text: string;
      signature?: string;
      producedBy?: ProviderId;
      producedModel?: string;
      producedAccount?: string;
    }
  | {
      type: "image";
      source: { type: "base64"; media_type: ImageMediaType; data: string };
      dimensions?: ImageDimensions;
    }
  // What the user said, beside the text written from it. It rides one turn's requests and
  // is never stored: a record keeps the text and that speech was attached.
  | {
      type: "audio";
      source: { type: "base64"; media_type: SpeechMediaType; data: string };
      durationSeconds: number;
    };

export type SpeechMediaType = "audio/wav";
export type SpeechBlock = Extract<ContentBlock, { type: "audio" }>;

export function isSpeechBlock(block: ContentBlock): block is SpeechBlock {
  return block.type === "audio";
}

/** The blocks without any recorded speech. */
export function withoutSpeech(blocks: readonly ContentBlock[]): ContentBlock[] {
  return blocks.filter((block) => !isSpeechBlock(block));
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface HostedToolCompletion extends ToolCall {
  result: { content: string; isError: boolean };
}

export function responseMessages(
  assistant: Message,
  calls: readonly HostedToolCompletion[],
): Message[] {
  if (calls.length === 0) return [assistant];
  const content: ContentBlock[] = calls.map((call) => ({
    type: "tool_result",
    tool_use_id: call.id,
    content: call.result.content,
    ...(call.result.isError ? { is_error: true } : {}),
  }));
  const results: Message = { role: "user", content };
  // Grok's context snapshot already includes its hosted search results.
  if (assistant.producedBy === "xai" && assistant.usage?.contextTokens != null) {
    const { usage, ...reply } = assistant;
    return [reply, { ...results, usage }];
  }
  return [assistant, results];
}

export interface McpResultMeta {
  kind: "mcp";
  blocks: Array<{ type: "text"; text: string } | { type: "image"; path?: string }>;
}

export type ToolResultMeta =
  | McpResultMeta
  | { kind: "mcp_background"; task_id: string }
  | {
      kind: "bash";
      status: string;
      exit_code?: number;
      stdout?: string;
      stderr?: string;
      elapsed_ms?: number;
      shell_id?: string;
      main_command?: boolean;
      search_summary?: { lines: number };
      no_output_expected?: boolean;
      return_code_interpretation?: string;
      sed_edit?: { file_path: string; diff: string };
      /** Absolute paths the command edited in place (`sed -i` and the like). */
      edited_paths?: string[];
    }
  | { kind: "file_edit"; path: string; oldText: string | null; newText: string }
  | { kind: "read"; numLines: number; startLine: number; totalLines: number }
  | { kind: "image"; bytes: number; visionModel?: string }
  | { kind: "fetch"; bytes: number; code: number; codeText: string }
  | WebSearchResultMeta
  | { kind: "ask"; declined: true }
  | { kind: "ask"; declined: false; answers: { question: string; answer: string }[] }
  | { kind: "scheduled_task"; id: string; recurring: boolean; durable: boolean }
  | GeneratedImageMeta
  | ImageGenerationFailureMeta;

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
  date?: string;
}

export interface WebSearchResultMeta {
  kind: "web_search";
  query: string;
  provider: ProviderId;
  searchCount: number;
  durationSeconds: number;
  sources: WebSearchSource[];
}

/** An image a generator returned and the session saved, named by the generator that drew it. */
export interface GeneratedImageMeta {
  kind: "generated_image";
  /** The saved file, absolute. */
  path: string;
  mediaType: ImageMediaType;
  width?: number;
  height?: number;
  generator: ImageGeneratorProviderId;
  /** The image model that drew it, never the model that asked for it. */
  model: string;
  transparent: boolean;
  /** The `[Image #N]` the image was filed under, when the session keeps an image list. */
  imageRef?: number;
  requestId?: string;
  generationId?: string;
}

/** Why a generation ended without an image, judged under the generator's provider. */
export interface ImageGenerationFailureMeta {
  kind: "image_generation_failure";
  generator: ImageGeneratorProviderId;
  failure: RequestFailure | "cancelled" | "timed_out";
  retryable: boolean;
  status?: number;
  code?: string;
  resetEpochMs?: number;
  verificationUrl?: string;
  requestId?: string;
}

export interface ToolResult {
  tool_use_id: string;
  content: string | ToolResultContentBlock[];
  is_error?: boolean;
  meta?: ToolResultMeta;
  /** A declined call or a suspended account stops the turn once its batch settles. */
  stopsTurn?: true;
  /**
   * The user turned the call down at its prompt without directions: no other call of
   * the same response that has not finished runs.
   */
  declinedByUser?: true;
}

export function toolResultIsErrorField(
  isError: boolean | undefined,
  meta: ToolResultMeta | undefined,
): { is_error?: boolean } {
  if (isError === true) return { is_error: true };
  if (meta?.kind === "bash") return { is_error: false };
  return {};
}
