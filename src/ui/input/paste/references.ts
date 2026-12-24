import { createHash } from "node:crypto";
import stripAnsi from "strip-ansi";
import {
  formatImageRef,
  formatTruncatedRef,
  imageRefMatches,
  parsePasteReferences,
  type RefMatch,
  textRefMatches,
  truncatedRefMatches,
} from "@/kernel/std/paste/ref.ts";
import type { ImageDimensions, ImageMediaType } from "@/kernel/std/types/image.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";

export const PASTE_THRESHOLD = 800;
const MAX_INLINE_PASTE_LINE_BREAKS = 2;
const SURROUNDING_TERMINAL_ROWS = 10;

export function shouldCollapsePastedText(text: string, terminalRows: number): boolean {
  const lineBreaks = text.match(/\n/g)?.length ?? 0;
  const maxInlineLineBreaks = Math.min(
    terminalRows - SURROUNDING_TERMINAL_ROWS,
    MAX_INLINE_PASTE_LINE_BREAKS,
  );
  return text.length > PASTE_THRESHOLD || lineBreaks > maxInlineLineBreaks;
}

// Pasted text is normalized before touching the buffer: NFC keeps offsets
// aligned with grapheme/width math for decomposed input (e.g. NFD from macOS
// file dialogs), escape codes are stripped, CR/CRLF become LF, and tabs
// expand to four spaces so no control byte can corrupt wrap-width math or the
// painted rows.
export function normalizePastedText(pasted: string): string {
  return stripAnsi(pasted.normalize("NFC")).replace(/\r\n?/g, "\n").replaceAll("\t", "    ");
}

// Programmatic buffer fills (history restore, queued sends) can exceed what
// the input area renders responsively. Above the threshold the middle of the
// text moves into the paste store behind a truncated-text reference and only
// a short head/tail preview stays editable; the reference re-expands to the
// full text on submit.
export const INPUT_TRUNCATION_THRESHOLD = 10_000;
const INPUT_PREVIEW_LENGTH = 1_000;

export function maybeTruncateBuffer(text: string, store: Pick<PasteStore, "add">): string | null {
  if (text.length <= INPUT_TRUNCATION_THRESHOLD) return null;
  const headLength = Math.floor(INPUT_PREVIEW_LENGTH / 2);
  const tailLength = Math.floor(INPUT_PREVIEW_LENGTH / 2);
  const head = text.slice(0, headLength);
  const tail = text.slice(-tailLength);
  const middle = text.slice(headLength, -tailLength);
  const { id } = store.add({ type: "text", content: middle });
  return head + formatTruncatedRef(id, middle) + tail;
}

export function refEndingAt(text: string, cursor: number): { start: number; end: number } | null {
  if (cursor <= 0) return null;
  for (const ref of parsePasteReferences(text)) {
    if (ref.end === cursor) return { start: ref.start, end: ref.end };
  }
  return null;
}

export function refStartingAt(text: string, cursor: number): { start: number; end: number } | null {
  for (const ref of parsePasteReferences(text)) {
    if (ref.start === cursor) return { start: ref.start, end: ref.end };
  }
  return null;
}

export function textRefEndingAt(text: string, cursor: number): RefMatch | null {
  return textRefMatches(text).find((ref) => ref.end === cursor) ?? null;
}

// References are atomic for word operations too: an offset strictly inside
// one snaps to the requested edge so a word delete never leaves half a chip.
export function snapOutOfRef(text: string, offset: number, toward: "start" | "end"): number {
  for (const ref of parsePasteReferences(text)) {
    if (offset > ref.start && offset < ref.end) return toward === "start" ? ref.start : ref.end;
  }
  return offset;
}

export function joinWithLeadingSpace(
  buffer: string,
  cursor: number,
  placeholder: string,
): { next: string; insertedLength: number } {
  const prev = cursor > 0 ? buffer.charAt(cursor - 1) : "";
  const needsSpace = prev.length > 0 && !/\s/.test(prev) && refEndingAt(buffer, cursor) === null;
  const insert = needsSpace ? ` ${placeholder}` : placeholder;
  return {
    next: buffer.slice(0, cursor) + insert + buffer.slice(cursor),
    insertedLength: insert.length,
  };
}

export interface ExpandResult {
  blocks: ContentBlock[];
  text: string;
}

/**
 * The typed line with every pasted text in place of its placeholder. Image
 * placeholders stay: an image becomes a content block, never inline text.
 */
