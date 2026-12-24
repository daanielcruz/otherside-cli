import {
  computeItemCountWindow,
  computeListWindow,
  computeRowBudgetWindow,
} from "@/kernel/std/list-window.ts";
import { clamp } from "@/kernel/std/math.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { exitHintStore } from "@/store/exit-hint/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import {
  type PanelHeader,
  panelCommandBarLine,
  panelHasTabs,
  panelTitleRowLine,
} from "@/ui/chrome/panel-header.ts";
import { HINT_JOINER } from "@/ui/chrome/panel-hints.ts";
import { EXIT_HINTS } from "@/ui/chrome/status/string-view-status-bar.ts";
import { pickerSlotWidth, renderPickerValue } from "@/ui/chrome/value-picker.ts";
import { lookupKey } from "@/ui/keys/resolver.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/**
 * Pure line builders for the string-view footer panels. Each returns the exact
 * `string[]` a panel occupies in the inline flow, so a panel replaces the footer
 * without absolute compositing. Styling flows through `renderTextWithStyles`; the
 * geometry (marker gutter, label column, tab chips, search frame, list window)
 * mirrors the shared panel surface so every ported panel shares one layout law.
 */

const CONTENT_PAD_X = 2;
const ROW_LABEL_WIDTH = 34;
/** Columns between the widest label of a list and the value column it sets. */
const LABEL_COLUMN_GAP = 4;
/** Fewest cells a value may have beside its label before every row of the list stacks. */
const MIN_VALUE_BESIDE_LABEL = 12;
/** Columns a stacked value sits in from its label. */
const STACKED_VALUE_INDENT = 2;
/** What trails a row that opens a panel of its own, a space apart from the text it follows. */
const OPENS_PANEL_MARK = ` ${Glyph.angleQuoteRight}`;
const PICKER_ROWS = 3;
const STRING_VIEW_SHELL_ROWS = 7;
/** Row count to assume for a terminal that does not report its own. */
export const FALLBACK_TERMINAL_ROWS = 24;
/** Column count to assume before the first frame has been drawn at a real width. */
export const FALLBACK_TERMINAL_COLUMNS = 80;
const WINDOW_OVERFLOW_INDICATOR_ROWS = 2;

/** The inset every panel's content sits at; a composed frame aligns to it. */
export const CONTENT_INDENT = " ".repeat(CONTENT_PAD_X);

/**
 * Columns a panel's body has at a frame of `width`. A caller composing lines of
 * its own asks here rather than restating the inset, so a body built outside the
 * builder still ends where the rows inside it do.
 */
export function panelContentWidth(width: number): number {
  return Math.max(1, Math.floor(width) - CONTENT_PAD_X * 2);
}

export interface PanelSearch {
  query: string;
  placeholder: string;
  focused: boolean;
  /** Caret position in code points; absent means end-of-query. */
  cursorOffset?: number;
}

export interface PanelRowSpec {
  label: string;
  /**
   * Pre-styled display for the label column, placed verbatim (e.g. a multi-color
   * row where one label color cannot express it). `label` stays the plain text used
   * for the column width math.
   */
  styledLabel?: string | undefined;
  labelSuffix?: string | undefined;
  labelSuffixWidth?: number | undefined;
  value?: string | undefined;
  description?: string | undefined;
  descriptionPlacement?: "after-value" | "after-label" | undefined;
  selected?: boolean | undefined;
  active?: boolean | undefined;
  muted?: boolean | undefined;
  valueColor?: TerminalColor | undefined;
  /**
   * Every value the row can step to, as drawn. Present, the value is a picker: the
   * row with the cursor marks it as one that left and right change, and the
   * description holds its column whichever choice is showing.
   */
  choices?: readonly string[] | undefined;
  /** The row opens a panel of its own; a dim mark trails its value, or its label when it has none. */
  opensPanel?: boolean | undefined;
}

export interface PanelPickerRowSpec {
  label: string;
  /** Trailing detail rendered dim after the label — origin, tags, counts. */
  labelMeta?: string | undefined;
  description?: string | undefined;
  /** Columns the description row is inset; 2 aligns under the marker gutter. */
  descriptionIndent?: number | undefined;
  selected?: boolean | undefined;
  marker?: string | undefined;
  /** Overrides the label hue where the row's own state outranks the cursor (e.g. installed). */
  labelColor?: TerminalColor | undefined;
  labelBold?: boolean | undefined;
  labelItalic?: boolean | undefined;
  rows?: number | undefined;
}

export interface FooterPanelSpec extends PanelHeader {
  command?: string | undefined;
  subtitle?: string | undefined;
  subtitleSuffix?: string | undefined;
  search?: PanelSearch | undefined;
  searchMarginTop?: number | undefined;
  searchMarginBottom?: number | undefined;
  footerHints?: [string, string][] | undefined;
  footerPaddingX?: number | undefined;
  footerMarginTop?: number | undefined;
  /** Absent, hints render italic; a prompt awaiting a decision sets them upright. */
  footerItalic?: boolean | undefined;
  inputGuide?: string | undefined;
  accent?: TerminalColor | undefined;
  titleColor?: TerminalColor | undefined;
  flushTop?: boolean | undefined;
  /**
   * Columns every row under the rule sits in from the frame's left edge; the rule
   * itself always spans the frame. Absent, rows take the shared two-column inset.
   */
  paddingX?: number | undefined;
  /**
   * Columns body rows sit in; absent, the same as `paddingX`. A body that runs some
   * rows edge to edge sets it to 0 and places the others itself.
   */
  bodyPaddingX?: number | undefined;
  /**
   * Rows the panel may occupy (typically `ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS`).
   * A body longer than the frame allows is clipped with an overflow marker so no panel
   * can silently push its header off screen.
   */
  maxRows: number;
  /**
   * True when the panel holds the whole frame, so no prompt or status sits below it
   * and the rows normally reserved for them are the panel's to use.
   */
  fullscreen?: boolean | undefined;
  /**
   * When set, `body` scrolls via `scrollBodyLines` at this offset instead of
   * clipping from the top, announcing hidden lines above and below.
   */
  scrollOffset?: number | undefined;
  body: string[];
}

