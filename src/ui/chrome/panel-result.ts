import type { TerminalColor } from "@/terminal-runtime";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import {
  FALLBACK_TERMINAL_ROWS,
  renderFooterPanel,
  renderPanelRowLine,
} from "@/ui/chrome/string-view-panel.ts";
import { Color } from "@/ui/theme/theme.ts";

export interface PanelResult {
  readonly message: string;
  readonly isError: boolean;
  readonly details?: readonly { label: string; value: string | undefined }[];
}

interface ResultBody extends PanelResult {
  readonly actions?: readonly string[];
  readonly cursor?: number;
  readonly labelWidth?: number;
  readonly messageColor?: TerminalColor;
}

/** Completed operations share a message, optional facts, and explicit next steps. */
export function panelResultBody(result: ResultBody, contentWidth: number): string[] {
  return [
    ...result.message.split("\n").map((line) =>
      renderTextWithStyles(line, {
        color: result.messageColor ?? (result.isError ? Color.error : Color.success),
      }),
    ),
    "",
    ...(result.details ?? []).map((detail) =>
      renderPanelRowLine(detail, contentWidth, result.labelWidth ?? 14),
    ),
    ...(result.actions ?? []).map((label, index) =>
      renderPanelRowLine(
        { label, selected: result.cursor === index },
        contentWidth,
        result.labelWidth ?? 22,
      ),
    ),
  ];
}

export function renderPanelResult(
  input: { command: string; title: string; result: PanelResult; maxRows?: number | undefined },
  width: number,
): string[] {
  return renderFooterPanel(
    {
      command: input.command,
      title: input.title,
      body: panelResultBody(input.result, Math.max(1, width - 4)),
      footerHints: [["Enter/Esc", "to continue"]],
      maxRows: input.maxRows ?? FALLBACK_TERMINAL_ROWS,
      flushTop: true,
    },
    width,
  );
}