export function expandPastedText(text: string, store: Pick<PasteStore, "get">): string {
  const matches = [...textRefMatches(text), ...truncatedRefMatches(text)].sort(
    (a, b) => b.start - a.start,
  );
  let expanded = text;
  for (const match of matches) {
    const stored = store.get(match.id);
    if (stored?.type !== "text") continue;
    expanded = expanded.slice(0, match.start) + stored.content + expanded.slice(match.end);
  }
  return expanded;
}

const PASTED_CONTENT_FENCE_ID_LENGTH = 4;

// A `<` that starts something reading as a pasted-content tag — opening or
// closing, any letter case, any connector between the two words — unless it is
// already escaped. Matching it in pasted or typed text keeps that text from
// opening or closing a fence of its own.
const PASTED_CONTENT_TAG_START =
  /<(?!\\)(?=[^A-Za-z0-9_\-<>]*pasted[\p{Pc}\p{Pd}]content(?:[^A-Za-z0-9_-]|$))/giu;

/** One id per session; both tags of every fenced paste carry it. */
export function pastedContentFenceId(sessionId: string): string {
  return createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, PASTED_CONTENT_FENCE_ID_LENGTH);
}

export function escapePastedContentTags(text: string): string {
  return text.replace(PASTED_CONTENT_TAG_START, "<\\");
}

function fencePastedText(content: string, fenceId: string): string {
  const escaped = escapePastedContentTags(content);
  const body = escaped.endsWith("\n") ? escaped : `${escaped}\n`;
  return `\n\n<pasted_content id="${fenceId}">\n${body}</pasted_content id="${fenceId}">\n`;
}

/**
 * The model's view of the typed line: text runs become text blocks and images
 * become image blocks. On a prompt (not a typed slash command) every collapsed
 * paste travels fenced in `<pasted_content>` tags, and tag look-alikes in the
 * rest of the text are escaped. `text` is the same line as the user wrote it,
 * pastes in place and unfenced.
 */
export function expandToContentBlocks(
  text: string,
  store: Pick<PasteStore, "get">,
  sessionId: string,
): ExpandResult {
  const fenceId = text.trimStart().startsWith("/") ? null : pastedContentFenceId(sessionId);
  const blocks: ContentBlock[] = [];
  let plainText = "";
  let typed = "";
  let run = "";
  let runEndsInFence = false;
  const appendToRun = (piece: string, fenced: boolean): void => {
    if (piece.length === 0) return;
    const separator = runEndsInFence && !piece.startsWith("\n") ? "\n" : "";
    run += separator + piece;
    runEndsInFence = fenced;
  };
  // Typed stretches are escaped whole, so a look-alike split across a
  // placeholder boundary is still caught.
  const appendTyped = (piece: string): void => {
    typed += piece;
    plainText += piece;
  };
  const flushTyped = (): void => {
    appendToRun(fenceId === null ? typed : escapePastedContentTags(typed), false);
    typed = "";
  };
  const flushRun = (): void => {
    flushTyped();
    if (run.length > 0) blocks.push({ type: "text", text: run });
    run = "";
    runEndsInFence = false;
  };

  type Match = { kind: "image" | "pasted" | "truncated"; id: number; start: number; end: number };
  const matches: Match[] = [
    ...imageRefMatches(text).map((m) => ({ kind: "image" as const, ...m })),
    ...textRefMatches(text).map((m) => ({ kind: "pasted" as const, ...m })),
    ...truncatedRefMatches(text).map((m) => ({ kind: "truncated" as const, ...m })),
  ];
  matches.sort((a, b) => a.start - b.start);

  let cursor = 0;
  for (const match of matches) {
    appendTyped(text.slice(cursor, match.start));
    cursor = match.end;
    const stored = store.get(match.id);
    if (!stored) {
      appendTyped(text.slice(match.start, match.end));
    } else if (match.kind === "image" && stored.type === "image" && stored.mediaType) {
      flushRun();
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: stored.mediaType as ImageMediaType,
          data: stored.content,
        },
        ...(stored.dimensions ? { dimensions: stored.dimensions as ImageDimensions } : {}),
      });
      plainText += formatImageRef(match.id);
    } else if (match.kind === "pasted" && stored.type === "text" && fenceId !== null) {
      flushTyped();
      appendToRun(fencePastedText(stored.content, fenceId), true);
      plainText += stored.content;
    } else if (match.kind !== "image" && stored.type === "text") {
      appendTyped(stored.content);
    }
  }
  appendTyped(text.slice(cursor));
  flushRun();
  if (blocks.length === 0 && text.length > 0) {
    blocks.push({ type: "text", text });
    plainText = text;
  }
  return { blocks, text: plainText };
}
