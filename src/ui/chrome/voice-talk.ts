import type { ConversationSpeaker } from "@/engine/voice/conversation/contract.ts";
import {
  closesSameUtterance,
  extendsAdjacentUserUtterance,
} from "@/engine/voice/conversation/utterance.ts";
import {
  type VoiceConversationView,
  type VoicePanelLine,
  voicePanelLineTimestamp,
} from "@/store/voice-conversation/index.ts";
import { stringWidth } from "@/terminal-runtime";
import { cellClip } from "@/terminal-runtime/text/cell-clip.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { wrapText } from "@/terminal-runtime/text/plain-wrap.ts";
import { panelRuleSegment } from "@/ui/chrome/string-view-panel.ts";
import { chordsFor } from "@/ui/keys/resolver.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const USER_LABEL = "you";
/** The voice speaks as the product, whichever provider carries the call. */
const VOICE_LABEL = "otherside";
const LABEL_COLUMN = Math.max(stringWidth(USER_LABEL), stringWidth(VOICE_LABEL)) + 2;
/** Below this many text columns the speaker shares the row with the words. */
const NARROWEST_TEXT_COLUMN = 24;
/** The most rows a call's card takes, header included, on a terminal with room for them. */
export const VOICE_TALK_ROWS = 9;
/** Finished lines that still read at full strength; the ones before them dim. */
const RECENT_LINES = 2;

/** How strongly a line reads: the talk in progress, the newest finished lines, the rest. */
type TalkTone = "forming" | "recent" | "older";

function speakerLabel(speaker: ConversationSpeaker): string {
  return speaker === "user" ? USER_LABEL : VOICE_LABEL;
}

function labelStyle(speaker: ConversationSpeaker, tone: TalkTone) {
  const color = speaker === "user" ? Color.primary : Color.success;
  return tone === "older" ? { color, dim: true } : { color, bold: true };
}

function textStyle(tone: TalkTone) {
  return tone === "older" ? { color: Color.muted } : { color: Color.text };
}

/** Where the card stands: hung from a working turn's spinner, or alone above the prompt. */
export type TalkPlacement = "gutter" | "alone";

/** The same word the call's status row opens with. */
const CARD_TITLE = "Call";
/** The most rows one line of talk takes in the card; the transcript panel holds the rest. */
const CARD_LINE_ROWS = 3;
/** Columns of rule after the header's hint, so the hint never ends the row. */
const CARD_RULE_END = 5;

interface CardEdge {
  /** Opens the header row. */
  readonly lead: string;
  /** Sets each line of talk under the header. */
  readonly indent: string;
  readonly leadColor: typeof Color.muted;
}

const CARD_EDGES: Record<TalkPlacement, CardEdge> = {
  gutter: {
    lead: `  ${Glyph.boxSharpBottomLeft}${Glyph.boxHLine} `,
    indent: "     ",
    leadColor: Color.muted,
  },
  alone: {
    lead: `  ${Glyph.boxTopLeft}${Glyph.boxHLine} `,
    indent: "  ",
    leadColor: Color.border,
  },
};

const wrappedLines = new WeakMap<VoicePanelLine, { width: number; rows: string[] }>();

function wrappedTail(line: VoicePanelLine, width: number): string[] {
  const cached = wrappedLines.get(line);
  if (cached?.width === width) return cached.rows;
  // Drop empty paragraph-separator rows before slicing so blank lines neither render nor trigger cut.
  const rows = wrapText(line.text, width)
    .map((row) => row.trimEnd())
    .filter((row) => row.length > 0)
    .slice(-CARD_LINE_ROWS - 1);
  wrappedLines.set(line, { width, rows });
  return rows;
}

interface CardLine {
  readonly rows: string[];
  /** Whether rows of the line were left out. */
  readonly cut: boolean;
}

function prefixEllipsisLeft(row: string, textWidth: number): string {
  if (textWidth <= 2) return row;
  const prefix = `${Glyph.ellipsis} `;
  const budget = textWidth - stringWidth(prefix);
  const points = Array.from(row);
  let start = 0;
  while (start < points.length && stringWidth(points.slice(start).join("")) > budget) {
    start += 1;
  }
  return `${prefix}${points.slice(start).join("")}`;
}

/**
 * One line of talk behind its speaker's bar and name, at most `maxRows` rows: a longer line
 * keeps its end.
 */
