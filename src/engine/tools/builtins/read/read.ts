import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import {
  type BackgroundTaskKind,
  get as getBackgroundTask,
} from "@/engine/background/tasks/background.ts";
import { isTaskOutputPath, taskIdFromOutputPath } from "@/engine/background/tasks/output-files.ts";
import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import {
  bytesPerTokenByExtension,
  estimateFileTokens,
} from "@/engine/session/compact/token-count.ts";
import { readNotebookBlocks } from "@/engine/tools/_infra/notebook-read.ts";
import {
  isNetworkSharePath,
  NETWORK_SHARE_PATH_ERROR,
} from "@/engine/tools/builtins/path-guards.ts";
import type { ToolArgSegment, ToolHandler } from "@/engine/tools/contract.ts";
import { filePathSegment } from "@/engine/tools/contract.ts";
import ReadSchema from "@/harness/tools/Read/tool.json" with { type: "json" };
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  allowLargeHint,
  fileTooLargeMessage,
  type LiftedRoom,
  liftedRoom,
  type ReadLimits,
  STANDARD_READ_LIMITS,
  tooManyTokensMessage,
} from "./limits.ts";
import { readImageBranch, readPdfBranch } from "./read-media.ts";
import { type LineRange, readScopeKey, readSetInsert, readState, recordFileView } from "./state.ts";

export function getReadToolDescription(opts: { lean?: boolean } = {}): string {
  return opts.lean ? ReadSchema.description.lean : ReadSchema.description.full;
}

export const FILE_UNCHANGED_STUB =
  "File unchanged since last read. The content from the earlier Read tool_result in this conversation is still current — refer to that instead of re-reading.";

/**
 * The limits one read runs under. allow_large raises them up to the room left in
 * the context; the room is read only when the read asks for it or overflows.
 */
class ReadBudget {
  private room: LiftedRoom | undefined | null = null;

  constructor(
    private readonly ctx: RequestContext,
    private readonly ext: string,
    readonly optedIn: boolean,
  ) {}

  private lifted(): LiftedRoom | undefined {
    if (this.room === null) {
      this.room =
        this.ctx.contextRoom === undefined
          ? undefined
          : liftedRoom(this.ctx.contextRoom, bytesPerTokenByExtension(this.ext));
    }
    return this.room;
  }

  limits(): ReadLimits {
    if (!this.optedIn) return STANDARD_READ_LIMITS;
    return this.lifted()?.raised ?? STANDARD_READ_LIMITS;
  }

  hint(size: { bytes?: number; tokens?: number }): string {
    return allowLargeHint(this.lifted(), this.optedIn, size);
  }

  /** A lifted read keeps the room it took, so later reads this round see less. */
  claim(tokens: number): void {
    if (this.optedIn && this.lifted()?.raised !== undefined) this.ctx.contextRoom?.claim(tokens);
  }
}

function tokenCapError(
  toolUseId: string,
  tokenCount: number,
  budget: ReadBudget,
  lines?: number,
): ToolResult {
  const { maxTokens } = budget.limits();
  const fitting = lines === undefined ? 0 : linesWithinTokens(lines, tokenCount, maxTokens);
  return err(
    toolUseId,
    tooManyTokensMessage(
      tokenCount,
      maxTokens,
      budget.hint({ tokens: tokenCount }),
      fitting > 0 ? fitting : undefined,
    ),
  );
}

const STDIO_DEVICE_DENYLIST = new Set([
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/tty",
  "/dev/console",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/full",
  "/proc/self/fd/0",
  "/proc/self/fd/1",
  "/proc/self/fd/2",
]);

const BLOCKED_EXTENSIONS = new Set([
  "exe",
  "dll",
  "so",
  "dylib",
  "a",
  "lib",
  "o",
  "bin",
  "dat",
  "class",
  "jar",
  "war",
  "pyc",
  "pyo",
  "pyd",
  "zip",
  "tar",
  "gz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "zst",
  "mp3",
  "mp4",
  "mov",
  "avi",
  "mkv",
  "wav",
  "flac",
  "ogg",
  "webm",
  "wasm",
]);

