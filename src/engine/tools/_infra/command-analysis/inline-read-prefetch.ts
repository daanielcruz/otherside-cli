import { readFile, stat } from "node:fs/promises";
import { splitCommandParts } from "@/engine/tools/_infra/command-analysis/commands.ts";
import { tokenizeSegment, unquote } from "@/engine/tools/_infra/command-analysis/shell-tokens.ts";

const HEAD_LINE_DEFAULT = 10;
const TAIL_LINE_DEFAULT = 10;
const INLINE_READ_SIZE_CEILING = 10_485_760;

const SED_PRINT_LINES_REGEX = /^(\d+)(?:,(\d+))?p$/;
const PASSIVE_SEGMENT_REGEX = /^\s*(echo|printf|true|:)\b/;
const GLOB_SYNTAX_REGEX = /[*?[{]/;
const UNSIGNED_INTEGER_REGEX = /^\d+$/;

const FILE_VIEWER_FLAGS = new Map<string, Set<string>>([
  ["cat", new Set(["-n", "--number"])],
  ["nl", new Set()],
  ["bat", new Set(["-n", "--number", "-p", "--plain"])],
  ["batcat", new Set(["-n", "--number", "-p", "--plain"])],
]);

const COMPACT_CONTEXT_FLAG_REGEX = /^-[ABC]\d+$/;
const ASSIGNED_CONTEXT_FLAG_REGEX = /^--(?:after-context|before-context|context)=\d+$/;
const GREP_INLINE_FLAGS_REGEX = /^-[niwxEFGPHh]+$/;
const GREP_LONG_FLAGS = new Set([
  "--line-number",
  "--ignore-case",
  "--word-regexp",
  "--line-regexp",
  "--extended-regexp",
  "--fixed-strings",
  "--basic-regexp",
  "--perl-regexp",
  "--with-filename",
  "--no-filename",
  "--color=never",
  "--color=auto",
]);

const RIPGREP_INLINE_FLAGS_REGEX = /^-[iSswxFnNHUP]+$/;
const RIPGREP_LONG_FLAGS = new Set([
  "--ignore-case",
  "--smart-case",
  "--case-sensitive",
  "--word-regexp",
  "--line-regexp",
  "--fixed-strings",
  "--line-number",
  "--no-line-number",
  "--with-filename",
  "--no-filename",
  "--multiline",
  "--pcre2",
]);

type InlineReadSelection =
  | { kind: "range"; firstLine: number; lastLine: number }
  | { kind: "tail"; count: number };

export interface InlineReadPlan {
  filePath: string;
  selection?: InlineReadSelection;
  onlyOnSuccess?: boolean;
  /** The command prints its lines behind line numbers. */
  numbered?: boolean;
  /** The command prints matches, not the file, so the file's text never reaches the model. */
  notInContext?: boolean;
}

/** A command's view of a file, in the Read tool's terms: from startLine (counted from 1), at most limit lines. */
export interface LoadedInlineRead {
  content: string;
  startLine?: number;
  limit?: number;
}

const WORD_START = /(^|[\s;&|(])$/;

// Where the shell starts a new command but the operator splitter does not cut:
// an unquoted newline or a lone `&`. An unquoted word opening with `#` comments
// out the rest of its line.
function shellStatements(command: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: "'" | '"' | "`" | null = null;
  let comment = false;
  for (let index = 0; index < command.length; index++) {
    const ch = command[index] ?? "";
    if (comment) {
      if (ch !== "\n") continue;
      comment = false;
    }
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && quote !== "'") current += command[++index] ?? "";
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      current += ch + (command[++index] ?? "");
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && WORD_START.test(current)) {
      comment = true;
      continue;
    }
    const loneAmpersand = ch === "&" && command[index + 1] !== "&" && command[index - 1] !== "&";
    if (ch === "\n" || loneAmpersand) {
      statements.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  statements.push(current);
  return statements;
}

export function parseEmbeddedReadCommands(command: string): InlineReadPlan[] {
  if (/[|<>]/.test(command)) return [];
  const segments = shellStatements(command).flatMap((statement) => splitCommandParts(statement));
  if (segments.length === 0) return [];
  const prefetchPlans: InlineReadPlan[] = [];
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    const readPlan =
      parseSed(tokens) ??
      parseCat(tokens) ??
      parseHead(tokens) ??
      parseTail(tokens) ??
      (segments.length === 1 ? (parseGrep(tokens) ?? parseRipgrep(tokens)) : null);
    if (readPlan) {
      prefetchPlans.push(readPlan);
    } else if (segments.length > 1 && !PASSIVE_SEGMENT_REGEX.test(segment)) {
      return [];
    }
  }
  return prefetchPlans;
}

function parseSed(tokens: string[]): InlineReadPlan | null {
  if (tokens[0] !== "sed") return null;
  let suppressDefaultOutput = false;
  let printExpression: string | null = null;
  let candidatePath: string | null = null;

  for (let index = 1; index < tokens.length; index++) {
    const argument = tokens[index] ?? "";
    if (!argument.startsWith("-")) {
      if (printExpression === null) printExpression = unquote(argument);
      else if (candidatePath === null) candidatePath = unquote(argument);
      else return null;
      continue;
    }
    if (argument.startsWith("--")) {
      if (argument === "--in-place" || argument.startsWith("--in-place=")) return null;
      if (argument === "--expression") return null;
      suppressDefaultOutput ||= argument === "--quiet" || argument === "--silent";
      continue;
    }
    if (argument.includes("i") || argument === "-e") return null;
    suppressDefaultOutput ||= argument.includes("n");
  }

  if (!suppressDefaultOutput || printExpression === null || candidatePath === null) return null;
  const printLines = SED_PRINT_LINES_REGEX.exec(printExpression);
  if (printLines === null) return null;
  const firstLine = Number(printLines[1]);
  const lastLine = Number(printLines[2] ?? printLines[1]);
  return { filePath: candidatePath, selection: { kind: "range", firstLine, lastLine } };
}

function parseCat(tokens: string[]): InlineReadPlan | null {
  const viewerFlags = FILE_VIEWER_FLAGS.get(tokens[0] ?? "");
  if (viewerFlags === undefined) return null;
  let filePath: string | null = null;
  for (let index = 1; index < tokens.length; index++) {
    const argument = tokens[index] ?? "";
    if (argument.startsWith("-")) {
      if (!viewerFlags.has(argument)) return null;
      continue;
    }
    if (filePath !== null) return null;
    filePath = unquote(argument);
  }
  if (filePath === null || filePath === "-") return null;
  const numbered = tokens[0] === "nl" || tokens.includes("-n") || tokens.includes("--number");
  return numbered ? { filePath, numbered } : { filePath };
}

function parseGrep(tokens: string[]): InlineReadPlan | null {
  if (tokens[0] !== "grep" && tokens[0] !== "egrep" && tokens[0] !== "fgrep") return null;
  let pattern: string | null = null;
  let filePath: string | null = null;
  for (let index = 1; index < tokens.length; index++) {
    const argument = tokens[index] ?? "";
    if (argument.startsWith("-") && argument !== "-") {
      if (argument === "-A" || argument === "-B" || argument === "-C") {
        const contextValue = tokens[++index];
        if (contextValue === undefined || !UNSIGNED_INTEGER_REGEX.test(contextValue)) return null;
        continue;
      }
      if (
        ASSIGNED_CONTEXT_FLAG_REGEX.test(argument) ||
        COMPACT_CONTEXT_FLAG_REGEX.test(argument) ||
        GREP_INLINE_FLAGS_REGEX.test(argument) ||
        GREP_LONG_FLAGS.has(argument)
      ) {
        continue;
      }
      return null;
    }
    if (pattern === null) pattern = unquote(argument);
    else if (filePath === null) filePath = unquote(argument);
    else return null;
  }
  if (pattern === null || filePath === null || filePath === "-") return null;
  if (GLOB_SYNTAX_REGEX.test(filePath)) return null;
  return { filePath, onlyOnSuccess: true, notInContext: true };
}

function parseRipgrep(tokens: string[]): InlineReadPlan | null {
  if (tokens[0] !== "rg") return null;
  let pattern: string | null = null;
  let filePath: string | null = null;
  for (let index = 1; index < tokens.length; index++) {
    const argument = tokens[index] ?? "";
    if (argument.startsWith("-") && argument !== "-") {
      if (argument === "-A" || argument === "-B" || argument === "-C") {
        const contextValue = tokens[++index];
        if (contextValue === undefined || !UNSIGNED_INTEGER_REGEX.test(contextValue)) return null;
        continue;
      }
      if (
        argument === "--after-context" ||
        argument === "--before-context" ||
        argument === "--context"
      ) {
        const contextValue = tokens[++index];
        if (contextValue === undefined || !UNSIGNED_INTEGER_REGEX.test(contextValue)) return null;
        continue;
      }
      if (
        ASSIGNED_CONTEXT_FLAG_REGEX.test(argument) ||
        COMPACT_CONTEXT_FLAG_REGEX.test(argument) ||
        RIPGREP_INLINE_FLAGS_REGEX.test(argument) ||
        RIPGREP_LONG_FLAGS.has(argument)
      ) {
        continue;
      }
      return null;
    }
    if (pattern === null) pattern = unquote(argument);
    else if (filePath === null) filePath = unquote(argument);
    else return null;
  }
  if (pattern === null || filePath === null || filePath === "-") return null;
  if (GLOB_SYNTAX_REGEX.test(filePath)) return null;
  return { filePath, onlyOnSuccess: true, notInContext: true };
}

function parseLineLimitFlag(
  tokens: string[],
  defaultCount: number,
): readonly [number, string] | null {
  let requestedLines = defaultCount;
  let candidatePath: string | null = null;

  for (let index = 1; index < tokens.length; index++) {
    const argument = tokens[index] ?? "";
    if (argument === "-n" || argument === "--lines") {
      const countArgument = tokens[++index];
      if (countArgument === undefined || !UNSIGNED_INTEGER_REGEX.test(countArgument)) return null;
      requestedLines = Number(countArgument);
      continue;
    }
    const attachedCount = attachedLineCount(argument);
    if (attachedCount !== null) {
      if (!UNSIGNED_INTEGER_REGEX.test(attachedCount)) return null;
      requestedLines = Number(attachedCount);
      continue;
    }
    if (argument.startsWith("-")) return null;
    if (candidatePath !== null) return null;
    candidatePath = unquote(argument);
  }

  if (candidatePath === null || candidatePath === "-" || requestedLines === 0) return null;
  return [requestedLines, candidatePath];
}

function attachedLineCount(argument: string): string | null {
  if (argument.startsWith("--lines=")) return argument.slice("--lines=".length);
  const compactValue = /^-n?(\d+)$/.exec(argument);
  return compactValue?.[1] ?? null;
}

function parseHead(tokens: string[]): InlineReadPlan | null {
  if (tokens[0] !== "head") return null;
  const lineLimit = parseLineLimitFlag(tokens, HEAD_LINE_DEFAULT);
  if (lineLimit === null) return null;
  const [requestedLines, filePath] = lineLimit;
  return {
    filePath,
    selection: { kind: "range", firstLine: 1, lastLine: requestedLines },
  };
}

function parseTail(tokens: string[]): InlineReadPlan | null {
  if (tokens[0] !== "tail") return null;
  const lineLimit = parseLineLimitFlag(tokens, TAIL_LINE_DEFAULT);
  if (lineLimit === null) return null;
  const [requestedLines, filePath] = lineLimit;
  return { filePath, selection: { kind: "tail", count: requestedLines } };
}

export async function loadInlineRead(
  path: string,
  plan: InlineReadPlan,
  signal: AbortSignal | undefined,
): Promise<LoadedInlineRead | null> {
  try {
    const fileInfo = await stat(path);
    if (!fileInfo.isFile() || fileInfo.size > INLINE_READ_SIZE_CEILING) return null;
    if (signal?.aborted === true) return null;
    const content = await readFile(path, { encoding: "utf8" });
    const loaded = selectView(content, plan.selection);
    // A blank stretch of a file with text in it shows nothing worth counting as read.
    if (loaded === null || (loaded.content.trim() === "" && content.trim() !== "")) return null;
    return loaded;
  } catch {
    return null;
  }
}

function selectView(
  content: string,
  selection: InlineReadSelection | undefined,
): LoadedInlineRead | null {
  if (selection?.kind === "tail") return selectTrailingLines(content, selection.count);
  if (selection?.kind === "range") {
    return selectLineRange(content, selection.firstLine, selection.lastLine);
  }
  return { content };
}

function selectTrailingLines(content: string, requestedLines: number): LoadedInlineRead | null {
  const rows = content.split("\n");
  if (rows.at(-1) === "") rows.pop();
  if (rows.length === 0) return null;
  const limit = Math.min(requestedLines, rows.length);
  const startLine = rows.length - limit + 1;
  return { content: rows.slice(startLine - 1).join("\n"), startLine, limit };
}

function selectLineRange(
  content: string,
  requestedStart: number,
  requestedEnd: number | undefined,
): LoadedInlineRead | null {
  const rows = content.split("\n");
  const firstLine = Math.max(1, requestedStart);
  if (firstLine > rows.length) return null;
  const lastLine = Math.max(firstLine, requestedEnd ?? firstLine);
  return {
    content: rows.slice(firstLine - 1, lastLine).join("\n"),
    startLine: firstLine,
    limit: lastLine - firstLine + 1,
  };
}

const LEADING_BLANK_LINES = /^(\s*\n)+/;
const LINE_NUMBER_PREFIX = /^[ \t]*\d+[ \t]/;
const BLANK_LINE = /^[ \t]*$/;

function withoutLineNumber(line: string): string {
  const prefix = LINE_NUMBER_PREFIX.exec(line);
  if (prefix !== null) return line.slice(prefix[0].length);
  return BLANK_LINE.test(line) ? "" : line;
}

/** Whether the command's printed output carries the text of the view it is credited with. */
export function outputShowsRead(output: string, viewContent: string, numbered: boolean): boolean {
  const expected = viewContent.replaceAll("\r\n", "\n").replace(LEADING_BLANK_LINES, "").trimEnd();
  const printed = output.replaceAll("\r\n", "\n");
  if (printed.includes(expected)) return true;
  return numbered && printed.split("\n").map(withoutLineNumber).join("\n").includes(expected);
}
