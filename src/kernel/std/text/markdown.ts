import { marked } from "marked";

let markedConfigured = false;

export function configureMarked(): void {
  if (markedConfigured) return;
  markedConfigured = true;
  marked.use({
    tokenizer: {
      del() {
        return undefined;
      },
    },
  });
}

const SERVER_BUILTIN_TOOL_MARKER = "**🌐 Z.ai Built-in Tool:";
const COMPLETE_SERVER_BUILTIN_TOOL_AT_START_RE =
  /^\*\*🌐 Z\.ai Built-in Tool:\s*([^\n*]+?)\*\*\s*\n+\*\*Input:\*\*\s*\n+```json\n([\s\S]*?)\n```\s*\n+\*Executing on server\.\.\.\*\s*\n+\*\*Output:\*\*\s*\n+\*\*[^\n*]+?_result_summary:\*\*\s*([^\n]*)(?:\n[ \t]*|$)/;
const PARTIAL_SERVER_BUILTIN_TOOL_HEADER_RE = /^\*\*🌐 Z\.ai Built-in Tool:\s*([^\n*]+?)\*\*/;
const PARTIAL_SERVER_BUILTIN_TOOL_INPUT_RE = /\*\*Input:\*\*\s*\n+```json\n([\s\S]*?)(?:\n```|$)/;

export interface ServerBuiltinToolSegment {
  kind: "tool";
  rawName: string;
  rawInput: string;
  rawSummary: string | null;
  status: "running" | "done";
}

export type AssistantTextSegment = { kind: "text"; text: string } | ServerBuiltinToolSegment;

export function parseServerBuiltinToolSegments(text: string): AssistantTextSegment[] {
  if (!text.includes(SERVER_BUILTIN_TOOL_MARKER)) {
    return [{ kind: "text", text }];
  }
  const segments: AssistantTextSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const markerIdx = text.indexOf(SERVER_BUILTIN_TOOL_MARKER, cursor);
    if (markerIdx === -1) {
      segments.push({ kind: "text", text: text.slice(cursor) });
      break;
    }
    if (markerIdx > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, markerIdx) });
    }
    const rest = text.slice(markerIdx);
    const completeMatch = COMPLETE_SERVER_BUILTIN_TOOL_AT_START_RE.exec(rest);
    if (completeMatch) {
      segments.push({
        kind: "tool",
        rawName: (completeMatch[1] ?? "").trim(),
        rawInput: (completeMatch[2] ?? "").trim(),
        rawSummary: (completeMatch[3] ?? "").trim(),
        status: "done",
      });
      cursor = markerIdx + completeMatch[0].length;
      continue;
    }
    const nextMarker = text.indexOf(
      SERVER_BUILTIN_TOOL_MARKER,
      markerIdx + SERVER_BUILTIN_TOOL_MARKER.length,
    );
    const partialSlice = nextMarker === -1 ? rest : text.slice(markerIdx, nextMarker);
    const headerMatch = PARTIAL_SERVER_BUILTIN_TOOL_HEADER_RE.exec(partialSlice);
    if (!headerMatch) {
      segments.push({ kind: "text", text: partialSlice });
      cursor = nextMarker === -1 ? text.length : nextMarker;
      continue;
    }
    const inputMatch = PARTIAL_SERVER_BUILTIN_TOOL_INPUT_RE.exec(partialSlice);
    segments.push({
      kind: "tool",
      rawName: (headerMatch[1] ?? "").trim(),
      rawInput: (inputMatch?.[1] ?? "").trim(),
      rawSummary: null,
      status: "running",
    });
    cursor = nextMarker === -1 ? text.length : nextMarker;
  }
  return segments;
}

function completedServerBuiltinToolPrefixLength(source: string): number | null {
  let offset = 0;
  while (source.startsWith(SERVER_BUILTIN_TOOL_MARKER, offset)) {
    const match = COMPLETE_SERVER_BUILTIN_TOOL_AT_START_RE.exec(source.slice(offset));
    if (!match) return null;
    offset += match[0].length;
  }
  return offset > 0 ? offset : null;
}

function stablePlainMarkdownAdvance(tail: string): number {
  const tokens = marked.lexer(tail);
  let lastIdx = tokens.length - 1;
  while (lastIdx >= 0 && tokens[lastIdx]?.type === "space") lastIdx--;
  let advance = 0;
  for (let i = 0; i < lastIdx; i++) advance += tokens[i]?.raw.length ?? 0;
  return advance;
}

export function stableMarkdownLength(source: string, prevStableLength: number): number {
  configureMarked();
  const boundary = Math.min(Math.max(0, prevStableLength), source.length);
  const tail = source.slice(boundary);
  if (tail.length === 0) return boundary;
  const markerIdx = tail.indexOf(SERVER_BUILTIN_TOOL_MARKER);
  if (markerIdx > 0) {
    return boundary + markerIdx;
  }
  if (markerIdx === 0) {
    const afterToolsOffset = completedServerBuiltinToolPrefixLength(tail);
    if (afterToolsOffset === null) return boundary;
    const postToolTail = tail.slice(afterToolsOffset);
    if (postToolTail.length === 0) return boundary;
    const nextMarker = postToolTail.indexOf(SERVER_BUILTIN_TOOL_MARKER);
    if (nextMarker !== -1) {
      return nextMarker > 0 ? boundary + afterToolsOffset + nextMarker : boundary;
    }
    const postAdvance = stablePlainMarkdownAdvance(postToolTail);
    return postAdvance > 0 ? boundary + afterToolsOffset + postAdvance : boundary;
  }
  const advance = stablePlainMarkdownAdvance(tail);
  return advance > 0 ? boundary + advance : boundary;
}
