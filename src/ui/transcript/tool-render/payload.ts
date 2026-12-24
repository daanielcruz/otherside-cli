import { readCommandForkLaunch } from "@/engine/background/subagents/command-fork-launch.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import { isHostedSearchSource } from "@/kernel/std/types/search.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  displayNameFor,
  formatNumberCompact,
  summarizeArgs,
} from "@/ui/transcript/tool-render/args.ts";
import {
  countLines,
  formatByteSize,
  formatDurationMs,
  formatMcpResultText,
  mcpSizeWarning,
  normalizeNewlines,
  oneLinePreview,
  trimMultiline,
  tryFormatJsonContent,
  withoutBlankEdgeLines,
} from "@/ui/transcript/tool-render/format.ts";
import { removeSandboxViolationsBlock } from "@/ui/transcript/tool-render/shell-output.ts";
import type { NestedEntry, ToolPayload } from "@/ui/transcript/tool-render/types.ts";
import {
  isPageAction,
  pageActionDone,
  pageActionTitle,
  webSearchAction,
} from "@/ui/transcript/tool-render/web-search-action.ts";

export const TOOL_USE_ERROR_TAG = /^<tool_use_error>([\s\S]*?)<\/tool_use_error>$/;
export const SANDBOX_VIOLATION_TAG = /<\/?sandbox_violation>/g;
export const ERROR_TAG = /<\/?error>/g;

const VALIDATION_FAILURE_MARKER = "InputValidationError: ";
/**
 * A validation failure restates the tool's own contract, which the reader cannot act
 * on, so the collapsed transcript says only that the call was malformed. The issue
 * list stays available in the detailed view.
 */
export const VALIDATION_FAILURE_LABEL = "Invalid tool parameters";

export function isValidationFailureText(text: string): boolean {
  return text.includes(VALIDATION_FAILURE_MARKER);
}

export function payloadFromError(err: string): ToolPayload {
  const match = err.match(TOOL_USE_ERROR_TAG);
  const extracted = match ? (match[1] ?? "") : err;
  const cleaned = extracted.replace(SANDBOX_VIOLATION_TAG, "").replace(ERROR_TAG, "").trim();

  let normalized: string;
  if (cleaned.startsWith("Error: ") || cleaned.startsWith("Cancelled: ")) {
    normalized = cleaned;
  } else {
    normalized = `Error: ${cleaned}`;
  }

  return { kind: "preview", text: normalized };
}

export interface PayloadFromResultInput {
  name: string;
  content: string;
  args: unknown;
  isError?: boolean;
}

export function payloadFromResult(input: PayloadFromResultInput): ToolPayload | null {
  if (input.name.startsWith("mcp__")) {
    if (input.content.length === 0) return null;
    const warning = input.isError ? null : mcpSizeWarning(input.content);
    return {
      kind: "preview",
      text: warning ? `${warning}\n${input.content}` : input.content,
      linkUrls: true,
    };
  }
  return basePayloadFromResult(input);
}