function cardLine({ line, tone }: TonedLine, width: number, maxRows: number): CardLine {
  const color = line.speaker === "user" ? Color.primary : Color.success;
  const bar = renderTextWithStyles(Glyph.boxPipeHeavy, { color });
  const forming = tone === "forming";
  const label = speakerLabel(line.speaker);
  // Too narrow for a name column, the bar's color alone says who speaks.
  const named = width - 2 - LABEL_COLUMN >= NARROWEST_TEXT_COLUMN;
  const head = named
    ? renderTextWithStyles(label, labelStyle(line.speaker, tone)) +
      " ".repeat(LABEL_COLUMN - stringWidth(label))
    : "";
  const hang = named ? " ".repeat(LABEL_COLUMN) : "";
  // Reserve one column for the cursor only when the line is actively forming.
  const cursorColumns = forming ? 1 : 0;
  const textWidth = Math.max(1, width - 2 - cursorColumns - (named ? LABEL_COLUMN : 0));
  const wrapped = wrappedTail(line, textWidth);
  const cut = wrapped.length > maxRows;
  const kept = wrapped.slice(-maxRows);
  const cursor = forming ? renderTextWithStyles(Glyph.blockHalf, { color: Color.primary }) : "";
  const rows = kept.map((row, index) => {
    const last = index === kept.length - 1;
    const lead = index === 0 ? head : hang;
    const text = cut && index === 0 ? prefixEllipsisLeft(row, textWidth) : row;
    return `${bar} ${lead}${renderTextWithStyles(text, textStyle(tone))}${last ? cursor : ""}`;
  });
  return { rows, cut };
}

/** What the header may say at its right end, widest first: the keys that open all the talk and hide the card, or the hiding key alone. */
function cardHints(): string[] {
  const transcript = chordsFor("app:toggleTranscript", "app")[0];
  const hide = chordsFor("voice:togglePanel", "voice")[0];
  const expand = transcript ? `${transcript} to expand` : "";
  const conceal = hide ? `${hide} to hide` : "";
  return [[expand, conceal].filter(Boolean).join(Glyph.divider), conceal].filter(Boolean);
}

/** The card's top edge: its title and a rule to the width, the hint set near its end when it fits. */
function cardHeader(edge: CardEdge, width: number): string {
  const head = `${edge.lead}${CARD_TITLE} `;
  const corner = Glyph.boxTopRight;
  const room = width - stringWidth(head) - 2 - CARD_RULE_END - stringWidth(corner);
  const hint = cardHints().find((candidate) => stringWidth(candidate) + 2 <= room);
  const tail = hint ? ` ${hint} ` : "";
  const closing = hint ? CARD_RULE_END : 0;
  const rule = Math.max(
    0,
    width - stringWidth(head) - stringWidth(tail) - closing - stringWidth(corner),
  );
  return cellClip(
    renderTextWithStyles(edge.lead, { color: edge.leadColor }) +
      renderTextWithStyles(`${CARD_TITLE} `, { color: Color.muted, dim: true }) +
      renderTextWithStyles(panelRuleSegment(rule), { color: Color.border }) +
      renderTextWithStyles(tail, { color: Color.muted, dim: true }) +
      renderTextWithStyles(`${panelRuleSegment(closing)}${corner}`, { color: Color.border }),
    width,
  );
}

/** Rows a terminal of `terminalRows` spares the card; a short one keeps the prompt on screen. */
function talkRowBudget(terminalRows: number): number {
  if (terminalRows >= 24) return VOICE_TALK_ROWS;
  return terminalRows >= 16 ? 5 : 1;
}

interface TonedLine {
  readonly line: VoicePanelLine;
  readonly tone: TalkTone;
}

function replacedRecentIndex(
  recent: readonly VoicePanelLine[],
  forming: readonly VoicePanelLine[],
): number {
  const latestUserIndex = recent.findLastIndex((line) => line.speaker === "user");
  if (
    latestUserIndex !== -1 &&
    forming.some((formingLine) => closesSameUtterance(recent[latestUserIndex], formingLine))
  ) {
    return latestUserIndex;
  }
  const lastRecent = recent.at(-1);
  if (lastRecent?.speaker === "user") {
    const now = Date.now();
    const earlier = {
      speaker: lastRecent.speaker,
      text: lastRecent.text,
      turnId: lastRecent.turnId,
      at: voicePanelLineTimestamp(lastRecent),
    };
    if (
      forming.some((formingLine) =>
        extendsAdjacentUserUtterance(earlier, {
          speaker: formingLine.speaker,
          text: formingLine.text,
          turnId: formingLine.turnId,
          at: now,
        }),
      )
    ) {
      return recent.length - 1;
    }
  }
  return -1;
}