export interface ListPanelSpec {
  /** Plain text rendered on one muted line below the focused item. */
  focusedDetail?: string;
  command?: string | undefined;
  title: string;
  subtitle?: string | undefined;
  items: (PanelRowSpec & { id: string })[];
  cursor: number;
  maxRows: number;
  /** Item-count policy cap, reduced further when the frame is short; includes a position counter. */
  visibleCount?: number | undefined;
  search?: PanelSearch | undefined;
  searchMarginTop?: number | undefined;
  searchMarginBottom?: number | undefined;
  footerHints?: [string, string][] | undefined;
  rowWidth?: number | undefined;
  emptyLabel?: string | undefined;
  /** False while another surface (such as the search box) holds focus, hiding the row cursor. */
  listFocused?: boolean | undefined;
  /** Lines drawn below the header/search box and above the list rows. */
  bodyPrefix?: readonly string[] | undefined;
  /**
   * Lines drawn under the rows and above the footer, for a list that carries a
   * fixed panel of its own below itself. They share the body's budget with the
   * selected row; when space is scarce, trailing suffix lines take priority over
   * leading context and list overflow markers.
   */
  bodySuffix?: readonly string[] | undefined;
}

export function renderFooterPanel(spec: FooterPanelSpec, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  const {
    effective,
    maxTotal,
    showRule,
    showTrailingBlank,
    compactSearch,
    contentMargin,
    bodyBudget,
  } = resolveFooterPanelLayout(spec, spec.maxRows, w);
  const hue = effective.accent;
  const headlineColor = effective.titleColor ?? effective.accent;
  const paddingX = effective.paddingX ?? CONTENT_PAD_X;
  const indent = " ".repeat(paddingX);
  const lines: string[] = [];

  if (effective.command !== undefined) {
    lines.push(panelCommandBarLine(effective.command, w));
    lines.push("");
  }

  if (showRule) {
    lines.push(
      hue === undefined
        ? Glyph.boxHLine.repeat(w)
        : renderTextWithStyles(Glyph.boxHLine.repeat(w), { color: hue }),
    );
  }

  if (effective.title !== undefined || panelHasTabs(effective)) {
    lines.push(panelTitleRowLine(effective, headlineColor, indent));
  }

  if (effective.subtitle) {
    lines.push("");
    lines.push(
      indent +
        renderTextWithStyles(effective.subtitle, { bold: true }) +
        (effective.subtitleSuffix === undefined
          ? ""
          : renderTextWithStyles(effective.subtitleSuffix, { color: Color.muted })),
    );
  }

  if (effective.search !== undefined) {
    for (let row = 0; row < (effective.searchMarginTop ?? 0); row++) lines.push("");
    if (compactSearch) {
      lines.push(indent + searchContent(effective.search, Math.max(1, w - paddingX * 2)));
    } else {
      for (const line of searchBoxLines(effective.search, w, paddingX)) lines.push(line);
    }
    for (let row = 0; row < (effective.searchMarginBottom ?? 1); row++) lines.push("");
  }

  for (let row = 0; row < contentMargin; row++) lines.push("");
  const bodyPadX = effective.bodyPaddingX ?? paddingX;
  const bodyIndent = " ".repeat(bodyPadX);
  const bodyWidth = Math.max(1, w - bodyPadX * 2);
  for (const line of fittedBody(effective, bodyBudget, bodyWidth)) lines.push(bodyIndent + line);

  const exitHint = armedPanelExitHint();
  const hasHints = effective.footerHints !== undefined && effective.footerHints.length > 0;
  if (effective.inputGuide) {
    lines.push("");
    lines.push(
      indent +
        renderTextWithStyles(truncateEllipsis(exitHint ?? effective.inputGuide, w - paddingX * 2), {
          color: Color.muted,
          italic: true,
        }),
    );
  }

  if (hasHints) {
    const marginTop = effective.footerMarginTop ?? 1;
    for (let row = 0; row < marginTop; row++) lines.push("");
    if (exitHint !== null && !effective.inputGuide) {
      const footerPad = " ".repeat(effective.footerPaddingX ?? paddingX);
      lines.push(
        footerPad +
          renderTextWithStyles(
            truncateEllipsis(exitHint, Math.max(1, w - (effective.footerPaddingX ?? paddingX) * 2)),
            { color: Color.muted, italic: effective.footerItalic !== false },
          ),
      );
    } else {
      lines.push(...footerHintsLines(effective, w));
    }
  } else if (exitHint !== null && !effective.inputGuide) {
    lines.push("");
    lines.push(
      indent +
        renderTextWithStyles(truncateEllipsis(exitHint, w - paddingX * 2), {
          color: Color.muted,
          italic: effective.footerItalic !== false,
        }),
    );
  }

  if (showTrailingBlank && lines.length < maxTotal) lines.push("");
  // Row-width law: a row wider than the frame breaks physically in the terminal
  // and desynchronizes the writer's row accounting, ghosting neighbouring rows.
  return lines.slice(0, maxTotal).map((line) => cellClip(line, w));
}

function armedPanelExitHint(): string | null {
  const hint = exitHintStore.getState();
  return hint.armed ? EXIT_HINTS[hint.chord] : null;
}

/** Rows the frame spends on everything that is not body, at the width it draws. */
function footerPanelChromeRows(
  spec: FooterPanelSpec,
  contentMargin: number,
  width: number,
  showRule = true,
  showTrailingBlank = true,
  compactSearch = false,
): number {
  let rows = (showRule ? 1 : 0) + contentMargin + (showTrailingBlank ? 1 : 0);
  if (spec.command !== undefined) rows += 2;
  if (spec.title !== undefined || panelHasTabs(spec)) rows += 1;
  if (spec.subtitle) rows += 2;
  if (spec.search !== undefined) {
    rows += (compactSearch ? 1 : 3) + (spec.searchMarginTop ?? 0) + (spec.searchMarginBottom ?? 1);
  }
  const exitHint = armedPanelExitHint();
  const hasHints = spec.footerHints !== undefined && spec.footerHints.length > 0;
  if (spec.inputGuide) rows += 2;
  if (hasHints) {
    // Hints wrap rather than clip, so how many rows they take is a question about
    // the width. Counting them as one would spend rows the frame does not have.
    const hintRows =
      exitHint !== null && !spec.inputGuide ? 1 : footerHintsLines(spec, width).length;
    rows += (spec.footerMarginTop ?? 1) + hintRows;
  } else if (exitHint !== null && !spec.inputGuide) {
    rows += 2;
  }
  return rows;
}