export function payloadFromMeta(meta: ToolResultMeta): ToolPayload | null {
  if (meta.kind === "mcp") {
    const text = meta.blocks
      .map((block) => (block.type === "text" ? block.text : "[Image]"))
      .join("\n");
    const warning = mcpSizeWarning(text);
    return { kind: "mcp", blocks: meta.blocks, ...(warning ? { warning } : {}) };
  }
  if (meta.kind === "mcp_background") {
    return { kind: "hint", text: "Running in the background (↓ to manage)" };
  }
  if (meta.kind === "bash") {
    if (meta.sed_edit && meta.sed_edit.diff.length > 0) {
      return {
        kind: "diff",
        fragment: meta.sed_edit.diff,
        filePath: meta.sed_edit.file_path,
      };
    }
    return bashPreview(meta);
  }
  if (meta.kind === "read") return readPreview(meta);
  if (meta.kind === "fetch") return webFetchPreview(meta);
  if (meta.kind === "web_search") return webSearchPreview(meta);
  if (meta.kind === "image") {
    return { kind: "preview", text: `Read image (${formatByteSize(meta.bytes)})` };
  }
  if (meta.kind === "generated_image") {
    const { imageRef, path, width, height, mediaType, transparent } = meta;
    return {
      kind: "image",
      image: {
        path,
        mediaType,
        transparent,
        ...(imageRef !== undefined ? { imageRef } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      },
    };
  }
  return null;
}

export function basePayloadFromResult(input: PayloadFromResultInput): ToolPayload | null {
  const { name, content, args, isError = false } = input;
  const parsed = tryParseJson(content);
  if (parsed === undefined) {
    if (name === "Skill" && !isError) {
      const launch = readCommandForkLaunch(content);
      if (launch !== null) {
        return { kind: "preview", text: `Running in the background · agent ${launch.agentId}` };
      }
      return { kind: "preview", text: "Successfully loaded skill" };
    }
    if (name === "Read" && content.startsWith("File unchanged since last read") && !isError) {
      return { kind: "preview", text: "Unchanged since last read" };
    }
    if (name === "Read" && content.length > 0 && !isError) {
      const lines = countLines(content);
      return {
        kind: "preview",
        text: `Read ${lines} ${lines === 1 ? "line" : "lines"}`,
      };
    }
    if (isError) return null;
    if (name === "WebSearch") return savedSearchTextPreview(content);
    if (name === "WebFetch") return SAVED_FETCH_PREVIEW;
    return rawTextPreview(content, name.startsWith("mcp__"));
  }
  if (name.startsWith("mcp__")) return rawTextPreview(content, true);
  switch (name) {
    case "ComputerUse": {
      if (!isRecord(parsed)) return null;
      const goal = isRecord(args) && typeof args.goal === "string" ? args.goal : "Computer Use";
      const task = typeof parsed.taskId === "string" ? ` · Task ${parsed.taskId}` : "";
      const state = typeof parsed.state === "string" ? ` · ${parsed.state}` : "";
      const reason = typeof parsed.reason === "string" ? ` · ${parsed.reason}` : "";
      const notice =
        typeof parsed.notice === "string" && parsed.notice ? ` · ${parsed.notice}` : "";
      const counts = ["checked", "blocked", "approved", "declined"]
        .flatMap((key) => (typeof parsed[key] === "number" ? [` · ${parsed[key]} ${key}`] : []))
        .join("");
      return { kind: "preview", text: `${goal}${task}${state}${reason}${notice}${counts}` };
    }
    case "Edit":
      return diffPayload(parsed, args) ?? editPreview(parsed);
    case "Write":
      return isCreatedWriteResult(parsed)
        ? (writePreview(parsed, args) ?? diffPayload(parsed, args))
        : (diffPayload(parsed, args) ?? writePreview(parsed, args));
    case "Read":
      return readPreview(parsed) ?? previewPayload(parsed);
    case "Bash":
      return bashPreview(parsed) ?? previewPayload(parsed);
    case "Skill":
      return skillPreview(parsed) ?? previewPayload(parsed);
    case "ToolSearch":
      return toolSearchPreview(parsed) ?? previewPayload(parsed);
    case "Agent":
      return agentPreview(parsed) ?? previewPayload(parsed);
    case "SendMessage":
      return sendMessagePreview(parsed) ?? previewPayload(parsed);
    case "WebFetch":
      return webFetchPreview(parsed) ?? SAVED_FETCH_PREVIEW;
    case "WebSearch":
      return webSearchPreview(parsed, { args, isError }) ?? previewPayload(parsed);
    case "NotebookEdit":
      return notebookEditPreview(parsed) ?? previewPayload(parsed);
    default:
      return previewPayload(parsed);
  }
}

export function tryParseJson(content: string): unknown | undefined {
  if (content.length === 0) return undefined;
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && trimmed !== "null") return undefined;
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

export function rawTextPreview(content: string, isMcp = false): ToolPayload | null {
  if (content.length === 0) return null;
  if (isMcp) {
    return { kind: "preview", text: formatMcpResultText(content) };
  }
  if (content.includes("\n")) {
    return { kind: "preview", text: trimMultiline(content, 20, 200) };
  }
  return { kind: "preview", text: oneLinePreview(content, 240) };
}

export function diffPayload(result: unknown, args?: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const filePath = readFilePathFromArgs(args);
  const diff = typeof result.diff === "string" ? result.diff : null;
  if (diff && diff.length > 0) {
    return filePath ? { kind: "diff", fragment: diff, filePath } : { kind: "diff", fragment: diff };
  }
  const unified = typeof result.unified_diff === "string" ? result.unified_diff : null;
  if (unified && unified.length > 0) {
    return filePath
      ? { kind: "diff", fragment: unified, filePath }
      : { kind: "diff", fragment: unified };
  }
  return null;
}

export function readFilePathFromArgs(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  const v = args.file_path ?? args.path;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function readPreview(result: unknown): ToolPayload | null {
  // An image read saved without its metadata keeps only the content blocks it returned.
  if (Array.isArray(result) && result.some((block) => isRecord(block) && block.type === "image")) {
    return { kind: "preview", text: "Read image" };
  }
  if (!isRecord(result)) return null;
  if (result.unchanged === true) return { kind: "preview", text: "Unchanged since last read" };
  const kind = typeof result.type === "string" ? result.type : "";
  const sizeBytes = typeof result.bytes === "number" ? result.bytes : undefined;
  const sizeLabel = sizeBytes !== undefined ? formatByteSize(sizeBytes) : null;
  if (kind === "image") {
    return {
      kind: "preview",
      text: `Read image${sizeLabel ? ` (${sizeLabel})` : ""}`,
    };
  }
  if (kind === "pdf") {
    return {
      kind: "preview",
      text: `Read PDF${sizeLabel ? ` (${sizeLabel})` : ""}`,
    };
  }
  if (kind === "notebook") {
    const n = typeof result.numCells === "number" ? result.numCells : null;
    if (n !== null) {
      return {
        kind: "preview",
        text: `Read ${n} ${n === 1 ? "cell" : "cells"}`,
      };
    }
  }
  if (kind === "pdfPages") {
    const n = typeof result.numPages === "number" ? result.numPages : null;
    if (n !== null) {
      return {
        kind: "preview",
        text: `Read ${n} ${n === 1 ? "page" : "pages"}${sizeLabel ? ` (${sizeLabel})` : ""}`,
      };
    }
  }
  const num = typeof result.numLines === "number" ? result.numLines : null;
  if (num === null) return null;
  return {
    kind: "preview",
    text: `Read ${num} ${num === 1 ? "line" : "lines"}`,
  };
}

export function editPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const fp = typeof result.file_path === "string" ? result.file_path : "";
  const replaced = typeof result.replaced === "number" ? result.replaced : null;
  const text =
    replaced !== null
      ? `${replaced} replacement${replaced === 1 ? "" : "s"} in ${fp}`
      : `Updated ${fp}`;
  return text.trim().length === 0 ? null : { kind: "preview", text };
}

export const WRITE_MAX_LINES_TO_RENDER = 10;

function isCreatedWriteResult(result: unknown): boolean {
  return isRecord(result) && result.created === true;
}

export function writeLineCount(
  result: Record<string, unknown>,
  argsContent: string | null,
): number | null {
  if (argsContent !== null) return countLines(argsContent);
  if (typeof result.numLines === "number") return result.numLines;
  if (typeof result.lines === "number") return result.lines;
  return null;
}

export function writePreview(result: unknown, args: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const argFp = isRecord(args) && typeof args.file_path === "string" ? args.file_path : "";
  const fp = typeof result.file_path === "string" ? result.file_path : argFp;
  const argsContent = isRecord(args) && typeof args.content === "string" ? args.content : null;
  const lines = writeLineCount(result, argsContent);
  const bytes = typeof result.bytes_written === "number" ? result.bytes_written : null;

  if (lines !== null && fp.length > 0 && argsContent !== null) {
    return {
      kind: "write",
      filePath: fp,
      numLines: lines,
      content: argsContent,
    };
  }

  let header: string;
  if (lines !== null && fp.length > 0) header = `Wrote ${lines} lines to ${fp}`;
  else if (lines !== null) header = `Wrote ${lines} lines`;
  else if (bytes !== null && fp.length > 0)
    header = `Wrote ${bytes} byte${bytes === 1 ? "" : "s"} to ${fp}`;
  else if (bytes !== null) header = `Wrote ${bytes} bytes`;
  else if (fp.length > 0) header = `Wrote ${fp}`;
  else return null;

  return { kind: "preview", text: header };
}

export function bashPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  if (result.status === "background") {
    return { kind: "hint", text: "Running in the background (↓ to manage)" };
  }
  const summary = isRecord(result.search_summary) ? result.search_summary : null;
  if (summary && typeof summary.lines === "number") {
    const exit = typeof result.exit_code === "number" ? result.exit_code : 0;
    if (exit === 0) {
      const n = summary.lines as number;
      return {
        kind: "preview",
        text: n === 0 ? "0 lines" : `${n} line${n === 1 ? "" : "s"}`,
      };
    }
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : null;
  const stderr = typeof result.stderr === "string" ? result.stderr : null;
  const legacy = typeof result.output === "string" ? result.output : null;
  if (stdout === null && stderr === null && legacy === null) return null;
  const exit = typeof result.exit_code === "number" ? result.exit_code : 0;
  let so = stdout ?? "";
  let se = stderr ?? "";
  if (stdout === null && stderr === null && legacy !== null) {
    if (exit !== 0) {
      so = "";
      se = legacy;
    } else {
      so = legacy;
      se = "";
    }
  }
  se = removeSandboxViolationsBlock(se);
  so = tryFormatJsonContent(withoutBlankEdgeLines(normalizeNewlines(so)));
  se = tryFormatJsonContent(normalizeNewlines(se));
  const noOutputExpected = result.no_output_expected === true;
  const returnCodeInterpretation =
    typeof result.return_code_interpretation === "string"
      ? result.return_code_interpretation
      : undefined;
  if (so.length === 0 && se.length === 0 && exit === 0) {
    return {
      kind: "bash",
      stdout: noOutputExpected ? "Done" : "(No output)",
      stderr: "",
      exitCode: exit,
      ...(noOutputExpected ? { noOutputExpected: true } : {}),
      ...(returnCodeInterpretation !== undefined ? { returnCodeInterpretation } : {}),
    };
  }
  return {
    kind: "bash",
    stdout: so,
    stderr: se,
    exitCode: exit,
    ...(noOutputExpected ? { noOutputExpected: true } : {}),
    ...(returnCodeInterpretation !== undefined ? { returnCodeInterpretation } : {}),
  };
}

export function skillPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  if (result.forked === true) return { kind: "preview", text: "Done" };
  const parts: string[] = ["Successfully loaded skill"];
  const tools = Array.isArray(result.tools) ? result.tools : null;
  if (tools) {
    parts.push(`${tools.length} ${tools.length === 1 ? "tool" : "tools"} allowed`);
  } else if (typeof result.tool_count === "number") {
    const n = result.tool_count;
    parts.push(`${n} ${n === 1 ? "tool" : "tools"} allowed`);
  }
  const model = typeof result.model === "string" ? result.model : "";
  if (model.length > 0) parts.push(model);
  return { kind: "preview", text: parts.join(" · ") };
}