function isHallucinatedTaskOutputPath(p: string): boolean {
  if (isTaskOutputPath(p)) return false;
  return p.includes(".otherside/tasks/") || p.includes("/otherside/tasks/");
}

function findSimilarFile(filePath: string): string | null {
  const dir = dirname(filePath);
  const target = basename(filePath).toLowerCase();
  if (target.length === 0) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  let best: { name: string; score: number } | null = null;
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (lower === target) return join(dir, name);
    const dist = editDistance(lower, target);
    const maxLen = Math.max(lower.length, target.length);
    if (maxLen === 0) continue;
    const similarity = 1 - dist / maxLen;
    const score = Math.round(similarity * 100);
    const threshold = target.length <= 4 ? 75 : 60;
    if (score >= threshold && (best === null || score > best.score)) {
      best = { name, score };
    }
  }
  return best ? join(dir, best.name) : null;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1).fill(0).map((_, j) => j);
  let curr = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, (prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n] ?? 0;
}

interface ReadInput {
  file_path?: unknown;
  offset?: unknown;
  limit?: unknown;
  pages?: unknown;
  allow_large?: unknown;
}

function optsIntoLargeRead(value: unknown): boolean {
  return value === true || value === "true";
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

// Logs can outlive their task's entry in the background registry.
function taskKindFromPrefix(taskId: string): BackgroundTaskKind | undefined {
  if (taskId.startsWith("b")) return "shell";
  if (taskId.startsWith("a")) return "agent";
  return undefined;
}

function readLabel(filePath: string): string {
  const taskId = taskIdFromOutputPath(filePath);
  if (taskId === null) return "Read";
  const kind = getBackgroundTask(taskId)?.kind ?? taskKindFromPrefix(taskId);
  if (kind === "shell") return "Read Bash output";
  if (kind === "agent") return "Read agent output";
  return "Read task output";
}

function readSuffix(obj: Record<string, unknown>): string {
  const offset = typeof obj.offset === "number" ? obj.offset : null;
  const limit = typeof obj.limit === "number" ? obj.limit : null;
  const pages = typeof obj.pages === "string" ? obj.pages : null;
  if (pages) return ` · pages ${pages}`;
  if (offset !== null && limit !== null)
    return ` · lines ${offset}-${offset + Math.max(0, limit - 1)}`;
  if (offset !== null) return ` · from line ${offset}`;
  if (limit !== null) return ` · lines 1-${limit}`;
  return "";
}

export const Read: ToolHandler = {
  schema: {
    name: ReadSchema.name,
    description: getReadToolDescription({ lean: true }),
    inputSchema: ReadSchema.inputSchema,
  },
  isConcurrencySafe: true,
  render: {
    userFacingLabel(input) {
      const obj = (input ?? {}) as Record<string, unknown>;
      const fp = typeof obj.file_path === "string" ? obj.file_path : "";
      return readLabel(fp);
    },
    summarizeArgSegments(input) {
      const obj = (input ?? {}) as Record<string, unknown>;
      const fp = typeof obj.file_path === "string" ? obj.file_path : "";
      if (fp.length === 0 || taskIdFromOutputPath(fp) !== null) return [];
      const segments: ToolArgSegment[] = [filePathSegment(fp)];
      const suffix = readSuffix(obj);
      if (suffix.length > 0) segments.push({ kind: "text", text: suffix });
      return segments;
    },
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as ReadInput;
    const filePath = typeof args.file_path === "string" ? args.file_path : null;
    if (!filePath) return err(call.id, "file_path is required");
    if (isNetworkSharePath(filePath)) return err(call.id, NETWORK_SHARE_PATH_ERROR);
    if (!isAbsolute(filePath)) return err(call.id, "file_path must be absolute");

    if (STDIO_DEVICE_DENYLIST.has(filePath)) {
      return err(call.id, `blocked device path: ${filePath}`);
    }
    if (isHallucinatedTaskOutputPath(filePath)) {
      return err(
        call.id,
        "do not poll subagent output — wait for the completion notification. The agent's result lands via a system notification with an <output_file> path; only read that exact path.",
      );
    }

    const ext = extname(filePath).slice(1).toLowerCase();
    if (ext) {
      if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp") {
        return readImageBranch(call, ctx, filePath);
      }
      if (ext === "pdf") {
        const pages = typeof args.pages === "string" ? args.pages : null;
        return readPdfBranch(call, ctx, filePath, pages);
      }
      if (ext === "ipynb") {
        return readNotebookBranch(
          call,
          ctx,
          filePath,
          new ReadBudget(ctx, ext, optsIntoLargeRead(args.allow_large)),
        );
      }
      if (BLOCKED_EXTENSIONS.has(ext)) {
        return err(call.id, `binary extension .${ext} cannot be read as text`);
      }
    }

    if (!existsSync(filePath)) {
      const suggestion = findSimilarFile(filePath);
      const tail = suggestion ? ` Did you mean ${suggestion}?` : "";
      return err(call.id, `File does not exist: ${filePath}.${tail}`);
    }
    const budget = new ReadBudget(ctx, ext, optsIntoLargeRead(args.allow_large));
    let oversizedBytes = 0;
    try {
      const meta = statSync(filePath);
      if (meta.isDirectory()) {
        return err(
          call.id,
          `${filePath} is a directory, not a file. Use the Bash tool (ls) to list directory contents.`,
        );
      }
      if (meta.size > budget.limits().maxSizeBytes) oversizedBytes = meta.size;
    } catch {}

    const hasExplicitRange = typeof args.offset === "number" || typeof args.limit === "number";
    if (oversizedBytes > 0 && !hasExplicitRange) {
      return err(
        call.id,
        fileTooLargeMessage(
          oversizedBytes,
          budget.limits().maxSizeBytes,
          budget.hint({ bytes: oversizedBytes }),
        ),
      );
    }

    const range = requestedReadRange(args);

    const scope = readScopeKey(ctx);
    const existing = readState(scope, filePath);
    if (
      existing &&
      existing.partialView !== true &&
      existing.notInContext !== true &&
      existing.startLine === range.startLine &&
      existing.limit === range.limit
    ) {
      try {
        const currentMtime = statSync(filePath).mtimeMs;
        if (currentMtime === existing.timestamp) {
          return { tool_use_id: call.id, content: FILE_UNCHANGED_STUB };
        }
      } catch {}
    }

    let numbered: NumberedLines;
    let stateContent: string;
    let fullText = "";
    if (oversizedBytes > 0) {
      try {
        numbered = await numberLinesFromStream(filePath, range, budget.limits().maxTokens);
      } catch (e) {
        return err(call.id, `failed to read file: ${(e as Error).message}`);
      }
      // The read-state keeps only what the model saw — never the oversized file.
      stateContent = numbered.rawContent;
    } else {
      try {
        fullText = await Bun.file(filePath).text();
      } catch {}
      numbered = formatNumberedLines(fullText, range);
      stateContent = fullText;
    }

    const tokenCount = estimateFileTokens(numbered.rawContent, ext);
    if (tokenCount > budget.limits().maxTokens) {
      if (hasExplicitRange) return tokenCapError(call.id, tokenCount, budget, numbered.emitted);
      return firstPageResult(call.id, scope, filePath, {
        fullText,
        ext,
        tokenCount,
        lines: numbered.emitted,
        budget,
      });
    }
    budget.claim(tokenCount);
    const { output, emitted, totalLines } = numbered;

    recordFileView(scope, filePath, { content: stateContent, ...range });

    const { startLine } = range;
    if (emitted === 0) {
      const warning =
        totalLines === 0
          ? "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>"
          : `<system-reminder>Warning: the file exists but is shorter than the provided offset (${startLine}). The file has ${totalLines} lines.</system-reminder>`;
      return {
        tool_use_id: call.id,
        content: warning,
        meta: { kind: "read", numLines: 0, startLine, totalLines },
      };
    }

    return {
      tool_use_id: call.id,
      content: output,
      meta: { kind: "read", numLines: emitted, startLine, totalLines },
    };
  },
};