function contentMarginRows(spec: FooterPanelSpec): number {
  if (spec.search !== undefined) return 0;
  if (spec.subtitle) return 1;
  return spec.flushTop ? 0 : 1;
}

/**
 * Total rows a panel may paint in a terminal of `terminalRows`. Non-fullscreen
 * panels yield `STRING_VIEW_SHELL_ROWS` to the prompt and status dock below.
 */
export function footerPanelMaxRows(
  spec: Pick<FooterPanelSpec, "fullscreen">,
  terminalRows: number,
): number {
  return Math.max(1, Math.floor(terminalRows) - shellReserveRows(spec));
}

function resolveFooterPanelLayout(spec: FooterPanelSpec, terminalRows: number, width: number) {
  const maxTotal = footerPanelMaxRows(spec, terminalRows);
  const effective: FooterPanelSpec = { ...spec };
  let showRule = true;
  let showTrailingBlank = true;
  let compactSearch = false;
  const chromeRows = () =>
    footerPanelChromeRows(
      effective,
      contentMarginRows(effective),
      width,
      showRule,
      showTrailingBlank,
      compactSearch,
    );
  // Keep 80x24+ layouts identical; on shorter terminals shed optional chrome so
  // content gets at least 3 rows before items are squeezed out.
  const targetBody = maxTotal < FALLBACK_TERMINAL_ROWS - STRING_VIEW_SHELL_ROWS ? 3 : 1;
  const needsRoom = () => chromeRows() + targetBody > maxTotal;
  const needsMin = () => chromeRows() + 1 > maxTotal;

  if (needsRoom()) {
    effective.searchMarginTop = 0;
    effective.searchMarginBottom = 0;
    effective.footerMarginTop = 0;
    effective.flushTop = true;
  }
  if (needsRoom()) showTrailingBlank = false;
  if (needsRoom() && effective.search !== undefined) compactSearch = true;
  if (needsRoom()) effective.command = undefined;
  if (
    needsMin() &&
    effective.search !== undefined &&
    !effective.search.focused &&
    effective.search.query === ""
  ) {
    effective.search = undefined;
  }
  if (needsMin()) {
    effective.footerHints = undefined;
    effective.inputGuide = undefined;
  }
  if (needsMin()) effective.subtitle = undefined;
  if (needsMin()) effective.search = undefined;
  if (needsMin()) showRule = false;

  const contentMargin = contentMarginRows(effective);
  const bodyBudget = Math.max(1, maxTotal - chromeRows());
  return {
    effective,
    maxTotal,
    showRule,
    showTrailingBlank,
    compactSearch,
    contentMargin,
    bodyBudget,
  };
}

/**
 * Body rows a panel of this shape may occupy in a terminal of `terminalRows`, drawn
 * at `width`. A panel that windows its own body — a card scrolled with its own keys
 * — has to know the budget before it slices, and deriving it here keeps that number
 * tied to the chrome it comes from instead of being restated at the call site.
 *
 * The width is not optional: hints wrap, so the same panel spends more chrome on a
 * narrow terminal, and a caller that windowed without it would slice to a budget the
 * frame no longer has.
 */
export function footerPanelBodyBudget(
  spec: FooterPanelSpec,
  terminalRows: number,
  width: number,
): number {
  return resolveFooterPanelLayout(spec, terminalRows, width).bodyBudget;
}

/** Rows the shell keeps below a footer panel; one holding the frame gives them back. */
function shellReserveRows(spec: Pick<FooterPanelSpec, "fullscreen">): number {
  return spec.fullscreen === true ? 0 : STRING_VIEW_SHELL_ROWS;
}

function inlineOverflowLine(
  line: string,
  direction: "up" | "down",
  count: number,
  suffix: "above" | "below" | undefined,
  maxWidth: number,
): string {
  const marker = listOverflowLine(direction, count, suffix, 0);
  const gap = "  ";
  const room = Math.max(0, maxWidth - stringWidth(marker) - gap.length);
  if (room === 0) return cellClip(marker, maxWidth);
  return `${cellClip(line, room)}${gap}${marker}`;
}

function fittedBody(spec: FooterPanelSpec, budget: number, bodyWidth: number): readonly string[] {
  if (spec.scrollOffset !== undefined) {
    return scrollBodyLines({
      lines: spec.body,
      offset: spec.scrollOffset,
      budgetRows: budget,
      maxWidth: bodyWidth,
    }).lines;
  }
  if (budget >= spec.body.length) return spec.body;
  if (budget === 1) {
    return [
      inlineOverflowLine(spec.body[0] ?? "", "down", spec.body.length - 1, undefined, bodyWidth),
    ];
  }
  const visible = spec.body.slice(0, budget - 1);
  return [...visible, listOverflowLine("down", spec.body.length - visible.length, undefined)];
}

/**
 * Scroll metrics (`offset`, `maxOffset`, `pageSize`, `overflows`) for a
 * `FooterPanelSpec` using `scrollOffset`, so `onKey` can drive `scrollKeyAction`
 * against the exact budget `renderFooterPanel` uses.
 */
export function footerPanelScrollState(
  spec: FooterPanelSpec,
  width: number,
): Pick<ScrollBodyResult, "offset" | "maxOffset" | "pageSize" | "overflows"> {
  const budget = footerPanelBodyBudget(spec, spec.maxRows, width);
  const { offset, maxOffset, pageSize, overflows } = scrollBodyLines({
    lines: spec.body,
    offset: spec.scrollOffset ?? 0,
    budgetRows: budget,
  });
  return { offset, maxOffset, pageSize, overflows };
}

export interface WindowedListBodyResult {
  lines: string[];
  from: number;
  to: number;
  above: number;
  below: number;
}

/**
 * Renders a variable-height item list inside `budgetRows` using `computeRowBudgetWindow`,
 * keeping the cursor item visible and announcing hidden items above and below.
 */