export function toolSearchPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const tools = Array.isArray(result.tools) ? result.tools : null;
  if (!tools) return null;
  const n = tools.length;
  const head = `Found ${n} ${n === 1 ? "tool" : "tools"}`;
  if (tools.length === 0) return { kind: "preview", text: head };
  const names: string[] = [];
  for (const t of tools) {
    if (isRecord(t) && typeof t.name === "string") names.push(t.name);
  }
  if (names.length === 0) return { kind: "preview", text: head };
  const shown = names.slice(0, 10);
  const tail = names.length > shown.length ? `, +${names.length - shown.length} more` : "";
  return { kind: "preview", text: `${head}: ${shown.join(", ")}${tail}` };
}

export function httpCodeTail(code: number | null, codeText: string): string | null {
  if (code === null) return null;
  if (codeText.length > 0) return `(${code} ${codeText})`;
  return `(${code})`;
}

export function webFetchPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const bytes = typeof result.bytes === "number" ? result.bytes : null;
  const code = typeof result.code === "number" ? result.code : null;
  const codeText = typeof result.codeText === "string" ? result.codeText : "";
  const size = bytes !== null ? formatByteSize(bytes) : null;
  const tail = httpCodeTail(code, codeText);
  if (size && tail) return { kind: "preview", text: `Received ${size} ${tail}` };
  if (size) return { kind: "preview", text: `Received ${size}` };
  if (tail) return { kind: "preview", text: `Received ${tail}` };
  return null;
}

