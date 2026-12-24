import { serverConfigLocation } from "@/kernel/mcp/config.ts";
import { maskMcpConfig, redactMcpText } from "@/kernel/mcp/display.ts";
import { displayMcpServerName } from "@/kernel/mcp/index.ts";
import { capitalize } from "@/kernel/std/text/text.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  type ScrollBodyResult,
  scrollBodyLines,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import {
  capabilities,
  formatCount,
  isRemote,
  type McpServerRow,
  serverAuthState,
  serverMenuOptions,
  serverStatus,
} from "@/ui/panels/mcp/data.ts";
import {
  inlineFactLine,
  numberedMenuLines,
  type TableRow,
  tableLines,
} from "@/ui/panels/mcp/rows.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const MOMENTS_NOTE = "This may take a few moments.";
export const SERVER_DETAIL_HINTS: [string, string][] = [
  ["↑/↓", "to navigate"],
  ["Enter", "to select"],
  ["Esc", "to back"],
];

/** What the open server is waiting on: a reconnect has its own screen, other updates a status line. */
export type McpServerBusy = { kind: "reconnect" } | { kind: "update"; label: string };

export function renderMcpServerDetail(input: {
  server: McpServerRow;
  width: number;
  terminalRows?: number | undefined;
  busy: McpServerBusy | null;
  error: string | null;
  menuIndex: number;
  nowMs?: number;
  scrollOffset?: number | undefined;
  onScrollState?: ((state: ScrollBodyResult) => void) | undefined;
}): string[] {
  const { server, width, busy, error, menuIndex } = input;
  const terminalRows = input.terminalRows ?? FALLBACK_TERMINAL_ROWS;
  const nowMs = input.nowMs ?? Date.now();
  if (busy?.kind === "reconnect" && isRemote(server.config)) {
    return renderFooterPanel(
      { command: "/mcp", maxRows: terminalRows, body: remoteReconnectLines(server.name, nowMs) },
      width,
    );
  }

  const spec: FooterPanelSpec = {
    command: "/mcp",
    flushTop: true,
    maxRows: terminalRows,
    ...(busy ? {} : { footerHints: SERVER_DETAIL_HINTS }),
    body: [],
  };
  const budget = footerPanelBodyBudget(spec, terminalRows, width);
  if (busy?.kind === "reconnect") {
    spec.body = [serverTitleLine(server), "", ...processReconnectLines(server.name, nowMs)];
    return renderFooterPanel(spec, width);
  }

  const contentWidth = panelContentWidth(width);
  const full = serverDetailBody({
    server,
    contentWidth,
    busy: busy?.label ?? null,
    error,
    menuIndex,
  });
  if (full.length <= budget || busy !== null) {
    input.onScrollState?.({
      lines: full,
      offset: 0,
      maxOffset: 0,
      pageSize: budget,
      overflows: false,
    });
    spec.body = full;
    return renderFooterPanel(spec, width);
  }

  // Keep title and menu options reachable on short terminals; scroll the info/error section between them.
  const title = serverTitleLine(server);
  const info = serverInfoLines(server, contentWidth);
  if (error) info.push("", ...serverErrorLines(redactMcpText(error, server.config), contentWidth));
  const menu = serverMenuLines(server, menuIndex);
  const menuBudget = Math.min(menu.length, budget === 1 ? 1 : budget - 1);
  const windowedMenu = windowedListBody({
    items: menu,
    cursor: menuIndex,
    budgetRows: menuBudget,
    renderItem: (row) => [row],
  }).lines;
  if (budget === 1) {
    input.onScrollState?.({
      lines: windowedMenu,
      offset: 0,
      maxOffset: 0,
      pageSize: 1,
      overflows: false,
    });
    spec.body = windowedMenu;
    return renderFooterPanel(spec, width);
  }
  const infoBudget = budget - 1 - windowedMenu.length;
  if (infoBudget <= 0) {
    input.onScrollState?.({
      lines: [title, ...windowedMenu],
      offset: 0,
      maxOffset: 0,
      pageSize: 1,
      overflows: false,
    });
    spec.body = [title, ...windowedMenu];
    return renderFooterPanel(spec, width);
  }
  const scrolled = scrollBodyLines({
    lines: info,
    offset: input.scrollOffset ?? 0,
    budgetRows: infoBudget,
  });
  input.onScrollState?.(scrolled);
  spec.body = [title, ...scrolled.lines, ...windowedMenu];
  return renderFooterPanel(spec, width);
}

/** `Server-name MCP Server`, the heading of every view about one server. */
export function serverTitleLine(server: McpServerRow): string {
  return renderTextWithStyles(`${capitalize(displayMcpServerName(server.name))} MCP Server`, {
    color: Color.panelAccent,
    bold: true,
  });
}

/**
 * One server's view: its title, the facts table, the last action's failure and the
 * numbered actions. Work in flight replaces the facts and actions with its label.
 */
