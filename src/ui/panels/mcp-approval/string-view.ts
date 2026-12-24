import { clampIndex } from "@/kernel/std/math.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import {
  CONTENT_INDENT,
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/** What the person chose for the servers they were asked about. */
export interface McpApprovalChoice {
  approved: string[];
  rejected: string[];
  /** Every server this folder's `.mcp.json` adds later is used without asking. */
  approveFuture: boolean;
}

export interface McpApprovalPanelProps {
  /** The project servers waiting for an answer, in the order their files list them. */
  servers: readonly string[];
  /** Called once with the answer; Esc rejects every server. */
  onDone: (choice: McpApprovalChoice) => void;
}

export const MCP_APPROVAL_HINT =
  "MCP servers may execute code or access system resources. All tool calls require approval.";
export const SINGLE_SERVER_OPTIONS = [
  "Use this MCP server",
  "Use this and all future MCP servers in this project",
  "Continue without using this MCP server",
] as const;
const CONTINUE_WITHOUT = SINGLE_SERVER_OPTIONS.length - 1;
const ENABLE_SELECTED = "Enable selected";
const SINGLE_GUIDE = "Enter to confirm · Esc to cancel";
const MULTI_GUIDE = "Space to select · Esc to reject all";
const MULTI_SUBTITLE = "Select any you wish to enable.";
const GUIDE_STYLE = { color: Color.muted, italic: true } as const;
/** Columns the submit row's label sits past the cursor column. */
const SUBMIT_INDENT = "   ";

/**
 * The question a folder's new project servers wait on. One server is answered
 * from three rows, starting on the one that leaves it off; several are a
 * checklist, every server ticked, closed by its Enable row. Esc leaves every
 * server off.
 */
class McpApprovalPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cursor: number;
  private listStart = 0;
  private pageRows = 1;
  private readonly ticked: Set<string>;
  private answered = false;

  constructor(
    private readonly close: () => void,
    private readonly props: McpApprovalPanelProps | undefined,
  ) {
    const servers = props?.servers ?? [];
    this.cursor = servers.length === 1 ? CONTINUE_WITHOUT : 0;
    this.ticked = new Set(servers);
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  /** Closed without an answer (the session ending under it): nothing is decided or saved. */
  unmount(): void {
    this.ctx = undefined;
  }

  private servers(): string[] {
    return [...(this.props?.servers ?? [])];
  }

  private single(): boolean {
    return this.servers().length === 1;
  }

  render(width: number): string[] {
    const servers = this.servers();
    if (servers.length === 0) return [];
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const columns = panelContentWidth(width);
    const hint = wrapProse(MCP_APPROVAL_HINT, columns);
    if (this.single()) {
      const spec: FooterPanelSpec = {
        title: `New MCP server found in this project: ${servers[0]}`,
        accent: Color.warning,
        maxRows: terminalRows,
        body: [],
        inputGuide: SINGLE_GUIDE,
      };
      const budget = footerPanelBodyBudget(spec, terminalRows, width);
      const optionRows = SINGLE_SERVER_OPTIONS.map((label, index) => this.row(label, index));
      spec.body = this.windowedSection([...hint, ""], optionRows, budget);
      return renderFooterPanel(spec, width);
    }
    // Two extra rows (subtitle and guide) are spliced into the rendered frame below.
    const frameBudgetRows = Math.max(1, terminalRows - 2);
    const spec: FooterPanelSpec = {
      title: `${servers.length} new MCP servers found in this project`,
      accent: Color.warning,
      maxRows: frameBudgetRows,
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, frameBudgetRows, width);
    const optionRows = [
      ...servers.map((name, index) => this.serverRow(name, index)),
      this.submitRow(servers.length),
    ];
    spec.body = this.windowedSection([...hint, ""], optionRows, budget);
    const rows = renderFooterPanel(spec, width);
    // The subtitle sits right under the title; the guide hangs one column in, outside the frame.
    rows.splice(
      2,
      0,
      CONTENT_INDENT + renderTextWithStyles(MULTI_SUBTITLE, { color: Color.muted }),
    );
    rows.splice(rows.length - 1, 0, ` ${renderTextWithStyles(MULTI_GUIDE, GUIDE_STYLE)}`);
    return rows;
  }

  private windowedSection(
    headerFull: readonly string[],
    optionRows: readonly string[],
    budget: number,
  ): string[] {
    const cursor = clampIndex(this.cursor, optionRows.length);
    const maxHeader = Math.max(0, budget - 1);
    const header =
      headerFull.length <= maxHeader
        ? [...headerFull]
        : headerFull.filter((line) => line.length > 0).slice(0, maxHeader);
    const listBudget = Math.max(1, budget - header.length);
    const windowed = windowedListBody({
      items: optionRows,
      cursor,
      budgetRows: listBudget,
      previousStart: this.listStart,
      renderItem: (row) => [row],
    });
    this.listStart = windowed.from;
    this.pageRows = Math.max(1, windowed.to - windowed.from);
    return [...header, ...windowed.lines];
  }

  private serverRow(name: string, index: number): string {
    const box = renderTextWithStyles(this.ticked.has(name) ? `[${Glyph.check}]` : "[ ]", {
      color: Color.success,
    });
    if (index !== this.cursor) return `  ${box} ${name}`;
    return (
      renderTextWithStyles(Glyph.chevron, { color: Color.highlight }) +
      `${box} ${renderTextWithStyles(name, { color: Color.highlight })}`
    );
  }

  private submitRow(index: number): string {
    const label = renderTextWithStyles(ENABLE_SELECTED, {
      bold: true,
      ...(index === this.cursor ? { color: Color.highlight } : {}),
    });
    const lead =
      index === this.cursor
        ? renderTextWithStyles(Glyph.chevron, { color: Color.highlight })
        : "  ";
    return `${lead}${SUBMIT_INDENT}${label}`;
  }

  private row(label: string, index: number): string {
    if (index !== this.cursor) return `  ${label}`;
    return renderTextWithStyles(`${Glyph.chevron}${label}`, { color: Color.highlight });
  }

  handleKey(key: KeyEventData): void {
    if (this.answered) return;
    if (key.name === "escape") {
      this.finish({ approved: [], rejected: this.servers(), approveFuture: false });
      return;
    }
    const rows = this.single() ? SINGLE_SERVER_OPTIONS.length : this.servers().length + 1;
    const moved = listSelectKey(key, {
      cursor: clampIndex(this.cursor, rows),
      count: rows,
      pageSize: this.pageRows,
    });
    if (moved !== undefined && !moved.activate) {
      this.cursor = moved.cursor;
    } else if (key.name === "return" || key.sequence === " ") {
      if (this.single()) {
        if (key.name === "return") this.answerSingle();
      } else {
        this.pressMulti(key.name === "return");
      }
    }
    this.ctx?.requestRender();
  }

  private answerSingle(): void {
    const [name = ""] = this.servers();
    if (this.cursor === CONTINUE_WITHOUT) {
      this.finish({ approved: [], rejected: [name], approveFuture: false });
      return;
    }
    this.finish({ approved: [name], rejected: [], approveFuture: this.cursor === 1 });
  }

  /** Space or Enter on a server ticks it; Enter on the last row sends the ticked ones. */
  private pressMulti(enter: boolean): void {
    const servers = this.servers();
    const name = servers[this.cursor];
    if (name === undefined) {
      if (!enter) return;
      this.finish({
        approved: servers.filter((server) => this.ticked.has(server)),
        rejected: servers.filter((server) => !this.ticked.has(server)),
        approveFuture: false,
      });
      return;
    }
    if (this.ticked.has(name)) this.ticked.delete(name);
    else this.ticked.add(name);
  }

  private finish(choice: McpApprovalChoice): void {
    if (this.answered) return;
    this.answered = true;
    this.props?.onDone(choice);
    this.close();
  }
}

export function createMcpApprovalPanel(
  close: () => void,
  props?: McpApprovalPanelProps,
): StringViewPanel {
  return new McpApprovalPanel(close, props);
}
