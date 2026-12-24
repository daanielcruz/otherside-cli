import { displayMcpServerName, type McpToolInfo, wireToolName } from "@/kernel/mcp/index.ts";
import { schemaProperties } from "@/kernel/mcp/protocol/tool-schema.ts";
import { computeItemCountWindow } from "@/kernel/std/list-window.ts";
import { clipWithCount } from "@/kernel/std/text/text.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  type ScrollBodyResult,
  scrollBodyLines,
} from "@/ui/chrome/string-view-panel.ts";
import { formatCount, type McpServerRow, TOOL_PAGE_SIZE } from "@/ui/panels/mcp/data.ts";
import { inlineFactLine, namedRowLines } from "@/ui/panels/mcp/rows.ts";
import {
  annotationLabels,
  PARAM_DESCRIPTION_MAX_CHARS,
  TOOL_DESCRIPTION_MAX_CHARS,
  toolDisplayName,
} from "@/ui/panels/mcp/tool-format.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const LIST_HINTS: [string, string][] = [
  ["↑/↓", "to navigate"],
  ["Enter", "to select"],
  ["Esc", "to back"],
];
const DETAIL_HINTS: [string, string][] = [["Esc", "to go back"]];
const PARAMETER_INDENT = "  ";

/** Keys of the tools list; a server with no tools only goes back. */
export function toolsListHints(toolCount: number): [string, string][] {
  return toolCount === 0 ? [["Esc", "to back"]] : LIST_HINTS;
}

export const TOOL_DETAIL_HINTS = DETAIL_HINTS;

/**
 * A server's tools, each named with the hints it declares. A roster longer than one
 * page windows around the cursor and the title counts where the cursor is.
 */
export function toolsListBody(
  server: McpServerRow,
  toolIndex: number,
  contentWidth: number,
  budgetRows?: number,
): string[] {
  const tools = server.inspection.tools;
  const maxHeader = budgetRows === undefined ? 3 : Math.max(0, budgetRows - 1);
  const fullHeaderCount = Math.min(3, maxHeader);
  const listBudget =
    budgetRows === undefined ? TOOL_PAGE_SIZE + 2 : Math.max(1, budgetRows - fullHeaderCount);
  const willOverflow = tools.length > Math.min(TOOL_PAGE_SIZE, listBudget);
  const markerRows = willOverflow ? (listBudget > 2 ? 2 : listBudget === 2 ? 1 : 0) : 0;
  const visibleCount = Math.min(TOOL_PAGE_SIZE, Math.max(1, listBudget - markerRows));

  const window = computeItemCountWindow({
    cursor: toolIndex,
    total: tools.length,
    visibleCount,
  });
  const paged = tools.length > visibleCount;
  const title = paged ? `Tools for ${server.name} ${window.counter}` : `Tools for ${server.name}`;
  const fullHeader: string[] = [
    renderTextWithStyles(title, { color: Color.panelAccent, bold: true }),
    renderTextWithStyles(formatCount(tools.length, "tool"), { color: Color.muted }),
    "",
  ];
  const body: string[] = fullHeader.slice(0, fullHeaderCount);
  if (tools.length === 0) {
    body.push(renderTextWithStyles("No tools available", { color: Color.muted }));
    return body;
  }
  const rows = namedRowLines(
    tools.map((tool, index) => ({
      name: toolDisplayName(tool),
      facts: annotationLabels(tool),
      selected: index === toolIndex,
    })),
    contentWidth,
  );
  const listLines: string[] = [];
  if (window.markerAbove !== undefined && markerRows >= 2) {
    listLines.push(renderTextWithStyles(window.markerAbove, { color: Color.muted }));
  }
  listLines.push(...rows.slice(window.from, window.to));
  if (window.markerBelow !== undefined && listLines.length < listBudget) {
    listLines.push(renderTextWithStyles(window.markerBelow, { color: Color.muted }));
  } else if (
    window.markerAbove !== undefined &&
    markerRows === 1 &&
    listLines.length < listBudget
  ) {
    listLines.unshift(renderTextWithStyles(window.markerAbove, { color: Color.muted }));
  }
  body.push(...listLines);
  return body;
}