export function windowedListBody<T>(input: {
  items: readonly T[];
  cursor: number;
  budgetRows: number;
  previousStart?: number | undefined;
  renderItem: (item: T, index: number, selected: boolean) => readonly string[];
  markerIndent?: number | undefined;
  listFocused?: boolean | undefined;
  /** Optional index before which a blank spacer row is inserted when space permits. */
  spacerBeforeIndex?: number | undefined;
  /** Optional body width for inline overflow markers when `budgetRows === 1`. */
  maxWidth?: number | undefined;
}): WindowedListBodyResult {
  const total = input.items.length;
  if (total === 0) {
    return { lines: [], from: 0, to: 0, above: 0, below: 0 };
  }
  const budget = Math.max(1, Math.floor(input.budgetRows));
  const cursor = clamp(input.cursor, 0, total - 1);
  const listFocused = input.listFocused !== false;
  const rendered = input.items.map((item, index) =>
    input.renderItem(item, index, listFocused && index === cursor),
  );
  const useSpacer = input.spacerBeforeIndex !== undefined && budget > 3;
  const itemRows = rendered.map((lines, index) => {
    const base = Math.max(1, lines.length);
    return useSpacer && index === input.spacerBeforeIndex ? base + 1 : base;
  });
  const window = computeRowBudgetWindow({
    cursor,
    itemRows,
    budgetRows: budget,
    ...(input.previousStart !== undefined ? { previousStart: input.previousStart } : {}),
  });
  const indent = input.markerIndent ?? 0;
  const indentStr = " ".repeat(indent);
  const lines: string[] = [];

  // At 1-row budget with hidden items, place the overflow marker on the same row
  // as the selected item so hidden rows are always announced.
  if (budget === 1 && total > 1) {
    const selectedLine = (rendered[cursor] ?? [""])[0] ?? "";
    const hidden = total - 1;
    const dir = window.below > 0 ? "down" : "up";
    const out =
      input.maxWidth !== undefined
        ? inlineOverflowLine(selectedLine, dir, hidden, undefined, input.maxWidth)
        : `${selectedLine}  ${listOverflowLine(dir, hidden, undefined, 0)}`;
    return {
      lines: [out],
      from: window.from,
      to: window.to,
      above: window.above,
      below: window.below,
    };
  }

  // At 2-row budget with hidden items, emit the selected item plus one marker so
  // the body never exceeds `budget` while still announcing hidden rows.
  if (budget === 2 && (window.above > 0 || window.below > 0)) {
    const selectedLines = rendered[cursor] ?? [];
    if (selectedLines.length <= 1) {
      if (window.above > 0 && window.below > 0) {
        lines.push(...selectedLines);
        lines.push(listOverflowLine("down", window.above + window.below, undefined, indent));
      } else if (window.above > 0) {
        lines.push(
          indentStr + renderTextWithStyles(window.markerAbove ?? "", { color: Color.muted }),
        );
        lines.push(...selectedLines);
      } else {
        lines.push(...selectedLines);
        lines.push(
          indentStr + renderTextWithStyles(window.markerBelow ?? "", { color: Color.muted }),
        );
      }
      return { lines, from: window.from, to: window.to, above: window.above, below: window.below };
    }
  }

  if (window.markerAbove !== undefined && budget > 2) {
    lines.push(indentStr + renderTextWithStyles(window.markerAbove, { color: Color.muted }));
  }
  const itemsFlat: string[] = [];
  for (let index = window.from; index < window.to; index++) {
    if (useSpacer && index === input.spacerBeforeIndex && index > window.from) {
      itemsFlat.push("");
    }
    itemsFlat.push(...(rendered[index] ?? []));
  }
  const reserveBelow = window.markerBelow !== undefined && budget - lines.length > 1 ? 1 : 0;
  const room = Math.max(1, budget - lines.length - reserveBelow);
  lines.push(...itemsFlat.slice(0, room));
  if (window.markerBelow !== undefined && lines.length < budget) {
    lines.push(indentStr + renderTextWithStyles(window.markerBelow, { color: Color.muted }));
  }
  return { lines, from: window.from, to: window.to, above: window.above, below: window.below };
}

export interface ScrollBodyResult {
  /** Visible lines (including overflow markers when overflowing), length <= budgetRows. */
  lines: string[];
  /** Clamped scroll offset rendered for this frame. */
  offset: number;
  /** Furthest valid scroll offset (0 when all lines fit). */
  maxOffset: number;
  /** Content rows per page, used by PgUp/PgDn navigation. */
  pageSize: number;
  /** True when the content exceeds `budgetRows`. */
  overflows: boolean;
}

/**
 * Slices a static or detail panel body to `budgetRows` at `offset`, adding shared
 * overflow markers when lines lie above or below the viewport.
 */
export function scrollBodyLines(input: {
  lines: readonly string[];
  offset: number;
  budgetRows: number;
  indent?: number | undefined;
  maxWidth?: number | undefined;
}): ScrollBodyResult {
  const budget = Math.max(1, Math.floor(input.budgetRows));
  const total = input.lines.length;
  if (total <= budget) {
    return {
      lines: [...input.lines],
      offset: 0,
      maxOffset: 0,
      pageSize: budget,
      overflows: false,
    };
  }

  const indent = input.indent ?? 0;
  if (budget === 1) {
    const maxOffset = total - 1;
    const offset = clamp(input.offset, 0, maxOffset);
    const below = total - (offset + 1);
    const hidden = below > 0 ? below : offset;
    const dir = below > 0 ? "down" : "up";
    const line = input.lines[offset] ?? "";
    const out =
      input.maxWidth !== undefined
        ? inlineOverflowLine(line, dir, hidden, undefined, input.maxWidth)
        : `${line}  ${listOverflowLine(dir, hidden, undefined, 0)}`;
    return {
      lines: [out],
      offset,
      maxOffset,
      pageSize: 1,
      overflows: true,
    };
  }

  if (budget === 2) {
    const maxOffset = total - 1;
    const offset = clamp(input.offset, 0, maxOffset);
    const below = total - (offset + 1);
    const lines =
      below > 0
        ? [input.lines[offset]!, listOverflowLine("down", below, "below", indent)]
        : [listOverflowLine("up", offset, "above", indent), input.lines[offset]!];
    return { lines, offset, maxOffset, pageSize: 1, overflows: true };
  }

  const pageSize = Math.max(1, budget - WINDOW_OVERFLOW_INDICATOR_ROWS);
  const maxOffset = Math.max(0, total - pageSize);
  const offset = clamp(input.offset, 0, maxOffset);
  const above = offset;
  const below = total - (offset + pageSize);
  const lines: string[] = [];
  if (above > 0) lines.push(listOverflowLine("up", above, "above", indent));
  lines.push(...input.lines.slice(offset, offset + pageSize));
  if (below > 0) lines.push(listOverflowLine("down", below, "below", indent));
  return { lines, offset, maxOffset, pageSize, overflows: true };
}