/** The call a search result answers: its recorded input, and whether it failed. */
export interface WebSearchCall {
  args?: unknown;
  isError?: boolean;
}

export function webSearchPreview(result: unknown, call: WebSearchCall = {}): ToolPayload | null {
  if (!isRecord(result)) return null;
  if (isHostedSearchSource(result.source)) return hostedSearchPreview(result, call);
  const results = Array.isArray(result.results) ? result.results : null;
  const explicitCount = typeof result.searchCount === "number" ? result.searchCount : null;
  if (!results && explicitCount === null) return null;
  if (results?.length === 1) {
    const first = results[0];
    if (typeof first === "string" && first.startsWith("web_search_unavailable")) {
      return { kind: "preview", text: oneLinePreview(first, 240) };
    }
  }
  const count = explicitCount ?? legacySearchCount(results ?? []);
  const dur = typeof result.durationSeconds === "number" ? result.durationSeconds : 0;
  const time = dur >= 1 ? `${Math.round(dur)}s` : `${Math.round(dur * 1000)}ms`;
  const plural = count === 1 ? "" : "es";
  return { kind: "preview", text: `Did ${count} search${plural} in ${time}` };
}

// A fetch saved without its display metadata keeps only the page text the model read,
// which says nothing of the response's size or status.
const SAVED_FETCH_PREVIEW: ToolPayload = { kind: "preview", text: "Received the page" };

