import { get as getAgent } from "@/engine/agents/registry.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { filePathSegment } from "@/engine/tools/contract.ts";
import { parseSedEditInvocation } from "@/engine/tools/index.ts";
import {
  isProviderId,
  type ProviderId,
  type ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import { osc8FileLink, stringWidth, terminalAllowsLinks } from "@/terminal-runtime";
import { clipFlat, truncatePathMiddle } from "@/ui/transcript/tool-render/format.ts";
import { SILENT_TOOL_NAMES } from "@/ui/transcript/tool-render/silent-tools.ts";
import {
  isPageAction,
  pageActionArgument,
  pageActionTitle,
  pageTarget,
  webSearchAction,
} from "@/ui/transcript/tool-render/web-search-action.ts";

const SILENT_TOOL_DISPLAY_NAMES = Object.fromEntries(
  SILENT_TOOL_NAMES.map((name) => [name, ""] as const),
);

export const DISPLAY_NAME_OVERRIDES: Record<string, string> = {
  WebFetch: "Fetch",
  WebSearch: "Web Search",
  analyze_image: "Analyze Image",
  NotebookEdit: "Edit Notebook",
  TaskStop: "Stop Task",
  ListMcpResourcesTool: "listMcpResources",
  ReadMcpResourceTool: "readMcpResource",
  ...SILENT_TOOL_DISPLAY_NAMES,
};

export function displayNameFor(name: string, args: unknown): string {
  if (name === "WebSearch") {
    const action = webSearchAction(args);
    if (isPageAction(action)) return pageActionTitle(action);
    if (readString(args, "source") === "x") return "X Search";
  }
  if (name === "Agent") {
    const sub = readString(args, "subagent_type");
    if (sub) return getAgent(sub)?.name ?? sub;
  }
  const override = DISPLAY_NAME_OVERRIDES[name];
  if (override !== undefined) return override;
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      const server = rest.slice(0, sep);
      const tool = rest.slice(sep + 2);
      return `${server} - ${tool} (MCP)`;
    }
    return `${rest} (MCP)`;
  }
  return name;
}

export function displayModelName(modelId: string): string {
  return modelId;
}

/** Display name for a fully-identified route; historical model-only entries stay raw. */
export function displayRouteModelName(route: ProviderModelRoute): string {
  return findModel(route)?.displayName ?? route.model;
}

export function agentModelSuffix(
  name: string,
  args: unknown,
  provider: ProviderId,
  providerShortKey: string,
  currentModel?: string,
): string | undefined {
  if (name !== "Agent") return undefined;
  const sub = readString(args, "subagent_type");
  if (!sub) return undefined;
  const def = getAgent(sub);
  if (!def) return undefined;
  const callOverride = readString(args, "model");
  const defOverride = def.model[providerShortKey];
  const modelId = callOverride ?? defOverride?.model ?? currentModel;
  // An explicit provider pin moves the display route off the session provider;
  // without it the model resolves under the session provider as before.
  const callProvider = readString(args, "provider");
  const routeProvider =
    callProvider !== undefined && isProviderId(callProvider) ? callProvider : provider;
  if (!modelId || (modelId === currentModel && routeProvider === provider)) return undefined;
  const m = findModel({ provider: routeProvider, model: modelId });
  return m?.displayName ?? modelId;
}