/**
 * Shared scroll-key handler for static and detail panels backed by `scrollBodyLines`.
 * Uses the `select` keybinding context so `↑`/`↓`/`j`/`k`/`Ctrl+N`/`Ctrl+P`/
 * `PgUp`/`PgDn`/`Home`/`End` scroll consistently. Returns the next clamped offset,
 * or `undefined` when the key is not a scroll key (or when `pageOnly` is set and
 * the key is a single-line step).
 */
export function scrollKeyAction(
  key: KeyEventData,
  state: {
    offset: number;
    maxOffset: number;
    pageSize: number;
    /** True for panels where `↑`/`↓` move a cursor and only page/edge keys scroll detail. */
    pageOnly?: boolean | undefined;
  },
): number | undefined {
  if (state.maxOffset <= 0) return undefined;
  const page = Math.max(1, Math.floor(state.pageSize));
  const resolved = lookupKey({ key, contexts: ["select"] });
  if (resolved.kind !== "action") return undefined;
  switch (resolved.action) {
    case "select:next":
      return state.pageOnly ? undefined : clamp(state.offset + 1, 0, state.maxOffset);
    case "select:previous":
      return state.pageOnly ? undefined : clamp(state.offset - 1, 0, state.maxOffset);
    case "select:pageDown":
      return clamp(state.offset + page, 0, state.maxOffset);
    case "select:pageUp":
      return clamp(state.offset - page, 0, state.maxOffset);
    case "select:first":
      return 0;
    case "select:last":
      return state.maxOffset;
    default:
      return undefined;
  }
}

type OverflowMarkerMode = "none" | "both" | "single" | "title";

function listPanelLayout(spec: ListPanelSpec, width: number) {
  const footer: FooterPanelSpec = {
    command: spec.command,
    title: spec.title,
    subtitle: spec.subtitle,
    search: spec.search,
    searchMarginTop: spec.searchMarginTop,
    searchMarginBottom: spec.searchMarginBottom,
    footerHints: spec.footerHints,
    maxRows: spec.maxRows,
    body: [],
  };
  let prefix = spec.bodyPrefix ?? [];
  const suffix = spec.bodySuffix ?? [];
  const detailRows = spec.focusedDetail && spec.items.length > 0 ? 1 : 0;
  const minUsefulRows = Math.min(spec.items.length, WINDOW_OVERFLOW_INDICATOR_ROWS + 1);

  const rawBudget = () => footerPanelBodyBudget(footer, spec.maxRows, width);
  const availableListRows = () => {
    const budget = rawBudget();
    const pRows = Math.min(prefix.length, Math.max(0, budget - 1));
    const sRows = Math.min(suffix.length, Math.max(0, budget - pRows - 1));
    return Math.max(0, budget - pRows - sRows - detailRows);
  };

  // Shed optional chrome progressively before a multi-item list collapses to a single row.
  if (spec.items.length > 1 && availableListRows() < minUsefulRows) {
    footer.searchMarginTop = 0;
    footer.searchMarginBottom = 0;
  }
  if (spec.items.length > 1 && availableListRows() < minUsefulRows) {
    footer.footerMarginTop = 0;
  }
  if (spec.items.length > 1 && availableListRows() < minUsefulRows && prefix.length > 0) {
    prefix = [];
  }
  if (
    spec.items.length > 1 &&
    availableListRows() < minUsefulRows &&
    footer.search !== undefined &&
    !footer.search.focused &&
    footer.search.query === ""
  ) {
    footer.search = undefined;
  }
  if (spec.items.length > 1 && availableListRows() < minUsefulRows) {
    footer.flushTop = true;
  }
  if (spec.items.length > 1 && availableListRows() < 2) {
    footer.command = undefined;
  }

  const budget = rawBudget();
  const prefixRows = Math.min(prefix.length, Math.max(0, budget - 1));
  const bodyPrefix = prefix.slice(0, prefixRows);
  const suffixRows = Math.min(suffix.length, Math.max(0, budget - bodyPrefix.length - 1));
  const bodySuffix = suffix.slice(suffix.length - suffixRows);
  const size = Math.min(
    spec.items.length,
    Math.max(0, budget - bodyPrefix.length - bodySuffix.length - detailRows),
  );
  const itemLimit = spec.visibleCount ?? spec.items.length;
  const overflows = spec.items.length > Math.min(size, itemLimit);
  let markerMode: OverflowMarkerMode = "none";
  if (overflows) {
    if (size > WINDOW_OVERFLOW_INDICATOR_ROWS) markerMode = "both";
    else if (size === WINDOW_OVERFLOW_INDICATOR_ROWS) markerMode = "single";
    else markerMode = "title";
  }
  const reservedMarkerRows =
    markerMode === "both" ? WINDOW_OVERFLOW_INDICATOR_ROWS : markerMode === "single" ? 1 : 0;
  const pageSize = Math.max(1, Math.min(itemLimit, size - reservedMarkerRows));
  return { footer, bodyPrefix, bodySuffix, markerMode, pageSize };
}

/**
 * Items a list panel shows at once, after wrapped hints, suffix and markers spend
 * their rows. Page navigation uses the same width and budget as the frame.
 */
export function listPanelPageSize(spec: ListPanelSpec, width: number): number {
  return listPanelLayout(spec, width).pageSize;
}