// A search saved without its display metadata keeps only the model-facing text: one
// `Links:` line per search group, and no duration to report.
function savedSearchTextPreview(content: string): ToolPayload {
  const count = Math.max(1, content.match(/^Links: /gm)?.length ?? 0);
  return { kind: "preview", text: `Did ${count} search${count === 1 ? "" : "es"}` };
}

function legacySearchCount(results: unknown[]): number {
  const groups = results.filter((entry) => isRecord(entry) && Array.isArray(entry.content));
  if (groups.length > 0) return groups.length;
  return results.some((entry) => entry != null && entry !== "") ? 1 : 0;
}

function hostedSearchPreview(result: Record<string, unknown>, call: WebSearchCall): ToolPayload {
  const entries = Array.isArray(result.citations) ? result.citations : [];
  const sources = entries.filter(
    (entry): entry is Record<string, unknown> & { url: string } =>
      isRecord(entry) && typeof entry.url === "string",
  );
  // Reading a page or searching inside it cites nothing by itself: the line says what the
  // action did instead of counting sources it never had.
  const action = webSearchAction(call.args ?? result);
  if (isPageAction(action) && sources.length === 0) {
    const text = call.isError
      ? (hostedErrorMessage(result) ?? `${pageActionTitle(action)} failed`)
      : pageActionDone(action);
    return { kind: "preview", text };
  }
  const count = typeof result.resultCount === "number" ? result.resultCount : sources.length;
  const noun = typeof result.resultCount === "number" ? "result" : "source";
  const plural = count === 1 ? "" : "s";
  const duration =
    !isPageAction(action) && typeof result.durationSeconds === "number"
      ? ` in ${formatDurationMs(result.durationSeconds * 1000)}`
      : "";
  const summary = `${count} ${noun}${plural}${duration}`;
  const lines = sources.map((source, index) => {
    const title =
      typeof source.title === "string" && source.title.length > 0 ? `${source.title} — ` : "";
    return `${index + 1}. ${title}${source.url}`;
  });
  return { kind: "preview", text: [summary, ...lines].join("\n") };
}

function hostedErrorMessage(result: Record<string, unknown>): string | null {
  const error = result.error;
  if (typeof error === "string" && error.length > 0) return oneLinePreview(error, 240);
  if (isRecord(error) && typeof error.message === "string" && error.message.length > 0) {
    return oneLinePreview(error.message, 240);
  }
  return null;
}

