import { z } from "zod";
import type { ScopeEntry } from "./scope.ts";
import type { InvestigationTool } from "./types.ts";

const DEFAULT_RESULTS = 500;
const MAX_RESULTS = 2000;

const input = z.object({
  path: z
    .string()
    .min(1)
    .optional()
    .describe("Directory to list, relative to the investigated directory. Default: its root."),
  pattern: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Glob matched against paths relative to the listed directory, such as "**/*.ts" or "src/**/test*". Without it, only the directory\'s own entries are listed.',
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(MAX_RESULTS)
    .optional()
    .describe(`Most paths to return. Default ${DEFAULT_RESULTS}.`),
});

export const listFiles: InvestigationTool<z.infer<typeof input>> = {
  name: "ListFiles",
  description:
    "Lists a directory inside the investigated directory, or finds files whose paths match a glob below it. Directories end with /, links show their target and are never followed, and .git is never listed. Paths are relative to the investigated directory.",
  input,
  async run(args, { scope, signal }) {
    const directory = scope.resolveDirectory(args.path ?? ".");
    const limit = args.maxResults ?? DEFAULT_RESULTS;
    if (args.pattern === undefined) {
      const entries = scope.entries(directory);
      if (entries.length === 0) return "The directory is empty.";
      return capped(entries.map(describeEntry), limit);
    }
    const glob = new Bun.Glob(args.pattern);
    const matched: string[] = [];
    for await (const entry of scope.walk(directory, signal)) {
      if (entry.kind === "directory" || !glob.match(scope.pathBelow(directory, entry))) continue;
      matched.push(describeEntry(entry));
      if (matched.length > limit) break;
    }
    return matched.length === 0 ? "No files match." : capped(matched, limit);
  },
};

function capped(lines: string[], limit: number): string {
  if (lines.length <= limit) return lines.join("\n");
  return `${lines.slice(0, limit).join("\n")}\n(more than ${limit} results; narrow the path or pattern)`;
}

function describeEntry(entry: ScopeEntry): string {
  if (entry.kind === "directory") return `${entry.path}/`;
  if (entry.kind !== "link") return entry.path;
  return `${entry.path} -> ${entry.target ?? "(outside the investigated directory)"}`;
}