export function renderListPanel(spec: ListPanelSpec, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  const contentWidth = panelContentWidth(w);
  const cursor = Math.min(spec.cursor, Math.max(0, spec.items.length - 1));

  const { footer, bodyPrefix, bodySuffix, markerMode, pageSize } = listPanelLayout(spec, w);
  const itemWindow =
    spec.visibleCount === undefined
      ? undefined
      : computeItemCountWindow({ cursor, total: spec.items.length, visibleCount: pageSize });
  const window =
    itemWindow ??
    computeListWindow({
      cursor,
      total: spec.items.length,
      size: pageSize,
      anchor: "bottom",
    });
  if (itemWindow !== undefined) {
    footer.title = `${spec.title} ${itemWindow.counter}`;
  } else if (markerMode === "title") {
    footer.title = `${spec.title} (${cursor + 1}/${spec.items.length})`;
  }
  const visible = spec.items.slice(window.from, window.to);
  const markerAbove =
    itemWindow === undefined
      ? listOverflowLine("up", window.above, "above", CONTENT_PAD_X)
      : renderTextWithStyles(itemWindow.markerAbove ?? "", { color: Color.muted });
  const markerBelow =
    itemWindow === undefined
      ? listOverflowLine("down", window.below, "below", CONTENT_PAD_X)
      : renderTextWithStyles(itemWindow.markerBelow ?? "", { color: Color.muted });

  const body: string[] = [...bodyPrefix];
  const listFocused = spec.listFocused !== false;
  if (spec.items.length === 0) {
    body.push(renderTextWithStyles(spec.emptyLabel ?? "No items found.", { color: Color.muted }));
  } else {
    if (markerMode === "both") {
      body.push(window.above > 0 ? markerAbove : "");
    } else if (markerMode === "single" && window.below === 0 && window.above > 0) {
      body.push(markerAbove);
    }
    for (let index = 0; index < visible.length; index++) {
      const item = visible[index]!;
      const selected = listFocused && window.from + index === cursor;
      body.push(
        renderPanelRowLine({ ...item, selected }, contentWidth, spec.rowWidth ?? ROW_LABEL_WIDTH),
      );
      if (selected && spec.focusedDetail) {
        body.push(
          renderTextWithStyles(
            `  ${truncateEllipsis(spec.focusedDetail, Math.max(0, contentWidth - 2))}`,
            { color: Color.muted },
          ),
        );
      }
    }
    if (markerMode === "both") {
      body.push(window.below > 0 ? markerBelow : "");
    } else if (markerMode === "single" && window.below > 0) {
      body.push(markerBelow);
    }
  }

  body.push(...bodySuffix);
  return renderFooterPanel({ ...footer, body }, w);
}

/**
 * The column a list's values start at: the widest label it holds plus a gap.
 *
 * A list sized to its own content sits tight when the labels are short, and no
 * label can push its value past the column the rows above it established — which
 * is what a fixed width lets a long one do.
 */
export function labelColumnWidth(labels: readonly string[], gap = LABEL_COLUMN_GAP): number {
  let widest = 0;
  for (const label of labels) widest = Math.max(widest, stringWidth(label));
  return widest + gap;
}

export function renderPanelRowLine(
  spec: PanelRowSpec,
  contentWidth: number,
  columnWidth = ROW_LABEL_WIDTH,
): string {
  const {
    label,
    styledLabel,
    labelSuffix = "",
    labelSuffixWidth = stringWidth(labelSuffix),
    value,
    description,
    descriptionPlacement = "after-value",
    selected = false,
    active = false,
    muted = false,
    opensPanel = false,
  } = spec;

  const markerColor = active ? Color.success : selected ? Color.panelAccent : Color.muted;
  const labelColor = muted ? Color.muted : selected ? Color.panelAccent : Color.text;
  const marker = renderTextWithStyles(selected || active ? Glyph.chevron : "  ", {
    color: markerColor,
  });

  const labelMark = opensPanel && value === undefined ? OPENS_PANEL_MARK : "";
  const labelLen = stringWidth(label) + stringWidth(labelMark);
  const descriptionText = description === undefined ? undefined : ` (${description})`;
  const inlineDescription = descriptionPlacement === "after-label" && descriptionText !== undefined;

  let column =
    (styledLabel ?? renderTextWithStyles(label, { color: labelColor })) +
    (labelMark === "" ? "" : renderTextWithStyles(labelMark, { color: Color.muted })) +
    labelSuffix;
  if (inlineDescription) {
    const descriptionWidth = Math.max(0, columnWidth - labelLen - labelSuffixWidth);
    column += renderTextWithStyles(truncateEllipsis(descriptionText ?? "", descriptionWidth), {
      color: Color.subtle,
    });
  } else {
    const pad =
      value !== undefined
        ? Math.max(1, columnWidth - labelLen - labelSuffixWidth)
        : Math.max(0, columnWidth - labelLen - labelSuffixWidth);
    column += " ".repeat(pad);
  }

  const line = marker + column;
  const room = Math.max(0, contentWidth - stringWidth(line));
  return line + rowValueText(inlineDescription ? { ...spec, description: undefined } : spec, room);
}

/** The value and the description after it, fitted to `room` cells. */
function rowValueText(spec: PanelRowSpec, room: number): string {
  const {
    value,
    description,
    selected = false,
    muted = false,
    valueColor,
    choices,
    opensPanel = false,
  } = spec;
  const descriptionText = description === undefined ? undefined : ` (${description})`;
  const color = valueColor ?? (muted ? Color.muted : Color.text);
  let text = "";
  if (value !== undefined && choices !== undefined) {
    const pickerColor = selected && valueColor === undefined && !muted ? Color.panelAccent : color;
    const drawn = renderPickerValue({ value, selected, color: pickerColor }, room);
    const slot = descriptionText === undefined ? 0 : Math.min(pickerSlotWidth(choices), room);
    text = drawn + " ".repeat(Math.max(0, slot - stringWidth(drawn)));
  } else if (value !== undefined && opensPanel) {
    text = markedValueText(value, color, room);
  } else if (value !== undefined) {
    text = renderTextWithStyles(truncateEllipsis(value, room), { color });
  }
  if (descriptionText !== undefined) {
    const left = Math.max(0, room - stringWidth(text));
    text += renderTextWithStyles(truncateEllipsis(descriptionText, left), { color: Color.muted });
  }
  return text;
}

/**
 * A value followed by the opens-a-panel mark, fitted to `room` cells. The two are cut
 * as one text: the mark goes first, and the ellipsis takes the look of the part it
 * replaces.
 */