export function serverDetailBody(input: {
  server: McpServerRow;
  contentWidth: number;
  busy: string | null;
  error: string | null;
  menuIndex: number;
}): string[] {
  const { server, contentWidth, busy, error, menuIndex } = input;
  const body = [serverTitleLine(server), ""];
  if (busy) {
    body.push(renderTextWithStyles(busy, { color: Color.muted }));
    return body;
  }
  body.push(...serverInfoLines(server, contentWidth));
  if (error) body.push("", ...serverErrorLines(redactMcpText(error, server.config), contentWidth));
  body.push("", ...serverMenuLines(server, menuIndex));
  return body;
}

/** A failed action, in red, wrapped under its own label. */
function serverErrorLines(error: string, contentWidth: number): string[] {
  return wrapProse(`Error: ${error}`, contentWidth).map((row) =>
    renderTextWithStyles(row, { color: Color.error }),
  );
}

/** The server's actions, numbered, with the cursor on `menuIndex`. */
export function serverMenuLines(server: McpServerRow, menuIndex: number): string[] {
  const options = serverMenuOptions(server);
  if (options.length === 0) {
    return [renderTextWithStyles("No actions available", { color: Color.muted })];
  }
  return numberedMenuLines(
    options.map((option) => option.label),
    menuIndex,
  );
}

/** A remote server is dialled again: its own screen, naming the server as configured. */
function remoteReconnectLines(serverName: string, nowMs: number): string[] {
  return [
    `${renderTextWithStyles("Connecting to ", { color: Color.text })}${renderTextWithStyles(serverName, { color: Color.text, bold: true })}${renderTextWithStyles("…", { color: Color.text })}`,
    "",
    `${renderTextWithStyles(spinnerFrame(nowMs), { color: Color.text })}  Establishing connection to MCP server`,
    "",
    renderTextWithStyles(MOMENTS_NOTE, { color: Color.muted }),
  ];
}

/** A local server process is restarted under the server's own title. */
function processReconnectLines(serverName: string, nowMs: number): string[] {
  return [
    `${renderTextWithStyles("Reconnecting to ", { color: Color.text })}${renderTextWithStyles(serverName, { color: Color.text, bold: true })}`,
    `${renderTextWithStyles(spinnerFrame(nowMs), { color: Color.text })}  Restarting MCP server process`,
    renderTextWithStyles(MOMENTS_NOTE, { color: Color.muted }),
  ];
}

/**
 * The facts about one server: a table of its state and where it is configured, then
 * what a connected server offers. A long command or path wraps under its own column.
 */
export function serverInfoLines(server: McpServerRow, contentWidth: number): string[] {
  const config = maskMcpConfig(server.config);
  const inspection = server.inspection;
  const rows: TableRow[] = [{ label: "Status", value: statusValue(server) }];

  if (config.type === "stdio") {
    const command = [config.command, ...config.args].join(" ");
    rows.push({ label: "Command", value: command, color: Color.muted });
  } else {
    if (inspection.status === "failed" && inspection.error) {
      rows.push({
        label: "Issue",
        value: redactMcpText(inspection.error, server.config),
        color: Color.muted,
      });
    }
    if (config.type !== "ws") rows.push({ label: "Auth", value: authValue(server) });
    rows.push({ label: "URL", value: config.url, color: Color.muted });
  }
  rows.push({
    label: "Config location",
    value: serverConfigLocation(process.cwd(), server.source),
    color: Color.muted,
  });

  const lines = tableLines(rows, contentWidth);
  if (inspection.status !== "connected") return lines;
  lines.push(inlineFactLine("Capabilities", capabilities(server), Color.text));
  if (inspection.tools.length > 0) {
    lines.push(inlineFactLine("Tools", formatCount(inspection.tools.length, "tool"), Color.muted));
  }
  if (inspection.toolsError && inspection.error) {
    lines.push(renderTextWithStyles("Issue: ", { bold: true }));
    for (const row of wrapProse(redactMcpText(inspection.error, server.config), contentWidth)) {
      lines.push(renderTextWithStyles(row, { color: Color.muted }));
    }
  }
  return lines;
}

/** The status glyph in its own hue, the wording in the body hue. */
function statusValue(server: McpServerRow): string {
  const status = serverStatus(server);
  return `${renderTextWithStyles(status.mark.glyph, { color: status.mark.color })} ${status.detail}`;
}

function authValue(server: McpServerRow): string {
  const state = serverAuthState(server);
  if (state === "not-signed-in")
    return renderTextWithStyles("not signed in", { color: Color.muted });
  if (state === "authenticated") {
    return `${renderTextWithStyles(Glyph.check, { color: Color.success })} authenticated`;
  }
  return `${renderTextWithStyles(Glyph.cross, { color: Color.error })} not authenticated`;
}
