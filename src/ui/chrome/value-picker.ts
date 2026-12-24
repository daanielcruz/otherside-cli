import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { lookupKey } from "@/ui/keys/resolver.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/**
 * A row value that is one of a fixed set. On the row with the cursor it sits between
 * two angle marks, which say that left and right step it; on every other row it reads
 * alone. A space keeps each mark apart from the value, so the value stays one word.
 */
const OPEN_MARK = `${Glyph.angleQuoteLeft} `;
const CLOSE_MARK = ` ${Glyph.angleQuoteRight}`;

export interface PickerValueSpec {
  value: string;
  selected: boolean;
  color: TerminalColor;
}

/**
 * Cells the value takes at its widest: the longest choice with its marks. A row that
 * places anything after the value pads it to this, so stepping and moving the cursor
 * never shift what follows.
 */
export function pickerSlotWidth(choices: readonly string[]): number {
  let widest = 0;
  for (const choice of choices) widest = Math.max(widest, stringWidth(choice));
  return widest + stringWidth(OPEN_MARK) + stringWidth(CLOSE_MARK);
}

/**
 * The value as drawn in `room` cells. A value wider than its room is cut with an
 * ellipsis inside the marks, so the row still says it can be stepped.
 */
export function renderPickerValue(spec: PickerValueSpec, room: number): string {
  if (!spec.selected) {
    return cellClip(renderTextWithStyles(spec.value, { color: spec.color }), room);
  }
  const marks = stringWidth(OPEN_MARK) + stringWidth(CLOSE_MARK);
  const value = renderTextWithStyles(spec.value, { color: spec.color });
  const mark = (text: string) => renderTextWithStyles(text, { color: Color.muted });
  if (room <= marks) return cellClip(mark(OPEN_MARK) + value + mark(CLOSE_MARK), room);
  return mark(OPEN_MARK) + cellClip(value, room - marks) + mark(CLOSE_MARK);
}

/**
 * Which way a press steps a picker's value, or null when it is not a step. The
 * binding table's `config` context owns the arrows for a value row, ahead of the
 * panel reading them as levels.
 */
export function pickerStepDirection(key: KeyEventData): 1 | -1 | null {
  const resolved = lookupKey({ key, contexts: ["config"] });
  if (resolved.kind !== "action" || resolved.action !== "config:stepValue") return null;
  return key.name === "left" ? -1 : 1;
}