function tonedLines(view: VoiceConversationView): { talk: TonedLine[]; mergedCount: number } {
  const recent = view.lines.slice(-VOICE_TALK_ROWS);
  const replaced = replacedRecentIndex(recent, view.forming);
  const keptRecent = replaced === -1 ? recent : recent.filter((_, index) => index !== replaced);
  const mergedCount = recent.length - keptRecent.length;
  const firstRecent = keptRecent.length - RECENT_LINES;
  return {
    mergedCount,
    talk: [
      ...keptRecent.map(
        (line, index): TonedLine => ({ line, tone: index >= firstRecent ? "recent" : "older" }),
      ),
      // Only the line opened last is still being said on screen: one cursor, at the card's end.
      ...view.forming.map(
        (line, index): TonedLine => ({
          line,
          tone: index === view.forming.length - 1 ? "forming" : "recent",
        }),
      ),
    ],
  };
}

/**
 * A running call's newest talk as a card no wider than `width`: none without a call,
 * while its talk is hidden or before anything is said. A header row carries the title, the
 * count of lines left out and the key that reaches them; under it each line stands behind a
 * bar in its speaker's color, newest last, and a rule closes the box. A terminal too short for a header shows the
 * newest line alone.
 */
export function voiceTalkCard(
  view: VoiceConversationView,
  width: number,
  terminalRows: number,
  placement: TalkPlacement,
): string[] {
  if (!view.active || !view.panelVisible) return [];
  const { talk, mergedCount } = tonedLines(view);
  const newest = talk.at(-1);
  if (!newest) return [];
  const columns = Math.max(1, Math.floor(width));
  const edge = CARD_EDGES[placement];
  const textWidth = columns - stringWidth(edge.indent);
  const budget = talkRowBudget(terminalRows);
  if (budget === 1) {
    return cardLine(newest, textWidth, 1).rows.map((row) =>
      cellClip(`${edge.indent}${row}`, columns),
    );
  }
  // The header and the closing rule each take a row.
  const room = Math.max(1, budget - 2);
  const all = newestLines(talk, textWidth, room);
  // Talk left out above takes a row of its own to say so, when the card has more than one.
  const marked = all.leftOut && room > 1;
  const fit = marked ? newestLines(talk, textWidth, room - 1) : all;
  const total = view.lines.length + view.forming.length - mergedCount;
  const shown = marked ? [earlierMark(total - fit.lines), ...fit.rows] : fit.rows;
  const header = cardHeader(edge, columns);
  const rows = [header, ...shown.map((row) => cellClip(`${edge.indent}${row}`, columns))];
  return [...rows, cardFloor(edge, columns)];
}

/** The row that says talk came before, and how many lines of it: it stands over the speakers' names, the card's edge beside it. */
function earlierMark(leftOut: number): string {
  const text = leftOut > 0 ? `${Glyph.ellipsis} +${leftOut} earlier` : Glyph.ellipsis;
  return `${renderTextWithStyles(Glyph.boxPipeHeavy, { color: Color.border })} ${renderTextWithStyles(text, { color: Color.muted })}`;
}

interface NewestLines {
  readonly rows: string[];
  /** Whole lines of talk the rows hold. */
  readonly lines: number;
  /** Whether talk exists above the first row: whole lines, or the start of a held one. */
  readonly leftOut: boolean;
}

/** The newest lines of talk that fit `room` rows, oldest first, each cut to its row limit. */
function newestLines(talk: readonly TonedLine[], width: number, room: number): NewestLines {
  const rows: string[] = [];
  let lines = 0;
  let cut = false;
  for (let index = talk.length - 1; index >= 0; index -= 1) {
    const toned = talk[index];
    if (!toned) break;
    const line = cardLine(toned, width, Math.min(CARD_LINE_ROWS, room));
    if (rows.length + line.rows.length > room) break;
    rows.unshift(...line.rows);
    lines += 1;
    cut ||= line.cut;
  }
  return { rows, lines, leftOut: cut || lines < talk.length };
}

/** The rule that closes the card, under its lines and as wide as they may run. */
function cardFloor(edge: CardEdge, width: number): string {
  const rule = Math.max(0, width - stringWidth(edge.indent) - 2);
  return cellClip(
    renderTextWithStyles(
      `${edge.indent}${Glyph.boxBottomLeft}${panelRuleSegment(rule)}${Glyph.boxBottomRight}`,
      { color: Color.border },
    ),
    width,
  );
}