export function readString(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const v = (args as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

export function readNumber(args: unknown, key: string): number | undefined {
  if (!args || typeof args !== "object") return undefined;
  const v = (args as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}

export type ArgSegment = import("@/engine/tools/contract.ts").ToolArgSegment;

/** How a title's argument is summarized. */
export interface SummaryOptions {
  verbose?: boolean | undefined;
  /** Cells between the title's brackets, when the caller has laid the title out. */
  room?: number | null | undefined;
}

export function resolveArgSegments(
  hooks: import("@/engine/tools/contract.ts").ToolRenderHooks | undefined,
  name: string,
  args: unknown,
  options?: SummaryOptions,
): ArgSegment[] {
  if (hooks?.summarizeArgSegments) return hooks.summarizeArgSegments(args, options);
  if (hooks?.summarizeArgs) return toSegments(hooks.summarizeArgs(args, options));
  return summarizeArgSegments(name, args, options);
}

export interface FormatSegmentsOptions {
  verbose?: boolean | undefined;
  maxPathWidth?: number | null | undefined;
}

function formatSegmentLabel(seg: ArgSegment, options?: FormatSegmentsOptions): string {
  if (seg.kind !== "path") return seg.text;
  const raw = options?.verbose ? seg.path : seg.text;
  const maxWidth = options?.verbose ? null : (options?.maxPathWidth ?? null);
  return maxWidth !== null && maxWidth !== undefined ? truncatePathMiddle(raw, maxWidth) : raw;
}

export function segmentsText(segs: ArgSegment[], options?: FormatSegmentsOptions): string {
  return segs.map((s) => formatSegmentLabel(s, options)).join("");
}

export function segmentsToAnsi(segs: ArgSegment[], options?: FormatSegmentsOptions): string {
  const nonPathWidth = segs
    .filter((s) => s.kind !== "path")
    .reduce((sum, s) => sum + stringWidth(s.text), 0);
  const pathBudget =
    options?.maxPathWidth !== null && options?.maxPathWidth !== undefined
      ? Math.max(20, options.maxPathWidth - nonPathWidth)
      : null;
  const effectiveOptions: FormatSegmentsOptions = {
    ...options,
    maxPathWidth: pathBudget,
  };
  if (!terminalAllowsLinks()) return segmentsText(segs, effectiveOptions);
  return segs
    .map((s) =>
      s.kind === "path"
        ? osc8FileLink({ path: s.path, label: formatSegmentLabel(s, effectiveOptions) })
        : s.text,
    )
    .join("");
}

export function toSegments(s: string): ArgSegment[] {
  if (s.length === 0) return [];
  return [{ kind: "text", text: s }];
}

export function summarizeArgSegments(
  name: string,
  args: unknown,
  options?: SummaryOptions,
): ArgSegment[] {
  if (!args || typeof args !== "object") return [];
  const obj = args as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return [];
  if (name === "ToolSearch" || name.startsWith("Task")) return [];
  if (name.startsWith("mcp__")) return [];

  const fpField =
    readString(obj, "file_path") ?? readString(obj, "path") ?? readString(obj, "notebook_path");
  if (
    (name === "Read" || name === "Edit" || name === "Write" || name === "NotebookEdit") &&
    fpField
  ) {
    const out: ArgSegment[] = [];
    out.push(filePathSegment(fpField));
    if (name === "Read") {
      const pages = readString(obj, "pages");
      if (pages) {
        out.push({ kind: "text", text: ` · pages ${clipFlat(pages, 20)}` });
      } else if (options?.verbose) {
        const offset = readNumber(obj, "offset");
        const limit = readNumber(obj, "limit");
        if (offset !== undefined && limit !== undefined) {
          out.push({
            kind: "text",
            text: ` · lines ${offset}-${offset + Math.max(0, limit - 1)}`,
          });
        } else if (offset !== undefined) {
          out.push({ kind: "text", text: ` · from line ${offset}` });
        } else if (limit !== undefined) {
          out.push({ kind: "text", text: ` · lines 1-${limit}` });
        }
      }
    } else if (name === "NotebookEdit") {
      const cell = readString(obj, "cell_id");
      if (cell) out.push({ kind: "text", text: `@${clipFlat(cell, 40)}` });
    }
    return out;
  }
  const flat = summarizeArgs(name, args, options);
  return flat.length === 0 ? [] : [{ kind: "text", text: flat }];
}

export function summarizeArgs(name: string, args: unknown, options?: SummaryOptions): string {
  if (!args || typeof args !== "object") return "";
  const obj = args as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return "";

  if (name === "ToolSearch" || name.startsWith("Task")) return "";
  if (name.startsWith("mcp__")) return "";

  if (name === "Bash") {
    const cmd = readString(obj, "command");
    if (cmd) {
      const sedInfo = parseSedEditInvocation(cmd);
      if (sedInfo) return sedInfo.filePath;
      return clipFlat(cmd, 90);
    }
  }
  if (name === "Skill") {
    const s = readString(obj, "skill");
    if (s) {
      const trimmed = s.trim();
      return trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    }
  }
  if (name === "Agent") {
    const s = readString(obj, "description");
    if (s) return s.replace(/\s+/g, " ").trim();
  }
  if (name === "SendMessage") {
    const to = readString(obj, "to");
    const label = readString(obj, "summary")?.trim();
    if (to && label) return `to=${clipFlat(to, 40)}, summary=${clipFlat(label, 60)}`;
  }
  if (name === "Read") {
    const fp = readString(obj, "file_path");
    if (fp) {
      let header = fp;
      const pages = readString(obj, "pages");
      if (pages) {
        header += ` · pages ${clipFlat(pages, 20)}`;
      } else if (options?.verbose) {
        const offset = readNumber(obj, "offset");
        const limit = readNumber(obj, "limit");
        if (offset !== undefined && limit !== undefined) {
          header += ` · lines ${offset}-${offset + Math.max(0, limit - 1)}`;
        } else if (offset !== undefined) {
          header += ` · from line ${offset}`;
        } else if (limit !== undefined) {
          header += ` · lines 1-${limit}`;
        }
      }
      return header;
    }
  }
  if (name === "Edit" || name === "Write") {
    const fp = readString(obj, "file_path");
    if (fp) return fp;
  }
  if (name === "WebFetch") {
    const u = readString(obj, "url");
    if (u) {
      if (!options?.verbose) return u;
      const offset = readNumber(obj, "offset");
      return `url: "${u}"${offset ? `, offset: ${offset}` : ""}`;
    }
  }
  if (name === "WebSearch") return webSearchSummary(obj, options);
  if (name === "analyze_image") {
    const prompt = readString(obj, "prompt");
    if (prompt) return options?.verbose ? prompt : clipFlat(prompt, 80);
    const source = readString(obj, "imageSource");
    if (source) return options?.verbose ? source : clipFlat(source, 80);
  }
  if (name === "NotebookEdit") {
    const path = readString(obj, "notebook_path") ?? "";
    const cell = readString(obj, "cell_id") ?? "";
    if (path && cell) return `${clipFlat(path, 70)}@${clipFlat(cell, 40)}`;
    if (path) return clipFlat(path, 80);
    if (cell) return `@${clipFlat(cell, 40)}`;
  }

  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj).slice(0, 2)) {
    let rendered: string;
    if (typeof v === "string") rendered = clipFlat(v, 60);
    else if (typeof v === "number" || typeof v === "boolean") rendered = String(v);
    else rendered = clipFlat(JSON.stringify(v), 40);
    parts.push(`${k}=${rendered}`);
  }
  return parts.join(", ");
}

/**
 * A web search names what it searched for, or the page it read or searched in. Its call
 * also records how it ran — the provider, timings, the provider's own item — and none of
 * that is an argument, so a search never falls back to listing its fields.
 */
function webSearchSummary(args: Record<string, unknown>, options?: SummaryOptions): string {
  const action = webSearchAction(args);
  if (isPageAction(action)) {
    return pageActionArgument(pageTarget(args, action), {
      full: options?.verbose === true,
      room: options?.room,
    });
  }
  const query = readString(args, "query");
  if (!query) return "";
  let message = `"${query}"`;
  if (options?.verbose) {
    const allowed = Array.isArray(args.allowed_domains)
      ? args.allowed_domains.filter((d): d is string => typeof d === "string")
      : [];
    if (allowed.length > 0) message += `, only allowing domains: ${allowed.join(", ")}`;
    const blocked = Array.isArray(args.blocked_domains)
      ? args.blocked_domains.filter((d): d is string => typeof d === "string")
      : [];
    if (blocked.length > 0) message += `, blocking domains: ${blocked.join(", ")}`;
  }
  return message;
}

/**
 * The command a Bash title shows, or null when the title names something else (a sed edit
 * names the file it edits). How much of it a presentation shows is the title's limit.
 */
export function bashHeaderCommand(args: unknown): string | null {
  const cmd = readString(args, "command");
  if (cmd === undefined || cmd.length === 0) return null;
  if (parseSedEditInvocation(cmd) !== null) return null;
  return cmd;
}

export function resolveArgBody(options: {
  name: string;
  bashCommand: string | null;
  argSegments: ArgSegment[];
  verbose?: boolean | undefined;
  maxPathWidth?: number | null | undefined;
}): string {
  if (options.bashCommand !== null) {
    return options.bashCommand;
  }
  if (options.name === "Workflow") {
    // Verbose baseline renders the script verbatim inside the parens — no
    // post-processing. The script's own trailing newline (or lack of it)
    // decides whether the closing paren lands on its own line.
    return segmentsText(options.argSegments, { verbose: options.verbose });
  }
  return segmentsToAnsi(options.argSegments, {
    verbose: options.verbose,
    maxPathWidth: options.maxPathWidth,
  });
}

export function formatNumberCompact(n: number): string {
  if (n < 1000) return String(n);
  const units: [number, string][] = [
    [1_000_000_000_000, "t"],
    [1_000_000_000, "b"],
    [1_000_000, "m"],
    [1_000, "k"],
  ];
  for (let i = 0; i < units.length; i++) {
    const tuple = units[i];
    if (!tuple) continue;
    const [div, suffix] = tuple;
    if (n >= div) {
      const scaled = n / div;
      const rounded = Math.round(scaled * 10) / 10;
      if (rounded >= 1000 && i > 0) {
        const previous = units[i - 1];
        if (!previous) continue;
        const pscaled = n / previous[0];
        const prounded = Math.round(pscaled * 10) / 10;
        return prounded % 1 === 0
          ? `${prounded}${previous[1]}`
          : `${prounded.toFixed(1)}${previous[1]}`;
      }
      return rounded % 1 === 0 ? `${rounded}${suffix}` : `${rounded.toFixed(1)}${suffix}`;
    }
  }
  return String(n);
}