/**
 * The lines a Read call asks for. Its offset is the line number to start from,
 * counted from 1; 0 also starts at the first line. The limit is the most to show;
 * without one the range runs to the end of the file.
 */
export function requestedReadRange(input: { offset?: unknown; limit?: unknown }): LineRange {
  const startLine =
    typeof input.offset === "number" && Number.isFinite(input.offset)
      ? Math.max(1, Math.floor(input.offset))
      : 1;
  if (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit <= 0)
    return { startLine };
  return { startLine, limit: Math.floor(input.limit) };
}

/** Opens the notice on a whole-file Read that came back as only its first page. */
export const PARTIAL_VIEW_MARKER = "[Truncated: partial view of ";
// Each retry keeps this share of the lines, until the page fits.
const PAGE_SHRINK_RATIO = 0.7;
// The first guess aims below the limit, since the token estimate is not exact.
const PAGE_FIRST_GUESS_SHARE = 0.85;

interface FirstPageInput {
  fullText: string;
  ext: string;
  tokenCount: number;
  lines: number;
  budget: ReadBudget;
}

/** About how many of the lines fit under the token limit; 0 when not even one does. */
function linesWithinTokens(lines: number, tokenCount: number, maxTokens: number): number {
  return Math.min(
    lines,
    Math.floor(((lines * maxTokens) / Math.max(1, tokenCount)) * PAGE_FIRST_GUESS_SHARE),
  );
}