export function notebookEditPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  if (typeof result.error === "string") {
    return { kind: "preview", text: oneLinePreview(result.error, 240) };
  }
  const cell = typeof result.cell_id === "string" ? result.cell_id : "";
  const newSource = typeof result.new_source === "string" ? result.new_source : "";
  if (cell.length === 0 && newSource.length === 0) return null;
  const header = cell.length === 0 ? "Updated cell" : `Updated cell ${cell}`;
  if (newSource.length === 0) return { kind: "preview", text: header };
  return {
    kind: "preview",
    text: `${header}\n${trimMultiline(newSource, 5, 180)}`,
  };
}

// A SendMessage result is otherwise a bare delivery record. The routing
// warning and the failure reason are the only parts a reader must see, so they
// take the preview line instead of collapsing into a field count.
export function sendMessagePreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const warning = typeof result.warning === "string" ? result.warning.trim() : "";
  if (warning.length > 0) return { kind: "preview", text: oneLinePreview(warning, 240) };
  const reason = typeof result.reason === "string" ? result.reason.trim() : "";
  if (result.delivered === false && reason.length > 0) {
    return { kind: "preview", text: oneLinePreview(reason, 240) };
  }
  return null;
}

export function agentPreview(result: unknown): ToolPayload | null {
  if (!isRecord(result)) return null;
  const status = typeof result.status === "string" ? result.status : "unknown";
  if (status === "completed") {
    const tu = typeof result.totalToolUseCount === "number" ? result.totalToolUseCount : 0;
    const tokens = typeof result.totalTokens === "number" ? result.totalTokens : 0;
    const dur = typeof result.totalDurationMs === "number" ? result.totalDurationMs : 0;
    return {
      kind: "preview",
      text: `Done (${tu} tool use${tu === 1 ? "" : "s"} · ${formatNumberCompact(tokens)} tokens · ${formatDurationMs(dur)})`,
    };
  }
  if (status === "backgrounded") {
    return { kind: "hint", text: "Backgrounded agent (↓ to manage)" };
  }
  const reason =
    typeof result.reason === "string" ? result.reason : "agent dispatch returned no result";
  return { kind: "preview", text: oneLinePreview(reason, 240) };
}

export function previewPayload(result: unknown): ToolPayload | null {
  if (typeof result === "string") {
    return rawTextPreview(result);
  }
  if (Array.isArray(result)) {
    return {
      kind: "preview",
      text: `${result.length} item${result.length === 1 ? "" : "s"}`,
    };
  }
  if (isRecord(result)) {
    if (typeof result.numFiles === "number") {
      return {
        kind: "preview",
        text: `${result.numFiles} file${result.numFiles === 1 ? "" : "s"}`,
      };
    }
    if (Array.isArray(result.matches)) {
      const n = result.matches.length;
      return { kind: "preview", text: `${n} match${n === 1 ? "" : "es"}` };
    }
    if (Array.isArray(result.files)) {
      const n = result.files.length;
      return { kind: "preview", text: `${n} file${n === 1 ? "" : "s"}` };
    }
    if (typeof result.output === "string") {
      const exit = typeof result.exit_code === "number" ? result.exit_code : 0;
      const prefix = exit === 0 ? "" : `exit ${exit}:\n`;
      return {
        kind: "preview",
        text: `${prefix}${trimMultiline(result.output, 20, 200)}`,
      };
    }
    if (typeof result.content === "string") {
      return { kind: "preview", text: oneLinePreview(result.content, 240) };
    }
    if (typeof result.message === "string") {
      return { kind: "preview", text: oneLinePreview(result.message, 240) };
    }
    if (typeof result.error === "string") {
      return { kind: "preview", text: oneLinePreview(result.error, 240) };
    }
    const n = Object.keys(result).length;
    return { kind: "preview", text: `${n} field${n === 1 ? "" : "s"}` };
  }
  if (result === null) return null;
  return { kind: "preview", text: String(result) };
}

export function formatNestedEntry(entry: NestedEntry): [string, string] {
  const label = displayNameFor(entry.toolName, entry.args);
  const inner = summarizeArgs(entry.toolName, entry.args);
  return [label, inner];
}
