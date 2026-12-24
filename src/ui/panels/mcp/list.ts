import { displayMcpServerName } from "@/kernel/mcp/index.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import {
  formatCount,
  groupServerRows,
  type McpGroup,
  type McpServerRow,
  serverStatus,
} from "@/ui/panels/mcp/data.ts";
import { namedRowLines } from "@/ui/panels/mcp/rows.ts";
import { Color } from "@/ui/theme/theme.ts";

const HEADING_INDENT = "  ";
const OVERFLOW_INDENT = 2;
const DEBUG_HINT = "※ Run otherside --debug to see error logs";
const LIST_HINTS: [string, string][] = [
  ["↑/↓", "to navigate"],
  ["Enter", "to confirm"],
  ["Esc", "to cancel"],
];
const EMPTY_HINTS: [string, string][] = [["Esc", "to cancel"]];
/** The list's key hints sit one column in, under the frame rather than the rows. */
const FOOTER_PADDING_X = 1;

/** One rendered row of the list body; only server rows hold a place in the cursor order. */
interface BodyRow {
  line: string;
  serverIndex?: number;
}

/**
 * The configured servers, grouped under their scope with the config file each came
 * from, every row led by its status glyph. A long roster windows around the cursor,
 * headings and spacers included, and says how many rows lie beyond each edge.
 */
export function renderMcpList(input: {
  rows: McpServerRow[];
  loading: boolean;
  error: string | null;
  serverIndex: number;
  terminalRows: number;
  width: number;
}): string[] {
  const { rows, loading, error, serverIndex, terminalRows, width } = input;
  const contentWidth = panelContentWidth(width);
  const failed = !loading && rows.some((row) => row.inspection.status === "failed");
  const empty = loading || error !== null || rows.length === 0;

  const head = [
    renderTextWithStyles(subtitleText(rows.length, loading, error), { color: Color.muted }),
    "",
  ];
  const tail = failed ? ["", renderTextWithStyles(DEBUG_HINT, { color: Color.muted })] : [];
  const spec: FooterPanelSpec = {
    command: "/mcp",
    title: "Manage MCP servers",
    flushTop: true,
    footerHints: empty ? EMPTY_HINTS : LIST_HINTS,
    footerPaddingX: FOOTER_PADDING_X,
    maxRows: terminalRows,
    body: [],
  };

  if (empty) {
    spec.body = [...head, renderTextWithStyles(emptyLabel(loading, error), { color: Color.muted })];
    return renderFooterPanel(spec, width);
  }

  const bodyRows = groupedRows(groupServerRows(rows, process.cwd()), serverIndex, contentWidth);
  const budget =
    footerPanelBodyBudget({ ...spec, body: [] }, terminalRows, width) - head.length - tail.length;
  spec.body = [...head, ...windowedRows(bodyRows, serverIndex, budget), ...tail];
  return renderFooterPanel(spec, width);
}

function subtitleText(count: number, loading: boolean, error: string | null): string {
  if (loading) return "loading…";
  if (error) return "error";
  return formatCount(count, "server");
}

function emptyLabel(loading: boolean, error: string | null): string {
  if (loading) return "Checking MCP server health…";
  return error ?? "No MCP servers configured";
}

function groupedRows(groups: McpGroup[], serverIndex: number, contentWidth: number): BodyRow[] {
  const ordered = groups.flatMap((group) => group.rows);
  const lines = namedRowLines(
    ordered.map((row, index) => {
      const status = serverStatus(row);
      return {
        name: displayMcpServerName(row.name),
        mark: status.mark,
        facts: status.facts,
        selected: index === serverIndex,
      };
    }),
    contentWidth,
  );
  const out: BodyRow[] = [];
  let next = 0;
  for (const group of groups) {
    out.push({ line: headingLine(group, contentWidth) });
    for (const _row of group.rows) {
      out.push({ line: lines[next]!, serverIndex: next });
      next += 1;
    }
    out.push({ line: "" });
  }
  out.pop();
  return out;
}

function headingLine(group: McpGroup, contentWidth: number): string {
  const label = renderTextWithStyles(group.label, { bold: true });
  if (!group.path) return HEADING_INDENT + label;
  const room = contentWidth - stringWidth(HEADING_INDENT) - stringWidth(group.label);
  const path = truncateEllipsis(` (${group.path})`, Math.max(0, room));
  return HEADING_INDENT + label + renderTextWithStyles(path, { color: Color.muted });
}

/** The rows that fit, keeping the cursor in view with a count of what lies above and below. */
function windowedRows(rows: BodyRow[], serverIndex: number, budget: number): string[] {
  const cursor = Math.max(
    0,
    rows.findIndex((row) => row.serverIndex === serverIndex),
  );
  return windowedListBody({
    items: rows,
    cursor,
    budgetRows: budget,
    markerIndent: OVERFLOW_INDENT,
    renderItem: (row) => [row.line],
  }).lines;
}
