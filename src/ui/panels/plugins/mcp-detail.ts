import type { McpToolInfo } from "@/kernel/mcp/index.ts";
import type { McpServerRow } from "@/ui/panels/mcp/data.ts";
import { SERVER_DETAIL_HINTS, serverDetailBody } from "@/ui/panels/mcp/server-detail.ts";
import {
  TOOL_DETAIL_HINTS,
  toolDetailBody,
  toolsListBody,
  toolsListHints,
} from "@/ui/panels/mcp/tools.ts";
import type { PanelDetailView } from "@/ui/panels/plugins/chrome.ts";

/**
 * The MCP views reached from an installed row. They are the `/mcp` views themselves,
 * framed by this panel's tabs instead of the `/mcp` chrome.
 */
export function mcpDetailView(input: {
  server: McpServerRow;
  contentWidth: number;
  busy: string | null;
  menuIndex: number;
}): PanelDetailView {
  return {
    body: serverDetailBody({ ...input, error: null }),
    footerHints: input.busy ? [["Esc", "wait…"]] : SERVER_DETAIL_HINTS,
  };
}

export function mcpToolsView(input: {
  server: McpServerRow;
  toolsIndex: number;
  contentWidth: number;
}): PanelDetailView {
  const { server, toolsIndex, contentWidth } = input;
  return {
    body: toolsListBody(server, toolsIndex, contentWidth),
    footerHints: toolsListHints(server.inspection.tools.length),
  };
}

export function mcpToolDetailView(input: {
  server: McpServerRow;
  tool: McpToolInfo;
  contentWidth: number;
}): PanelDetailView {
  return {
    body: toolDetailBody(input.server, input.tool, input.contentWidth),
    footerHints: TOOL_DETAIL_HINTS,
  };
}
