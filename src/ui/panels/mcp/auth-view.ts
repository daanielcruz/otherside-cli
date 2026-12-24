import { wrapProse, wrapUrlLink } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  renderFooterPanel,
  type ScrollBodyResult,
  scrollBodyLines,
} from "@/ui/chrome/string-view-panel.ts";
import type { McpAuthState } from "@/ui/panels/mcp/authentication.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const CONTENT_PAD = 2;
const RETURN_HINT_INDENT = "   ";
const COPY_HINT = "If your browser doesn't open automatically, copy this URL manually";
const PASTE_HINT =
  "If the redirect page shows a connection error, paste the URL from your browser's address bar:";
const PASTE_PROMPT = "URL > ";
const RETURN_HINT = "Return here after authenticating in your browser. Press Esc to go back.";

/**
 * The in-flight sign-in screen. It names the server exactly as configured, says a
 * browser will open, and once the authorize URL exists offers it for copying plus a
 * field for pasting the redirect URL back when the loopback page cannot load.
 */
export function renderMcpAuth(
  auth: McpAuthState,
  width: number,
  nowMs = Date.now(),
  options?: {
    terminalRows?: number | undefined;
    scrollOffset?: number | undefined;
    onScrollState?: ((state: ScrollBodyResult) => void) | undefined;
  },
): string[] {
  const contentWidth = Math.max(1, width - CONTENT_PAD * 2);
  const terminalRows = options?.terminalRows ?? FALLBACK_TERMINAL_ROWS;
  const body: string[] = [
    renderTextWithStyles(`Authenticating with ${auth.serverName}…`, { color: Color.brand }),
    "",
    `${renderTextWithStyles(spinnerFrame(nowMs), { color: Color.text })}  A browser window will open for authentication`,
    "",
  ];

  if (auth.url.length > 0) {
    body.push(...copyHintRows(auth.urlCopied === true, contentWidth));
    body.push(...wrapUrlLink(auth.url, contentWidth));
    body.push("", "");
    body.push(...wrapProse(PASTE_HINT, contentWidth).map(muted));
    body.push(pasteFieldRow(auth.pasted, contentWidth));
    body.push("");
  }

  const returnWidth = Math.max(1, contentWidth - RETURN_HINT_INDENT.length);
  for (const row of wrapProse(RETURN_HINT, returnWidth)) body.push(RETURN_HINT_INDENT + muted(row));

  const spec: FooterPanelSpec = { command: "/mcp", maxRows: terminalRows, body: [] };
  const budget = footerPanelBodyBudget(spec, terminalRows, width);
  const scrolled = scrollBodyLines({
    lines: body,
    offset: options?.scrollOffset ?? 0,
    budgetRows: budget,
  });
  options?.onScrollState?.(scrolled);
  spec.body = scrolled.lines;
  return renderFooterPanel(spec, width);
}

/** The copy hint, closed by the copy state on its last row when it fits there. */
function copyHintRows(copied: boolean, width: number): string[] {
  const label = copied ? "(Copied!)" : "(c to copy)";
  const styledLabel = renderTextWithStyles(label, { color: copied ? Color.success : Color.muted });
  const rows = wrapProse(COPY_HINT, width);
  const last = rows.pop() ?? "";
  if (stringWidth(last) + 1 + stringWidth(label) <= width) {
    return [...rows.map(muted), `${muted(last)} ${styledLabel}`];
  }
  return [...rows.map(muted), muted(last), styledLabel];
}

/** The paste field keeps its cursor in view by showing the tail of a long paste. */
function pasteFieldRow(pasted: string, width: number): string {
  const room = Math.max(1, width - stringWidth(PASTE_PROMPT) - stringWidth(Glyph.blockHalf));
  let visible = pasted.slice(-room);
  while (stringWidth(visible) > room) visible = visible.slice(1);
  return (
    muted(PASTE_PROMPT) +
    renderTextWithStyles(`${visible}${Glyph.blockHalf}`, { color: Color.text })
  );
}

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}