interface FirstPage extends NumberedLines {
  /** Set when the first line alone is over the limit: how much of the file's text is shown. */
  shownChars?: number;
}

/** The leading lines of a file that fit the standard token limit, or the start of a longer first line. */
function firstPageWithinTokens(input: FirstPageInput): FirstPage {
  const { maxTokens } = STANDARD_READ_LIMITS;
  const fits = (page: NumberedLines): boolean =>
    estimateFileTokens(page.rawContent, input.ext) <= maxTokens;
  let lines = Math.max(1, linesWithinTokens(input.lines, input.tokenCount, maxTokens));
  let page = formatNumberedLines(input.fullText, { limit: lines });
  while (lines > 1 && !fits(page)) {
    lines = Math.max(1, Math.floor(lines * PAGE_SHRINK_RATIO));
    page = formatNumberedLines(input.fullText, { limit: lines });
  }
  if (fits(page)) return page;
  const { totalLines } = page;
  let chars = Math.floor(
    ((input.fullText.length * maxTokens) / input.tokenCount) * PAGE_FIRST_GUESS_SHARE,
  );
  let start = leadingText(input.fullText, chars);
  while (!fits(formatNumberedLines(start))) {
    chars = Math.floor(chars * PAGE_SHRINK_RATIO);
    start = leadingText(input.fullText, chars);
  }
  return { ...formatNumberedLines(start), totalLines, shownChars: start.length };
}

