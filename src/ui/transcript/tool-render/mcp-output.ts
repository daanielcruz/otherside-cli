import { stringWidth } from "@/terminal-runtime";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, type ColorValue, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { type ImageRowData, imageRows, withUrlLinks } from "@/ui/transcript/entry-text.ts";
import { lexMarkdown } from "@/ui/transcript/markdown/lexer.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";
import {
  foldOutputRows,
  outputFoldHint,
  type TranscriptPresentation,
} from "@/ui/transcript/presentation.ts";
import {
  formatMcpResultText,
  outputLineRows,
  safeContent,
} from "@/ui/transcript/tool-render/format.ts";
import { payloadFromError } from "@/ui/transcript/tool-render/payload.ts";

interface ContentLayout {
  readonly rowWidth: number;
  readonly bodyWidth: number;
  readonly collapsed: boolean;
}

function contentRows(text: string, layout: ContentLayout): string[] {
  const { rowWidth, bodyWidth: width, collapsed } = layout;
  const content = safeContent(text);
  if (content.trim().length === 0) return [];
  const formatted = formatMcpResultText(content);
  // JSON remains data even when its strings contain Markdown or web addresses.
  try {
    JSON.parse(content);
    return formatted
      .split("\n")
      .flatMap((line) => outputLineRows(withUrlLinks(line), rowWidth, collapsed));
  } catch {
    const plain = lexMarkdown(content, { complete: true }).every(
      (token) =>
        token.type === "space" ||
        (token.type === "paragraph" &&
          token.tokens?.every((child) => child.type === "text" && !("tokens" in child))),
    );
    if (plain)
      return content
        .trimEnd()
        .split("\n")
        .flatMap((line) => wrapProse(withUrlLinks(line), width));
    return renderMarkdownLines(content, width, { links: "remote" });
  }
}

export function mcpOutputRows(input: {
  blocks: Array<{ type: "text"; text: string } | ({ type: "image" } & ImageRowData)>;
  width: number;
  presentation: TranscriptPresentation;
  isError: boolean;
  suppressHead: boolean;
  warning?: string;
}): string[] {
  const output: string[] = [];
  let hiddenRows = 0;
  const expanded = input.presentation !== "compact";
  const columns = Number.isFinite(input.width) ? Math.max(1, Math.floor(input.width)) : 1;
  // At very narrow widths omit chrome rather than spending the content's last cell.
  const gutterWidth = stringWidth(GUTTER_CONT);
  const showGutter = columns > gutterWidth;
  const bodyWidth = showGutter ? columns - gutterWidth : columns;

  if (input.warning && !input.isError) {
    appendBlock(wrapProse(safeContent(input.warning), bodyWidth), Color.warning);
  }
  for (const [index, block] of input.blocks.entries()) {
    if (block.type === "image") {
      appendBlock(imageRows(block, bodyWidth), Color.toolBody);
      continue;
    }
    const error = input.isError && index === 0 ? payloadFromError(block.text) : null;
    let text = error?.kind === "preview" ? error.text : block.text;
    let errorLabel: string[] = [];
    if (error) {
      try {
        JSON.parse(block.text);
        text = block.text;
        errorLabel = wrapProse("Error:", bodyWidth);
      } catch {
        // Text errors carry their label inside the formatted content.
      }
    }
    appendBlock(
      [...errorLabel, ...contentRows(text, { rowWidth: columns, bodyWidth, collapsed: !expanded })],
      input.isError ? Color.error : Color.toolBody,
    );
  }
  if (hiddenRows > 0) {
    for (const line of wrapProse(outputFoldHint(hiddenRows), bodyWidth)) {
      appendRow(line, Color.muted);
    }
  }
  return output;

  function appendBlock(physical: string[], color: ColorValue): void {
    if (physical.length === 0) return;
    if (output.length > 0) appendRow("", color);
    const folded = foldOutputRows(physical, { expanded });
    for (const line of folded.visible) appendRow(line, color);
    hiddenRows += folded.hidden;
  }

  function appendRow(line: string, color: ColorValue): void {
    const gutter = output.length === 0 && !input.suppressHead ? GUTTER_HEAD : GUTTER_CONT;
    output.push(
      (showGutter ? renderTextWithStyles(gutter, { color: Color.muted }) : "") +
        renderTextWithStyles(line, { color }),
    );
  }
}
