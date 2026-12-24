import { z } from "zod";
import { formatNumberedLines } from "@/engine/tools/builtins/read/read.ts";
import {
  COMMIT_VIEW_PLAIN,
  DIFF_DRIVERS_OFF,
  GitCommandFailure,
  type GitOutput,
  type GitRepository,
} from "./git.ts";
import { investigatedRange, lineRange, numberedText } from "./numbered-text.ts";
import { ToolRefusal } from "./scope.ts";
import type { InvestigationTool } from "./types.ts";

const HISTORY_OPERATIONS = ["diff", "changed_files", "log", "commit", "file"] as const;
type HistoryOperation = (typeof HISTORY_OPERATIONS)[number];

const DEFAULT_LOG_COMMITS = 100;
const MAX_LOG_COMMITS = 1000;
const MAX_PATHS = 100;
const STAT_WIDTH = "--stat=160";
const REVISION = /^[A-Za-z0-9_@][A-Za-z0-9_@./{}~^+-]{0,254}$/;

const input = z.object({
  operation: z.enum(HISTORY_OPERATIONS).describe("What to inspect."),
  range: z
    .string()
    .min(1)
    .optional()
    .describe(
      'diff, changed_files and log: "BASE...HEAD" compares HEAD with the point where it left BASE; "BASE..HEAD" compares BASE with HEAD directly, and for log lists the commits on HEAD that BASE lacks. log also takes one revision and defaults to HEAD.',
    ),
  revision: z
    .string()
    .min(1)
    .optional()
    .describe("commit and file: the commit, such as HEAD or a hash."),
  path: z
    .string()
    .min(1)
    .optional()
    .describe("file: the file's path at that commit, relative to the repository root."),
  paths: z
    .array(z.string().min(1))
    .max(MAX_PATHS)
    .optional()
    .describe(
      "diff, changed_files, log and commit: only these files or directories, relative to the repository root.",
    ),
  stat: z
    .boolean()
    .optional()
    .describe("diff and commit: a per-file summary of changed lines instead of the patch."),
  maxCount: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOG_COMMITS)
    .optional()
    .describe(`log: most commits to list. Default ${DEFAULT_LOG_COMMITS}.`),
  ...lineRange,
});

type HistoryInput = z.infer<typeof input>;

export const history: InvestigationTool<HistoryInput> = {
  name: "GitHistory",
  description: [
    "Inspects the Git history of the investigated checkout through fixed operations; it runs no command you write and changes nothing.",
    "Each git command you may know maps to one call:",
    '- git diff --stat BASE...HEAD -> {"operation":"diff","range":"BASE...HEAD","stat":true}',
    '- git log --oneline BASE..HEAD -> {"operation":"log","range":"BASE..HEAD"}',
    '- git diff BASE...HEAD -- PATH -> {"operation":"diff","range":"BASE...HEAD","paths":["PATH"]}',
    '- git diff --name-status BASE...HEAD -> {"operation":"changed_files","range":"BASE...HEAD"}',
    '- git show COMMIT -> {"operation":"commit","revision":"COMMIT"} (add "stat":true for git show --stat)',
    '- git show COMMIT:PATH -> {"operation":"file","revision":"COMMIT","path":"PATH"}',
    "Revisions are branch or tag names, commit hashes, HEAD, and forms such as main~2 or HEAD^. Output past 256 KB is cut; narrow it with paths.",
  ].join("\n"),
  input,
  run(args, { git, signal }) {
    return HISTORY_VIEWS[args.operation](args, new HistoryQuery(git, signal));
  },
};

const HISTORY_VIEWS: Record<
  HistoryOperation,
  (args: HistoryInput, query: HistoryQuery) => Promise<string>