/** The first characters of a text, never half of a surrogate pair. */
function leadingText(text: string, chars: number): string {
  const cut = text.slice(0, chars);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * A whole-file Read over the token limit returns its first page instead of
 * failing. The page is recorded as cut short, so it does not count as having
 * read the file before an Edit or Write.
 */
function firstPageResult(
  toolUseId: string,
  scope: string,
  filePath: string,
  input: FirstPageInput,
): ToolResult {
  const page = firstPageWithinTokens(input);
  input.budget.claim(estimateFileTokens(page.rawContent, input.ext));
  recordFileView(scope, filePath, {
    content: page.rawContent,
    startLine: 1,
    limit: page.emitted,
    partialView: true,
  });
  const size = `${input.tokenCount} tokens, over the ${input.budget.limits().maxTokens}-token limit`;
  const shown =
    page.shownChars === undefined
      ? `showing lines 1-${page.emitted} of ${page.totalLines} (${size}). Read with offset=${page.emitted + 1} and limit=${page.emitted} for the next page, or search for the section you need.`
      : `showing the first ${page.shownChars} of ${input.fullText.length} characters (${size}); its lines are too long to page through. Search for the section you need.`;
  const notice = `${PARTIAL_VIEW_MARKER}${filePath}: ${shown}${input.budget.hint({ tokens: input.tokenCount })} Do not answer from this page alone if the answer may be further in the file.]`;
  return {
    tool_use_id: toolUseId,
    content: `<system-reminder>${notice}</system-reminder>\n\n${page.output}`,
    meta: { kind: "read", numLines: page.emitted, startLine: 1, totalLines: page.totalLines },
  };
}

interface NumberedLines {
  output: string;
  rawContent: string;
  emitted: number;
  totalLines: number;
}

export function formatNumberedLines(
  fullText: string,
  range: Partial<LineRange> = {},
): NumberedLines {
  const { startLine = 1, limit = Number.POSITIVE_INFINITY } = range;
  const lines = fullText.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const shown = lines.slice(startLine - 1, startLine - 1 + limit);
  return {
    output: shown.map((line, index) => `${startLine + index}\t${line}`).join("\n"),
    rawContent: shown.map((line) => `${line}\n`).join(""),
    emitted: shown.length,
    totalLines: lines.length,
  };
}

// No text this long per allowed token can fit, whatever it holds.
const MAX_CHARS_PER_TOKEN = 128;

/**
 * Numbers a range of a file too large to hold whole. Lines outside the range are
 * counted and discarded, and a selection that cannot fit the token limit ends the
 * read early, so memory stays bounded whatever the file or its lines weigh.
 */
export async function numberLinesFromStream(
  filePath: string,
  range: LineRange,
  maxTokens: number,
): Promise<NumberedLines> {
  const { startLine, limit = Number.POSITIVE_INFINITY } = range;
  const decoder = new TextDecoder();
  const numbered: string[] = [];
  let rawContent = "";
  let openLine = "";
  let hasOpenLine = false;
  let totalLines = 0;

  const isSelected = (): boolean => totalLines + 1 >= startLine && numbered.length < limit;
  const endLine = (): void => {
    if (isSelected()) {
      numbered.push(`${totalLines + 1}\t${openLine}`);
      rawContent += `${openLine}\n`;
    }
    openLine = "";
    hasOpenLine = false;
    totalLines += 1;
  };
  const consume = (text: string): void => {
    for (let from = 0; from < text.length; ) {
      const newline = text.indexOf("\n", from);
      const to = newline === -1 ? text.length : newline;
      if (isSelected()) openLine += text.slice(from, to);
      hasOpenLine = true;
      if (newline !== -1) endLine();
      from = to + 1;
    }
  };

  for await (const chunk of Bun.file(filePath).stream()) {
    consume(decoder.decode(chunk, { stream: true }));
    if (rawContent.length + openLine.length > maxTokens * MAX_CHARS_PER_TOKEN) break;
  }
  consume(decoder.decode());
  if (hasOpenLine) endLine();

  return { output: numbered.join("\n"), rawContent, emitted: numbered.length, totalLines };
}

function readNotebookBranch(
  call: ToolCall,
  ctx: RequestContext,
  filePath: string,
  budget: ReadBudget,
): ToolResult {
  const result = readNotebookBlocks(filePath);
  if (typeof result === "string") return err(call.id, result);

  const byteLength = Buffer.byteLength(result.serialized);
  if (byteLength > budget.limits().maxSizeBytes) {
    return err(
      call.id,
      `Notebook content (${byteLength} bytes) exceeds maximum allowed size (${budget.limits().maxSizeBytes} bytes). Use the Bash tool with jq to read specific portions:\n  cat "${filePath}" | jq '.cells[:20]'  # first 20 cells\n  cat "${filePath}" | jq '.cells | length'  # count cells`,
    );
  }

  const tokenCount = estimateFileTokens(result.serialized, "ipynb");
  if (tokenCount > budget.limits().maxTokens) return tokenCapError(call.id, tokenCount, budget);
  budget.claim(tokenCount);

  readSetInsert(readScopeKey(ctx), filePath, result.serialized);

  if (result.blocks.length === 0) {
    return { tool_use_id: call.id, content: "(notebook has no cells)" };
  }

  const blocks = canSendNatively(ctx.provider, ctx.model)
    ? result.blocks
    : result.blocks.filter((block) => block.type !== "image");
  return { tool_use_id: call.id, content: blocks };
}
