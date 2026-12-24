import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, type ColorValue, Glyph, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";
import {
  EXPAND_OUTPUT_HINT,
  readingOf,
  type TranscriptPresentation,
} from "@/ui/transcript/presentation.ts";
import type { SettledEntry, SpokenTaskState } from "@/ui/transcript/settled-entry.ts";
import { userBandRow, userMessageLines } from "@/ui/transcript/user-message-text.ts";

type SpokenEntry = Extract<SettledEntry, { kind: "spoken" }>;
type SpokenTaskEntry = Extract<SettledEntry, { kind: "spoken_task" }>;

const VOICE_MARK = `${Glyph.sineWave} `;
const VOICE_MARK_WIDTH = stringWidth(VOICE_MARK);
const TASK_INDENT = "  ";
const WRITTEN_FOLD_HINT = `Full answer ${EXPAND_OUTPUT_HINT}`;

interface SpokenTaskLook {
  readonly glyph: string;
  readonly color: () => ColorValue;
}

// The theme can change while the session runs, so a row reads its color when it is drawn.
const SPOKEN_TASK_LOOKS: Record<SpokenTaskState, SpokenTaskLook> = {
  running: { glyph: Glyph.bulletHollow, color: () => Color.muted },
  "needs you": { glyph: Glyph.bulletHollow, color: () => Color.warning },
  done: { glyph: Glyph.checkThin, color: () => Color.success },
  failed: { glyph: Glyph.cross, color: () => Color.error },
  stopped: { glyph: Glyph.circledSlash, color: () => Color.warning },
};

/**
 * A line said aloud in a spoken conversation, under the voice mark: the user's on the band
 * a user message wears, the model's as prose. What came in writing beyond the words said
 * folds under them in the compact reading and opens in an expanded one.
 */
export function spokenEntryLines(
  entry: SpokenEntry,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const said = saidRows(entry, width);
  const written = writtenRows(entry.written, width, presentation);
  const apart = said.length > 0 && written.length > 0 && readingOf(presentation) === "expanded";
  return apart ? [...said, "", ...written] : [...said, ...written];
}

/** A helper a spoken request started, as one row: its title and where it stands. */
export function spokenTaskEntryLines(entry: SpokenTaskEntry, width: number): string[] {
  const look = SPOKEN_TASK_LOOKS[entry.state];
  const prefix = `${TASK_INDENT}${look.glyph} `;
  const styledPrefix =
    TASK_INDENT + renderTextWithStyles(`${look.glyph} `, { color: look.color() });
  const text =
    renderTextWithStyles(entry.title, { color: Color.text }) +
    renderTextWithStyles(`${Glyph.divider}${entry.state}`, { color: Color.muted });
  const continuation = " ".repeat(stringWidth(prefix));
  return wrapProse(text, Math.max(1, width - stringWidth(prefix))).map(
    (row, index) => `${index === 0 ? styledPrefix : continuation}${row}`,
  );
}

/**
 * Whether the entry hangs under the row before it rather than opening a block: a helper's
 * row always does, and so does the fold of a written part that has no words said above it.
 */
export function spokenEntryAttaches(
  entry: SettledEntry,
  presentation: TranscriptPresentation,
): boolean {
  if (entry.kind === "spoken_task") return true;
  return (
    entry.kind === "spoken" && entry.said.length === 0 && readingOf(presentation) === "compact"
  );
}

function saidRows(entry: SpokenEntry, width: number): string[] {
  if (entry.said.length === 0) return [];
  if (entry.speaker === "user") return userSaidRows(entry.said, width);
  return modelSaidRows(entry.said, width);
}

function userSaidRows(text: string, width: number): string[] {
  return userMessageLines(text, width).map((line, index) =>
    userBandRow(line, index === 0 ? VOICE_MARK : " ".repeat(VOICE_MARK_WIDTH), width, Color.user),
  );
}

function modelSaidRows(text: string, width: number): string[] {
  const mark = renderTextWithStyles(VOICE_MARK, { color: Color.assistant });
  const indent = " ".repeat(VOICE_MARK_WIDTH);
  const body = renderMarkdownLines(text, Math.max(1, width - VOICE_MARK_WIDTH));
  return body.map((row, index) => (index === 0 ? mark : indent) + row);
}

function writtenRows(
  written: string,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  if (written.length === 0) return [];
  if (readingOf(presentation) === "compact") {
    const hint = renderTextWithStyles(WRITTEN_FOLD_HINT, { color: Color.muted });
    return [renderTextWithStyles(GUTTER_HEAD, { color: Color.muted }) + hint];
  }
  const indent = " ".repeat(VOICE_MARK_WIDTH);
  return renderMarkdownLines(written, Math.max(1, width - VOICE_MARK_WIDTH)).map(
    (row) => indent + row,
  );
}
