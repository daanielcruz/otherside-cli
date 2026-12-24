import { taskIdFromOutputPath } from "@/engine/background/tasks/output-files.ts";
import { get as getToolHandler } from "@/engine/tools/registry.ts";
import { isMcpToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import {
  bashHeaderCommand,
  displayRouteModelName,
  readString,
  resolveArgBody,
  resolveArgSegments,
} from "@/ui/transcript/tool-render/args.ts";
import { resolveToolLabel } from "@/ui/transcript/tool-render/label.ts";
import {
  compactTitleLimit,
  toolTitleRows,
  WHOLE_TITLE,
} from "@/ui/transcript/tool-render/title.ts";
import type { ToolEntryData } from "@/ui/transcript/tool-render/types.ts";

/** How long a live foreground tool holds each loader phase. */
export const TOOL_PULSE_INTERVAL_MS = 600;

/**
 * A live unresolved tool alternates between its bullet and a blank. Its row is rendered
 * in the live frame, so a blank phase cannot become settled scrollback.
 */
function isPulseVisible(data: ToolEntryData): boolean {
  if (data.status !== "running" || data.isBackgrounded === true) return true;
  if (data.elapsedMs === undefined) return true;
  return Math.floor(data.elapsedMs / TOOL_PULSE_INTERVAL_MS) % 2 === 0;
}

/** The model that issued the Agent call is not evidence of the fork's route. */
export function agentToolRouteLabel(data: ToolEntryData): string {
  const route = data.agentRoute ?? data.completionChip?.modelRoute;
  return route ? displayRouteModelName(route) : (data.completionChip?.model ?? "");
}

function toolRouteLabel(data: ToolEntryData): string {
  if (data.name === "Agent") return agentToolRouteLabel(data);
  if (data.name === "GenerateImage" && data.producerRoute)
    return displayRouteModelName(data.producerRoute);
  return "";
}

export function formatHeadRows(
  data: ToolEntryData,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const hooks = getToolHandler(data.name)?.render;
  const displayedName = resolveToolLabel({
    name: data.name,
    args: data.args,
    mcpIdentity: data.mcpIdentity,
  });
  if (displayedName.length === 0) return [];

  const verbose = presentation !== "compact";
  const prefixWidth = stringWidth(`${Glyph.bullet} ${displayedName}`);
  const maxPathWidth = verbose ? null : Math.max(20, width - prefixWidth - 2);
  const argSegments = resolveArgSegments(hooks, data.name, data.args, {
    verbose,
    room: maxPathWidth,
  });
  const bashCommand = data.name === "Bash" ? bashHeaderCommand(data.args) : null;
  const argBody = resolveArgBody({
    name: data.name,
    bashCommand,
    argSegments,
    verbose,
    maxPathWidth,
  });
  const hasArgBody = bashCommand !== null ? bashCommand.length > 0 : argSegments.length > 0;
  const unresolved = data.status === "queued" || data.status === "running";
  const glyphColor = unresolved
    ? Color.muted
    : data.status === "error"
      ? Color.error
      : Color.success;
  const glyph = renderTextWithStyles(`${isPulseVisible(data) ? Glyph.bullet : " "} `, {
    color: glyphColor,
    dim: unresolved,
  });
  const name = renderTextWithStyles(displayedName, {
    bold: true,
    color: Color.titleStrong,
  });
  const title = {
    head: `${glyph}${name}`,
    headWidth: prefixWidth,
    argumentStyle: { color: Color.toolBody },
  };
  const limit = verbose ? WHOLE_TITLE : compactTitleLimit(data.name, data.args);
  if (data.name === "Bash" && bashCommand !== null && bashCommand.length > 0) {
    return toolTitleRows({ ...title, argument: bashCommand }, width, limit);
  }
  const readTaskId =
    data.name === "Read" ? taskIdFromOutputPath(readString(data.args, "file_path") ?? "") : null;
  const readTaskSuffix = readTaskId
    ? renderTextWithStyles(` ${readTaskId}`, { color: Color.muted })
    : "";
  const route = toolRouteLabel(data);
  const routeLabel = route ? renderTextWithStyles(` ${route}`, { color: Color.muted }) : "";

  if (verbose && isMcpToolName(data.name)) {
    const body = hasArgBody ? renderTextWithStyles(`(${argBody})`, { color: Color.toolBody }) : "";
    const indent = " ".repeat(stringWidth(`${Glyph.bullet} `));
    return wrapProse(name + body, Math.max(1, width - indent.length)).map(
      (row, index) => (index === 0 ? glyph : indent) + row,
    );
  }

  return toolTitleRows(
    { ...title, argument: hasArgBody ? argBody : "", suffix: readTaskSuffix + routeLabel },
    width,
    limit,
  );
}