function markedValueText(value: string, color: TerminalColor, room: number): string {
  const valueWidth = stringWidth(value);
  if (valueWidth + stringWidth(OPENS_PANEL_MARK) <= room) {
    return (
      renderTextWithStyles(value, { color }) +
      renderTextWithStyles(OPENS_PANEL_MARK, { color: Color.muted })
    );
  }
  if (valueWidth < room) {
    return (
      renderTextWithStyles(value, { color }) +
      renderTextWithStyles(Glyph.ellipsis, { color: Color.muted })
    );
  }
  return renderTextWithStyles(truncateEllipsis(value + OPENS_PANEL_MARK, room), { color });
}

/**
 * Whether a list's values go under their labels: when the cells left beside the label
 * column are too few for a value. The answer depends only on the list's width and its
 * label column, so every row of one list takes the same layout.
 */
export function valuesStack(contentWidth: number, columnWidth: number): boolean {
  return contentWidth - stringWidth(Glyph.chevron) - columnWidth < MIN_VALUE_BESIDE_LABEL;
}

/**
 * One row of a list that may stack: beside its label on one line while it fits, else
 * the label on one line and the value, with its description, indented on the next.
 */
export function renderPanelRowLines(
  spec: PanelRowSpec,
  contentWidth: number,
  columnWidth: number,
): string[] {
  if (!valuesStack(contentWidth, columnWidth) || spec.value === undefined) {
    return [renderPanelRowLine(spec, contentWidth, columnWidth)];
  }
  const head = renderPanelRowLine(
    { ...spec, value: undefined, description: undefined, opensPanel: false },
    contentWidth,
    0,
  );
  const indent = " ".repeat(stringWidth(Glyph.chevron) + STACKED_VALUE_INDENT);
  return [head, indent + rowValueText(spec, Math.max(0, contentWidth - indent.length))];
}

export function renderPanelPickerRowLines(spec: PanelPickerRowSpec, width: number): string[] {
  const rows = spec.rows ?? PICKER_ROWS;
  const selected = spec.selected ?? false;
  const marker = spec.marker ?? (selected ? Glyph.chevron : "  ");
  const labelColor = spec.labelColor ?? (selected ? Color.panelAccent : Color.text);

  const budget = Math.max(0, width - stringWidth(marker));
  const label = truncateEllipsis(spec.label, budget);
  const meta =
    spec.labelMeta === undefined
      ? ""
      : renderTextWithStyles(
          truncateEllipsis(spec.labelMeta, Math.max(0, budget - stringWidth(label))),
          { color: Color.muted },
        );
  const head =
    renderTextWithStyles(marker, { color: selected ? Color.panelAccent : Color.muted }) +
    renderTextWithStyles(label, {
      color: labelColor,
      bold: spec.labelBold ?? selected,
      italic: spec.labelItalic ?? false,
    }) +
    meta;

  const lines = [head];
  if (spec.description !== undefined) {
    const indent = spec.descriptionIndent ?? 2;
    lines.push(
      " ".repeat(indent) +
        renderTextWithStyles(truncateEllipsis(spec.description, Math.max(0, width - indent)), {
          color: Color.muted,
        }),
    );
  }
  while (lines.length < rows) lines.push("");
  return lines.slice(0, rows);
}

export interface PanelChoiceRowSpec {
  /** What the reader types to pick the row; shown dim ahead of the label. */
  key: string;
  label: string;
  /** Pre-styled label placed verbatim, for a label that carries a field of its own. */
  styledLabel?: string | undefined;
  selected: boolean;
  /** Keep a plain label to one row, cut with an ellipsis, instead of wrapping it. */
  singleLine?: boolean | undefined;
}

/**
 * A numbered choice: the pointer marks the selected row in the accent, the number
 * sits dim, and a long label wraps under its own first column, never under the number.
 */
export function renderPanelChoiceRowLines(spec: PanelChoiceRowSpec, width: number): string[] {
  const pointer = spec.selected
    ? renderTextWithStyles(Glyph.chevron, { color: Color.panelAccent })
    : " ".repeat(stringWidth(Glyph.chevron));
  const number = `${spec.key}.`;
  const prefixWidth = stringWidth(Glyph.chevron) + stringWidth(number) + 1;
  const labelWidth = Math.max(1, width - prefixWidth);
  const label =
    spec.styledLabel ??
    renderTextWithStyles(spec.singleLine ? truncateEllipsis(spec.label, labelWidth) : spec.label, {
      color: spec.selected ? Color.panelAccent : Color.text,
    });
  const [first = "", ...rest] = wrapProse(label, labelWidth);
  const continuation = " ".repeat(prefixWidth);
  return [
    `${pointer}${renderTextWithStyles(number, { color: Color.muted })} ${first}`,
    ...rest.map((line) => continuation + line),
  ];
}

export function listOverflowLine(
  direction: "up" | "down",
  count: number | undefined,
  suffix: "above" | "below" | undefined,
  paddingLeft = 0,
): string {
  const arrow = direction === "up" ? Glyph.arrowUp : Glyph.arrowDown;
  const label = `${arrow}${count === undefined ? "" : ` ${count}`} more${
    suffix === undefined ? "" : ` ${suffix}`
  }`;
  return " ".repeat(paddingLeft) + renderTextWithStyles(label, { color: Color.muted });
}

export function panelDividerLine(width: number): string {
  return renderTextWithStyles(Glyph.boxHLine.repeat(Math.max(0, width)), { color: Color.border });
}

/** A rule of `width` cells with an already-styled `title` centered inside it. */
export function titledDividerLine(title: string, width: number): string {
  const sideWidth = Math.max(0, width - stringWidth(title) - 2);
  const leftWidth = Math.floor(sideWidth / 2);
  const rule = (cells: number) =>
    renderTextWithStyles(Glyph.boxHLine.repeat(cells), { color: Color.border });
  return `${rule(leftWidth)} ${title} ${rule(sideWidth - leftWidth)}`;
}

/** A dashed rule of `width` cells: the faint frame drawn around a call's content inside a panel. */
export function panelDashedRuleLine(width: number): string {
  return renderTextWithStyles(Glyph.boxHLineDashed.repeat(Math.max(0, width)), {
    color: Color.subtle,
  });
}