> = {
  async diff(args, query) {
    const [base, head] = await query.comparedCommits(required(args.range, "range", "diff"));
    const output = await query.git([
      "diff",
      ...DIFF_DRIVERS_OFF,
      "--no-color",
      "--no-relative",
      ...(args.stat ? [STAT_WIDTH] : []),
      "--end-of-options",
      base,
      head,
      ...pathspec(args.paths),
    ]);
    return shown(output, "No changes.");
  },
  async changed_files(args, query) {
    const [base, head] = await query.comparedCommits(
      required(args.range, "range", "changed_files"),
    );
    const output = await query.git([
      "diff",
      ...DIFF_DRIVERS_OFF,
      "--no-color",
      "--no-relative",
      "--name-status",
      "--end-of-options",
      base,
      head,
      ...pathspec(args.paths),
    ]);
    return shown(output, "No changes.");
  },
  async log(args, query) {
    const output = await query.git([
      "log",
      ...COMMIT_VIEW_PLAIN,
      "--no-color",
      "--no-decorate",
      "--date=short",
      "--format=%h %ad %an%x09%s",
      `--max-count=${args.maxCount ?? DEFAULT_LOG_COMMITS}`,
      "--end-of-options",
      ...(await query.loggedCommits(args.range ?? "HEAD")),
      ...pathspec(args.paths),
    ]);
    return shown(output, "No commits.");
  },
  async commit(args, query) {
    const commit = await query.commit(required(args.revision, "revision", "commit"));
    const output = await query.git([
      "show",
      ...DIFF_DRIVERS_OFF,
      ...COMMIT_VIEW_PLAIN,
      "--no-color",
      "--no-relative",
      "--format=fuller",
      ...(args.stat ? [STAT_WIDTH] : []),
      "--end-of-options",
      commit,
      ...pathspec(args.paths),
    ]);
    return shown(output, "Nothing to show.");
  },
  async file(args, query) {
    const commit = await query.commit(required(args.revision, "revision", "file"));
    const path = repositoryPath(required(args.path, "path", "file"));
    const output = await query.git(["cat-file", "--end-of-options", "blob", `${commit}:${path}`]);
    if (output.truncated)
      throw new ToolRefusal(`${path} is over 256 KB at that commit; search or diff it instead.`);
    const range = investigatedRange(args);
    return numberedText(path, range, formatNumberedLines(output.text, range));
  },
};

// Revisions become commit ids before any other command sees them.
class HistoryQuery {
  constructor(
    private readonly repository: GitRepository,
    private readonly signal: AbortSignal,
  ) {}

  git(args: string[]): Promise<GitOutput> {
    return this.repository.run(args, this.signal);
  }

  async commit(revision: string): Promise<string> {
    if (!REVISION.test(revision) || revision.includes(".."))
      throw new ToolRefusal(`${JSON.stringify(revision)} is not a revision.`);
    const output = await this.git([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${revision}^{commit}`,
    ]).catch(unlessGitFailed);
    const commit = output?.text.trim() ?? "";
    if (!/^[0-9a-f]{40,64}$/.test(commit))
      throw new ToolRefusal(`${revision} does not name a commit in this repository.`);
    return commit;
  }

  async comparedCommits(range: string): Promise<[string, string]> {
    const { from, to, fromForkPoint } = parsedRange(range);
    if (from === undefined)
      throw new ToolRefusal(`A diff needs two revisions, such as "${range}...HEAD".`);
    const [base, head] = await Promise.all([this.commit(from), this.commit(to)]);
    if (!fromForkPoint) return [base, head];
    const [forkPoint] = await this.forkPoints(base, head);
    if (forkPoint === undefined) throw new ToolRefusal(`${from} and ${to} share no history.`);
    return [forkPoint, head];
  }

  async loggedCommits(range: string): Promise<string[]> {
    const { from, to, fromForkPoint } = parsedRange(range);
    const head = await this.commit(to);
    if (from === undefined) return [head];
    const base = await this.commit(from);
    if (!fromForkPoint) return [head, `^${base}`];
    const forkPoints = await this.forkPoints(base, head);
    return [base, head, ...forkPoints.map((commit) => `^${commit}`)];
  }

  private async forkPoints(base: string, head: string): Promise<string[]> {
    const output = await this.git(["merge-base", "--all", "--end-of-options", base, head]).catch(
      unlessGitFailed,
    );
    return (output?.text ?? "").split("\n").filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  }
}

function unlessGitFailed(error: unknown): null {
  if (error instanceof GitCommandFailure) return null;
  throw error;
}

function parsedRange(range: string): { from?: string; to: string; fromForkPoint: boolean } {
  const at = range.indexOf("..");
  if (at < 0) return { to: range, fromForkPoint: false };
  const fromForkPoint = range.startsWith("...", at);
  return {
    from: range.slice(0, at) || "HEAD",
    to: range.slice(at + (fromForkPoint ? 3 : 2)) || "HEAD",
    fromForkPoint,
  };
}

function pathspec(paths: readonly string[] | undefined): string[] {
  return ["--", ...(paths ?? []).map(repositoryPath)];
}

function repositoryPath(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/");
  const inner = parts.filter((part, index) => part !== "." && (part !== "" || index === 0));
  if (
    path.includes("\u0000") ||
    inner[0] === "" ||
    inner.length === 0 ||
    inner.includes("..") ||
    /^[A-Za-z]:/.test(inner[0] ?? "")
  )
    throw new ToolRefusal(`${JSON.stringify(path)} is not a path relative to the repository root.`);
  return inner.join("/");
}

function required<T>(value: T | undefined, field: string, operation: HistoryOperation): T {
  if (value === undefined) throw new ToolRefusal(`The ${operation} operation needs ${field}.`);
  return value;
}

function shown(output: GitOutput, empty: string): string {
  const text = output.text.trimEnd();
  if (output.truncated) return `${text}\n(output cut at 256 KB; narrow it with paths)`;
  return text.length > 0 ? text : empty;
}
