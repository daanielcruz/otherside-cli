import { CATALOG, type SlashKind } from "@/commands/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  renderFooterPanel,
  scrollBodyLines,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

const KIND_ORDER: SlashKind[] = ["instant", "toggle", "skill", "anchor", "auth", "panel"];
const GROUP_WIDTH_BUDGET = 78;
const GROUP_HEADER_WIDTH = 12;

/**
 * Static shortcuts + slash-command reference on the string model. A read-only catalog
 * inside a scrollable footer panel; arrows/page keys scroll when taller than the viewport
 * and Escape closes.
 */
class HelpPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private pageRows = 1;

  constructor(private readonly close: () => void) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const allLines = helpLines().map((line) =>
      line.length === 0
        ? ""
        : renderTextWithStyles(line, { color: colorForLine(line), bold: isHeading(line) }),
    );
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const baseSpec: FooterPanelSpec = {
      command: "/help",
      title: "Slash commands",
      footerHints: [["Esc", "close"]],
      maxRows: terminalRows,
      body: [],
    };
    const fitsWithoutScroll =
      allLines.length <= footerPanelBodyBudget(baseSpec, terminalRows, width);
    const spec: FooterPanelSpec = {
      ...baseSpec,
      footerHints: fitsWithoutScroll
        ? [["Esc", "close"]]
        : [
            ["↑↓", "scroll"],
            ["Esc", "close"],
          ],
    };
    const budget = footerPanelBodyBudget(spec, terminalRows, width);
    const scrolled = scrollBodyLines({
      lines: allLines,
      offset: this.scrollOffset,
      budgetRows: budget,
    });
    this.scrollOffset = scrolled.offset;
    this.maxScrollOffset = scrolled.maxOffset;
    this.pageRows = scrolled.pageSize;
    spec.body = scrolled.lines;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.pageRows,
    });
    if (nextScroll !== undefined) {
      this.scrollOffset = nextScroll;
      this.ctx?.requestRender();
      return;
    }
    if (panelKey(key) === "close") this.close();
  }
}

function helpLines(): string[] {
  const lines = [
    "otherside cli",
    "",
    "Shortcuts",
    "  Enter          submit turn               Shift+Enter   newline (or \\ + Enter)",
    "  Tab            autocomplete slash        Shift+Tab     cycle permission mode",
    "  ↑ / ↓          input history             Ctrl+O        full-screen transcript",
    "  Esc            cancel overlay / stream   Ctrl+U        kill input line",
    "  Ctrl+C         close/clear/cancel        Ctrl+D        exit if empty",
    "  Ctrl+Y         paste deleted text",
    "",
    "Shell mode",
    "  ! <command>    run it; it stops when the session ends",
    "  !& <command>   start it detached; it keeps running after you exit",
    "",
    "Full-screen transcript (Ctrl+O)",
    "  ↑ / ↓ or j/k   scroll                    Home / End    jump to top / bottom",
    "  Ctrl+U/Ctrl+D  half page                 /             search (n/N steps)",
    "",
    "Terminal tips",
    "  Option+drag    select text (macOS)       Alt+drag     select text (Linux)",
    "  altscreen locks native scrollback — read it back with Ctrl+O",
    "",
    "Slash commands",
  ];

  for (const kind of KIND_ORDER) {
    const slashes = CATALOG.filter((entry) => entry.kind === kind).map((entry) => entry.name);
    if (slashes.length > 0) pushWrappedGroup(lines, kind, slashes);
  }
  lines.push("");
  lines.push("Type `/` to filter. Type `/<prefix>` to narrow.");
  return lines;
}

function pushWrappedGroup(lines: string[], label: string, slashes: string[]): void {
  let row: string[] = [];
  let rowLen = GROUP_HEADER_WIDTH;
  let firstRow = true;
  for (const name of slashes) {
    const cost = name.length + 2;
    if (row.length > 0 && rowLen + cost > GROUP_WIDTH_BUDGET) {
      lines.push(`  ${(firstRow ? label : "").padEnd(8)}  /${row.join(" /")}`);
      firstRow = false;
      row = [];
      rowLen = GROUP_HEADER_WIDTH;
    }
    row.push(name);
    rowLen += cost;
  }
  if (row.length > 0) {
    lines.push(`  ${(firstRow ? label : "").padEnd(8)}  /${row.join(" /")}`);
  }
}

function isHeading(line: string): boolean {
  return !line.startsWith(" ") && !line.startsWith("Type `");
}

function colorForLine(line: string): TerminalColor {
  if (isHeading(line)) return Color.panelAccent;
  if (line.startsWith("Type `")) return Color.muted;
  return Color.text;
}

export function createHelpPanel(close: () => void): StringViewPanel {
  return new HelpPanel(close);
}