export function renderMcpToolsList(input: {
  server: McpServerRow;
  toolIndex: number;
  terminalRows: number;
  width: number;
}): string[] {
  const { server, toolIndex, terminalRows, width } = input;
  const spec: FooterPanelSpec = {
    command: "/mcp",
    flushTop: true,
    footerHints: toolsListHints(server.inspection.tools.length),
    maxRows: terminalRows,
    body: [],
  };
  const budget = footerPanelBodyBudget(spec, terminalRows, width);
  spec.body = toolsListBody(server, toolIndex, panelContentWidth(width), budget);
  return renderFooterPanel(spec, width);
}

/** One tool: its names, what it does, and the parameters it takes. */
export function toolDetailBody(
  server: McpServerRow,
  tool: McpToolInfo,
  contentWidth: number,
): string[] {
  let title = renderTextWithStyles(toolDisplayName(tool), {
    color: Color.panelAccent,
    bold: true,
  });
  for (const label of annotationLabels(tool)) {
    title += renderTextWithStyles(` [${label}]`, { color: annotationColor(label) });
  }
  const body: string[] = [
    title,
    renderTextWithStyles(displayMcpServerName(server.name), { color: Color.muted }),
    "",
    inlineFactLine("Tool name", tool.name, Color.muted),
    inlineFactLine("Full name", wireToolName(server.name, tool.name), Color.muted),
  ];

  if (tool.description.length > 0) {
    body.push("", renderTextWithStyles("Description:", { bold: true }));
    const clipped = clipWithCount(tool.description, TOOL_DESCRIPTION_MAX_CHARS);
    for (const line of wrapProse(clipped, contentWidth)) {
      body.push(renderTextWithStyles(line, { color: Color.text }));
    }
  }

  const params = schemaProperties(tool.inputSchema);
  if (params.length > 0) {
    body.push("", renderTextWithStyles("Parameters:", { bold: true }));
    for (const param of params) body.push(...parameterLines(param, contentWidth));
  }
  return body;
}

export function renderMcpToolDetail(input: {
  server: McpServerRow;
  tool: McpToolInfo;
  terminalRows: number;
  width: number;
  scrollOffset?: number | undefined;
  onScrollState?: ((state: ScrollBodyResult) => void) | undefined;
}): string[] {
  const { server, tool, terminalRows, width } = input;
  const spec: FooterPanelSpec = {
    command: "/mcp",
    flushTop: true,
    footerHints: TOOL_DETAIL_HINTS,
    maxRows: terminalRows,
    body: [],
  };
  const allLines = toolDetailBody(server, tool, panelContentWidth(width));
  const budget = footerPanelBodyBudget(spec, terminalRows, width);
  const scrolled = scrollBodyLines({
    lines: allLines,
    offset: input.scrollOffset ?? 0,
    budgetRows: budget,
  });
  input.onScrollState?.(scrolled);
  spec.body = scrolled.lines;
  return renderFooterPanel(spec, width);
}

/**
 * `● name (required): type - description`: the name reads in the body hue, everything
 * describing it muted. A long description wraps under the bullet's text.
 */
function parameterLines(
  param: ReturnType<typeof schemaProperties>[number],
  contentWidth: number,
): string[] {
  const muted = (text: string) => renderTextWithStyles(text, { color: Color.muted });
  const description =
    param.description.length > 0
      ? ` - ${clipWithCount(param.description, PARAM_DESCRIPTION_MAX_CHARS)}`
      : "";
  const line =
    `${Glyph.bulletFilled} ${param.name}` +
    (param.required ? muted(" (required)") : "") +
    `: ${muted(`${param.type}${description}`)}`;
  const bulletIndent = " ".repeat(stringWidth(`${Glyph.bulletFilled} `));
  const width = Math.max(1, contentWidth - PARAMETER_INDENT.length);
  return wrapProse(line, width).map(
    (row, index) => PARAMETER_INDENT + (index === 0 ? row : bulletIndent + row),
  );
}

function annotationColor(label: string): TerminalColor {
  if (label === "destructive") return Color.error;
  if (label === "read-only") return Color.success;
  return Color.muted;
}