/**
 * Bare horizontal rule of `width` cells, uncolored. Frames that compose a rule out
 * of segments — a boxed pane with its title inset into the top edge — take the run
 * from here so rule drawing stays in one place and they only decide the joins.
 */
export function panelRuleSegment(width: number): string {
  return Glyph.boxHLine.repeat(Math.max(0, width));
}

/**
 * Hints pack greedily into rows that fit the frame; a narrow terminal wraps the
 * overflow onto following rows instead of clipping the trailing hints away.
 */
function footerHintsLines(spec: FooterPanelSpec, width: number): string[] {
  const paddingX = spec.footerPaddingX ?? spec.paddingX ?? CONTENT_PAD_X;
  const budget = Math.max(1, width - paddingX);
  const rows: string[][] = [];
  let current: string[] = [];
  let currentWidth = 0;
  for (const [key, label] of spec.footerHints ?? []) {
    const text = `${key} ${label}`;
    const added = (current.length > 0 ? stringWidth(HINT_JOINER) : 0) + stringWidth(text);
    if (current.length > 0 && currentWidth + added > budget) {
      rows.push(current);
      current = [];
      currentWidth = 0;
    }
    currentWidth += current.length > 0 ? added : stringWidth(text);
    current.push(text);
  }
  if (current.length > 0) rows.push(current);
  const italic = spec.footerItalic ?? true;
  return rows.map(
    (row) =>
      " ".repeat(paddingX) +
      renderTextWithStyles(row.join(HINT_JOINER), { color: Color.muted, italic }),
  );
}

/**
 * Rows inside a rounded border spanning `width`, in the terminal's own colour, each
 * row inset `paddingX` from the border and padded out to it. A form that stands on
 * its own, rather than inside a panel's rule, is drawn this way.
 */
export function roundedBoxLines(
  rows: readonly string[],
  width: number,
  paddingX: number,
): string[] {
  const w = Math.max(2 + paddingX * 2 + 1, Math.floor(width));
  const inner = w - 2 - paddingX * 2;
  const pad = " ".repeat(paddingX);
  const rule = Glyph.boxHLine.repeat(w - 2);
  return [
    Glyph.boxTopLeft + rule + Glyph.boxTopRight,
    ...rows.map((row) => {
      const fitted = cellClip(row, inner);
      const fill = " ".repeat(Math.max(0, inner - stringWidth(fitted)));
      return Glyph.boxPipe + pad + fitted + fill + pad + Glyph.boxPipe;
    }),
    Glyph.boxBottomLeft + rule + Glyph.boxBottomRight,
  ];
}

function searchBoxLines(search: PanelSearch, width: number, paddingX: number): string[] {
  const indent = " ".repeat(paddingX);
  const outerWidth = Math.max(3, width - paddingX * 2);
  const innerWidth = Math.max(1, outerWidth - 4);
  const borderStyle = search.focused
    ? { color: Color.panelAccent }
    : { color: Color.border, dim: true };
  const rule = Glyph.boxHLine.repeat(outerWidth - 2);
  const top =
    indent + renderTextWithStyles(Glyph.boxTopLeft + rule + Glyph.boxTopRight, borderStyle);
  const bottom =
    indent + renderTextWithStyles(Glyph.boxBottomLeft + rule + Glyph.boxBottomRight, borderStyle);
  const content = searchContent(search, innerWidth);
  const mid =
    indent +
    renderTextWithStyles(Glyph.boxPipe, borderStyle) +
    " " +
    content +
    " " +
    renderTextWithStyles(Glyph.boxPipe, borderStyle);
  return [top, mid, bottom];
}

function searchContent(search: PanelSearch, innerWidth: number): string {
  const prefix = `${Glyph.search} `;
  const budget = Math.max(0, innerWidth - stringWidth(prefix));
  let content: string;
  if (search.query.length > 0 && search.focused) {
    content = prefix + caretQueryContent(search, budget);
  } else if (search.query.length > 0) {
    const query = truncateEllipsis(search.query, budget);
    content =
      renderTextWithStyles(prefix, { color: Color.muted }) +
      renderTextWithStyles(query, { color: Color.muted });
  } else if (search.focused) {
    const [first = " ", ...rest] = [...search.placeholder];
    content =
      prefix +
      renderTextWithStyles(first, { inverse: true }) +
      renderTextWithStyles(rest.join(""), { color: Color.muted });
  } else {
    content = renderTextWithStyles(prefix + search.placeholder, { color: Color.muted });
  }
  const padding = Math.max(0, innerWidth - stringWidth(content));
  return content + " ".repeat(padding);
}

/**
 * Focused query with the caret drawn at its offset. When the query outgrows the
 * box, a cell-budgeted window slides to keep the caret visible, with ellipses
 * marking the hidden ends.
 */
function caretQueryContent(search: PanelSearch, budget: number): string {
  const chars = [...search.query];
  const caret = Math.max(0, Math.min(chars.length, search.cursorOffset ?? chars.length));
  const caretCells = caret === chars.length ? 1 : 0;
  let start = caret;
  let usedCells = caretCells + (caret < chars.length ? stringWidth(chars[caret] ?? " ") : 0);
  while (start > 0) {
    const cells = stringWidth(chars[start - 1] ?? "");
    if (usedCells + cells > Math.max(1, budget - 2)) break;
    usedCells += cells;
    start -= 1;
  }
  let end = caret < chars.length ? caret + 1 : caret;
  while (end < chars.length) {
    const cells = stringWidth(chars[end] ?? "");
    if (usedCells + cells > Math.max(1, budget - 2)) break;
    usedCells += cells;
    end += 1;
  }
  const headMark = start > 0 ? "…" : "";
  const tailMark = end < chars.length ? "…" : "";
  const left = chars.slice(start, caret).join("");
  const caretChar = caret < chars.length ? (chars[caret] ?? " ") : " ";
  const right = caret < chars.length ? chars.slice(caret + 1, end).join("") : "";
  return (
    renderTextWithStyles(headMark + left, { color: Color.text }) +
    renderTextWithStyles(caretChar, { inverse: true }) +
    renderTextWithStyles(right + tailMark, { color: Color.text })
  );
}
