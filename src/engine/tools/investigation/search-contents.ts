import { statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LineMatcher } from "./line-matcher.ts";
import type { InvestigationScope } from "./scope.ts";
import type { InvestigationTool } from "./types.ts";

const DEFAULT_RESULTS = 100;
const MAX_RESULTS = 1000;
const MAX_CONTEXT_LINES = 10;
const MAX_SEARCHED_FILE_BYTES = 1024 * 1024;
const MAX_SHOWN_LINE_CHARS = 500;
const MAX_OUTPUT_CHARS = 256 * 1024;

const input = z.object({
  pattern: z.string().min(1).describe("JavaScript regular expression matched against each line."),
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "File or directory to search, relative to the investigated directory. Default: all of it.",
    ),
  glob: z
    .string()
    .min(1)
    .optional()
    .describe('Only search files whose path below `path` matches this glob, such as "**/*.ts".'),
  ignoreCase: z.boolean().optional().describe("Match without regard to letter case."),
  context: z
    .number()
    .int()
    .min(0)
    .max(MAX_CONTEXT_LINES)
    .optional()
    .describe("Lines shown before and after each match. Default 0."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(MAX_RESULTS)
    .optional()
    .describe(`Most matching lines to return. Default ${DEFAULT_RESULTS}.`),
});

type SearchInput = z.infer<typeof input>;

export const searchContents: InvestigationTool<SearchInput> = {
  name: "SearchFiles",
  description:
    "Searches the contents of text files inside the investigated directory for a regular expression and returns matching lines as path:line:text, with context lines as path-line-text. Links, .git, binary files and files over 1 MB are skipped.",
  input,
  async run(args, { scope, signal }) {
    const start = scope.resolve(args.path ?? ".");
    const matcher = new LineMatcher(args.pattern, args.ignoreCase ? "i" : "", signal);
    const limit = args.maxResults ?? DEFAULT_RESULTS;
    const shown: string[] = [];
    let matches = 0;
    let chars = 0;
    try {
      for await (const file of searchedFiles(scope, start, args.glob, signal)) {
        const text = await Bun.file(join(scope.root, file)).text();
        if (text.includes("\u0000")) continue;
        const lines = text.split("\n");
        const hits = (await matcher.matchingLines(text)).slice(0, limit - matches);
        if (hits.length === 0) continue;
        matches += hits.length;
        const found = excerpt(file, lines, hits, args.context ?? 0);
        shown.push(...found);
        chars += found.reduce((total, line) => total + line.length + 1, 0);
        if (matches === limit)
          return `${shown.join("\n")}\n(stopped at ${limit} matching lines; narrow the search)`;
        if (chars > MAX_OUTPUT_CHARS)
          return `${shown.join("\n")}\n(stopped past 256 KB of results; narrow the search)`;
      }
    } finally {
      matcher.close();
    }
    return shown.length === 0 ? "No matches." : shown.join("\n");
  },
};

async function* searchedFiles(
  scope: InvestigationScope,
  start: string,
  pattern: string | undefined,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const startStat = statSync(start);
  if (startStat.isFile()) {
    if (startStat.size <= MAX_SEARCHED_FILE_BYTES) yield scope.display(start);
    return;
  }
  const glob = pattern === undefined ? null : new Bun.Glob(pattern);
  for await (const entry of scope.walk(start, signal)) {
    if (entry.kind !== "file" || (glob && !glob.match(scope.pathBelow(start, entry)))) continue;
    if (statSync(join(scope.root, entry.path)).size <= MAX_SEARCHED_FILE_BYTES) yield entry.path;
  }
}

function excerpt(file: string, lines: string[], hits: number[], context: number): string[] {
  const matched = new Set(hits);
  const shown: string[] = [];
  let printedThrough = -1;
  for (const hit of hits) {
    const from = Math.max(0, hit - context, printedThrough + 1);
    const through = Math.min(lines.length - 1, hit + context);
    if (context > 0 && printedThrough >= 0 && from > printedThrough + 1) shown.push("--");
    for (let index = from; index <= through; index++) {
      const separator = matched.has(index) ? ":" : "-";
      shown.push(`${file}${separator}${index + 1}${separator}${clip(lines[index] ?? "")}`);
    }
    printedThrough = Math.max(printedThrough, through);
  }
  return shown;
}

function clip(line: string): string {
  return line.length > MAX_SHOWN_LINE_CHARS ? `${line.slice(0, MAX_SHOWN_LINE_CHARS)} …` : line;
}
