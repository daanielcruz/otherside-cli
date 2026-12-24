import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, posix, resolve } from "node:path";
import { isReadOnlyBashCommand } from "@/engine/tools/_infra/command-analysis/read-only.ts";
import {
  containsUnsafeRedirect,
  stripLeadingSafeEnvVars,
  stripSafeWrappers,
  tokenizeRespectingQuotes,
} from "@/kernel/permissions/bash-matcher.ts";
import { isSensitiveFilePath, splitBashSubcommands } from "@/kernel/permissions/sensitive-paths.ts";
import { directoryForPath, startsWithDir } from "@/kernel/std/fs/paths.ts";
import { pathFromShell } from "@/kernel/std/fs/shell-path.ts";
import {
  absoluteFilePath,
  expandHome,
  filePathRepresentations,
  pathWithinWorkspace,
} from "./permission-workspace.ts";

type BashWriteCommand = "mkdir" | "touch" | "rm" | "rmdir" | "mv" | "cp" | "sed";

type BashReadCommand =
  | "base64"
  | "cat"
  | "column"
  | "comm"
  | "cmp"
  | "cut"
  | "diff"
  | "expand"
  | "file"
  | "find"
  | "fmt"
  | "fold"
  | "grep"
  | "egrep"
  | "fgrep"
  | "git"
  | "head"
  | "hexdump"
  | "jq"
  | "ls"
  | "md5sum"
  | "nl"
  | "od"
  | "paste"
  | "pr"
  | "rg"
  | "rev"
  | "sed"
  | "sha1sum"
  | "sha256sum"
  | "sort"
  | "stat"
  | "strings"
  | "tac"
  | "tail"
  | "tr"
  | "tsort"
  | "unexpand"
  | "uniq"
  | "wc";

const BASH_WRITE_COMMANDS = new Set<BashWriteCommand>([
  "mkdir",
  "touch",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "sed",
]);

const BASH_READ_COMMANDS = new Set<BashReadCommand>([
  "base64",
  "cat",
  "column",
  "comm",
  "cmp",
  "cut",
  "diff",
  "expand",
  "file",
  "find",
  "fmt",
  "fold",
  "grep",
  "egrep",
  "fgrep",
  "git",
  "head",
  "hexdump",
  "jq",
  "ls",
  "md5sum",
  "nl",
  "od",
  "paste",
  "pr",
  "rg",
  "rev",
  "sed",
  "sha1sum",
  "sha256sum",
  "sort",
  "stat",
  "strings",
  "tac",
  "tail",
  "tr",
  "tsort",
  "unexpand",
  "uniq",
  "wc",
]);

function positionalArgs(args: string[]): string[] {
  const paths: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (afterDoubleDash) paths.push(arg);
    else if (arg === "--") afterDoubleDash = true;
    else if (!arg.startsWith("-")) paths.push(arg);
  }
  return paths;
}

function sedWritePaths(args: string[]): string[] {
  const paths: string[] = [];
  let scriptFound = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (arg === "-f" || arg === "--file") {
        const scriptFile = args[i + 1];
        if (scriptFile) {
          paths.push(scriptFile);
          i++;
        }
        scriptFound = true;
      } else if (arg === "-e" || arg === "--expression") {
        i++;
        scriptFound = true;
      } else if (arg.includes("e") || arg.includes("f")) {
        scriptFound = true;
      }
      continue;
    }
    if (!scriptFound) scriptFound = true;
    else paths.push(arg);
  }
  return paths;
}

/**
 * The operands a reader receives: every word from its first one that is no
 * option on, and everything after `--`.
 */
function pathOperands(args: readonly string[]): string[] {
  const operands: string[] = [];
  let seenOperand = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (seenOperand) operands.push(arg);
    else if (arg === "--") return [...operands, ...args.slice(at + 1)];
    else if (arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      seenOperand = true;
    }
  }
  return operands;
}

/** The value glued to a short flag (`-fFILE`) or given as `--flag=VALUE`. */
function attachedFlagValue(arg: string, flags: readonly string[]): string | undefined {
  if (!arg.startsWith("-")) return undefined;
  const equals = arg.indexOf("=");
  if (equals >= 0) return flags.includes(arg.slice(0, equals)) ? arg.slice(equals + 1) : undefined;
  const short = flags.find((flag) => flag.length === 2 && arg.startsWith(flag) && arg !== flag);
  return short === undefined ? undefined : arg.slice(2);
}

const PATTERN_FLAGS = ["-e", "--regexp", "-f", "--file"];
const FILE_FLAGS = ["-f", "--file"];
const LIST_FILE_FLAGS = ["--exclude-from", "--include-from", "--ignore-file"];

/**
 * What a search reads: the operands after its pattern (none is the pattern when
 * -e or -f gives it), the pattern and ignore-list files its options name, or
 * `defaults` when that is nothing.
 */
function searchReadPaths(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  defaults: string[] = [],
): string[] {
  const paths: string[] = [];
  let patternFound = false;
  let afterDoubleDash = false;
  let seenOperand = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (!afterDoubleDash && !seenOperand && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !seenOperand && arg !== "-" && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      if (PATTERN_FLAGS.includes(flag)) {
        patternFound = true;
        if (FILE_FLAGS.includes(flag)) {
          const file = equals >= 0 ? arg.slice(equals + 1) : args[at + 1];
          if (file) paths.push(file);
        }
      }
      if (/^-[a-zA-Z]*f$/.test(flag) && flag !== "-f" && equals < 0 && args[at + 1] !== undefined) {
        patternFound = true;
        paths.push(args[at + 1] ?? "");
        at++;
        continue;
      }
      if (LIST_FILE_FLAGS.includes(flag)) {
        const file = equals >= 0 ? arg.slice(equals + 1) : args[at + 1];
        if (file) paths.push(file);
        if (equals < 0) at++;
        continue;
      }
      if (equals < 0) {
        const file = attachedFlagValue(arg, FILE_FLAGS);
        if (file !== undefined) {
          patternFound = true;
          paths.push(file);
          continue;
        }
        if (arg.length > 2 && arg.startsWith("-e")) {
          patternFound = true;
          continue;
        }
      }
      if (valueFlags.has(flag) && equals < 0) at++;
      continue;
    }
    if (seenOperand && !afterDoubleDash) {
      const file = attachedFlagValue(arg, FILE_FLAGS);
      if (file !== undefined) paths.push(file);
    }
    seenOperand = true;
    if (!patternFound) {
      patternFound = true;
      continue;
    }
    paths.push(arg);
  }
  return paths.length > 0 ? paths : defaults;
}

const GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "--exclude",
  "--include",
  "--exclude-dir",
  "--include-dir",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
]);

const RG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-g",
  "--glob",
  "-m",
  "--max-count",
  "--max-depth",
  "-r",
  "--replace",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
]);

// A recursive grep with no operand searches here.
function grepReadPaths(args: readonly string[]): string[] {
  const paths = searchReadPaths(args, GREP_VALUE_FLAGS);
  const recursive = args.some((arg) => arg === "-r" || arg === "-R" || arg === "--recursive");
  return paths.length === 0 && recursive ? ["."] : paths;
}

const FIND_PATH_TESTS: ReadonlySet<string> = new Set([
  "-newer",
  "-anewer",
  "-cnewer",
  "-mnewer",
  "-samefile",
  "-path",
  "-wholename",
  "-ilname",
  "-lname",
  "-ipath",
  "-iwholename",
]);

// Starting points come before the first option other than -H, -L and -P.
function findReadPaths(args: readonly string[]): string[] {
  const paths: string[] = [];
  let foundNonGlobalFlag = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (arg === "--") {
      paths.push(...args.slice(at + 1));
      break;
    }
    if (arg.startsWith("-")) {
      if (arg === "-H" || arg === "-L" || arg === "-P") continue;
      foundNonGlobalFlag = true;
      const path = args[at + 1];
      if ((FIND_PATH_TESTS.has(arg) || /^-newer[acmBt][acmtB]$/.test(arg)) && path) {
        paths.push(path);
        at++;
      }
      continue;
    }
    if (!foundNonGlobalFlag) paths.push(arg);
  }
  return paths.length > 0 ? paths : ["."];
}

const GIT_GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-m",
  "--max-count",
  "--max-depth",
  "--threads",
]);

// What git grep searches, here by default, and what git diff compares: every
// word after the subcommand that is no option.
function gitReadPaths(args: readonly string[]): string[] {
  const [subcommand, ...rest] = args;
  if (subcommand === "grep") return searchReadPaths(rest, GIT_GREP_VALUE_FLAGS, ["."]);
  if (subcommand !== "diff") return [];
  const end = rest.indexOf("--");
  return rest.filter((arg, at) => (end >= 0 && at > end) || arg === "-" || !arg.startsWith("-"));
}

function trReadPaths(args: string[]): string[] {
  const hasDelete = args.some(
    (arg) => arg === "-d" || arg === "--delete" || (arg.startsWith("-") && arg.includes("d")),
  );
  return pathOperands(args).slice(hasDelete ? 1 : 2);
}

const JQ_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--expression",
  "--arg",
  "--argjson",
  "--args",
  "--jsonargs",
  "-L",
  "--library-path",
  "--indent",
  "--tab",
]);

// jq's first operand is the filter; files come after it, or are named by -f,
// --slurpfile and --rawfile.
function jqReadPaths(args: readonly string[]): string[] {
  const paths: string[] = [];
  let filterFound = false;
  let afterDoubleDash = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      if (flag === "-e" || flag === "--expression") filterFound = true;
      if (flag === "-f" || flag === "--from-file") {
        filterFound = true;
        const file = equals >= 0 ? arg.slice(equals + 1) : args[++at];
        if (file !== undefined) paths.push(file);
        continue;
      }
      if (flag === "--slurpfile" || flag === "--rawfile") {
        const file = args[at + 2];
        if (file !== undefined) paths.push(file);
        at += 2;
        continue;
      }
      if (JQ_VALUE_FLAGS.has(flag) && equals < 0) at++;
      continue;
    }
    if (!filterFound) {
      filterFound = true;
      continue;
    }
    paths.push(arg);
  }
  return paths;
}

function bashReadPaths(segment: string): string[] | null {
  const tokens = unwrapBashPathWrappers(tokenizeRespectingQuotes(segment.trim()));
  if (tokens === null) return [];
  const command = tokens[0];
  if (!command || !BASH_READ_COMMANDS.has(command as BashReadCommand)) return null;
  const args = tokens.slice(1);
  switch (command) {
    case "find":
      return findReadPaths(args);
    case "grep":
    case "egrep":
    case "fgrep":
      return grepReadPaths(args);
    case "rg":
      return searchReadPaths(args, RG_VALUE_FLAGS, ["."]);
    case "sed":
      return sedWritePaths(args);
    case "git":
      return gitReadPaths(args);
    case "tr":
      return trReadPaths(args);
    case "jq":
      return jqReadPaths(args);
    case "ls": {
      const operands = pathOperands(args);
      return operands.length > 0 ? operands : ["."];
    }
    default:
      return pathOperands(args);
  }
}

export interface BashWritePaths {
  paths: string[];
  hasUnsupportedFlags: boolean;
}

// `env` executes the command after its own assignments and options. Only peel
// the forms that leave argv intact; `-S` splits argv while `-C`/`-P` change
// resolution, so those (and unknown or incomplete options) must prompt.
function unwrapEnvForBashPathValidation(tokens: string[]): string[] | null {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) return null;
    if (token.includes("=") && !token.startsWith("-")) index++;
    else if (token === "-i" || token === "-0" || token === "-v") index++;
    else if (token === "-u" && tokens[index + 1]) index += 2;
    else if (token.startsWith("-")) return null;
    else break;
  }
  return index < tokens.length ? tokens.slice(index) : null;
}

function unwrapBashPathWrappers(tokens: string[]): string[] | null {
  let unwrapped = stripSafeWrappers(stripLeadingSafeEnvVars(tokens));
  while (unwrapped[0] === "env") {
    const next = unwrapEnvForBashPathValidation(unwrapped);
    if (next === null) return null;
    unwrapped = stripSafeWrappers(next);
  }
  return unwrapped;
}

export function bashWritePaths(segment: string): BashWritePaths | null {
  const tokens = unwrapBashPathWrappers(tokenizeRespectingQuotes(segment.trim()));
  // An unparseable env wrapper can change the effective argv or path lookup.
  // Treat it as a write candidate so saved allow rules cannot bypass a prompt.
  if (tokens === null) return { paths: [], hasUnsupportedFlags: true };
  const command = tokens[0];
  if (!command || !BASH_WRITE_COMMANDS.has(command as BashWriteCommand)) return null;
  const args = tokens.slice(1);
  if (command === "sed" && isReadOnlyBashCommand(segment)) return null;
  return {
    paths: command === "sed" ? sedWritePaths(args) : positionalArgs(args),
    hasUnsupportedFlags:
      (command === "cp" || command === "mv") && args.some((arg) => arg.startsWith("-")),
  };
}

const CREATING_WRITE_COMMANDS: ReadonlySet<string> = new Set(["mkdir", "touch", "cp", "mv"]);
const GIT_OWN_PATH = /^(?:head\/?|(?:objects|refs|hooks)(?:\/.*)?)$/;
const REDIRECT_TARGET = /(?:&>>?|\d*>>?\|?)\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g;

// Folded the way a case-insensitive file system matches names.
function isGitOwnPath(path: string): boolean {
  const folded = posix
    .normalize(path.replace(/\/+/g, "/"))
    .replace(/^\.?\//, "")
    .toLowerCase()
    .replace(/\u0131/g, "i")
    .replace(/\u017f/g, "s");
  return GIT_OWN_PATH.test(folded);
}

function isCurrentOrParentDirectory(path: string): boolean {
  return path === "" || path === "." || path === "./" || /^(?:\.\.\/)*\.\.\/?$/.test(path);
}

function leafName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? "";
}

// `cp`/`mv` write their destination, and into `.` or a parent each source
// under its own name; an option may name the destination elsewhere.
function createdGitOwnPath(segment: string): boolean {
  const command = unwrapBashPathWrappers(tokenizeRespectingQuotes(segment.trim()))?.[0] ?? "";
  if (!CREATING_WRITE_COMMANDS.has(command)) return false;
  const written = bashWritePaths(segment);
  const paths = written?.paths ?? [];
  if (command !== "cp" && command !== "mv") return paths.some(isGitOwnPath);
  if (written?.hasUnsupportedFlags) {
    return paths.some((path) => isGitOwnPath(path) || isGitOwnPath(leafName(path)));
  }
  const destination = paths.at(-1);
  if (destination === undefined) return false;
  if (isGitOwnPath(destination)) return true;
  if (!isCurrentOrParentDirectory(destination)) return false;
  return paths.slice(0, -1).some((path) => isGitOwnPath(leafName(path)));
}

/**
 * Whether `command` creates HEAD, objects, refs or hooks where it runs: files
 * that make the directory a repository for a Git command after them.
 */
export function writesGitOwnFiles(command: string): boolean {
  if (commandSegments(command).some(createdGitOwnPath)) return true;
  return [...command.matchAll(REDIRECT_TARGET)].some((match) =>
    isGitOwnPath((match[1] ?? "").replace(/^(["'])(.*)\1$/, "$2")),
  );
}

/** A segment whose command is `cd`. */
export function isDirectoryChange(segment: string): boolean {
  return /^cd(?:\s|$)/.test(segment.trim());
}

// Shell/runtime expansions and write globs cannot be resolved before the command
// runs, so they must never be authorized by a saved Bash rule or directory grant.
function isUnresolvableWritePath(filePath: string): boolean {
  return (
    filePath.includes("$") ||
    filePath.includes("%") ||
    filePath.startsWith("=") ||
    (filePath.startsWith("~") && filePath !== "~" && !filePath.startsWith("~/")) ||
    /[*?[\]{}]/.test(filePath)
  );
}

export function bashWritePathDecision(
  command: string,
  cwd: string,
  additionalWorkingDirectories: Iterable<string>,
): "ask" | null {
  const segments = commandSegments(command);
  const compoundHasCd = segments.length > 1 && segments.some(isDirectoryChange);
  for (const segment of segments) {
    const write = bashWritePaths(segment);
    if (!write) continue;
    // Fail closed on cp/mv flags: --target-directory and
    // similar options can carry a destination outside the positional argv.
    if (write.hasUnsupportedFlags || compoundHasCd) return "ask";
    for (const written of write.paths) {
      if (isUnresolvableWritePath(written)) return "ask";
      const filePath = pathFromShell(written);
      // Check every symlink-chain / best-effort resolved representation, not
      // just the lexical operand — a link into a sensitive directory (e.g.
      // `alias -> .git`) must still trigger a prompt for `touch alias/config`.
      if (
        filePathRepresentations(filePath, cwd, true).some((path) => isSensitiveFilePath(path, cwd))
      )
        return "ask";
      if (!pathWithinWorkspace(filePath, cwd, realpathSync, additionalWorkingDirectories))
        return "ask";
    }
  }
  return null;
}

// Root-var expansion pattern: an `rm`/
// `rmdir` target that is a bare $VAR or ${VAR} expansion directly followed by
// `/` and a glob, another expansion, another slash, or the end of the
// argument expands to the filesystem root (or a top-level directory) when the
// variable is unset or empty at runtime — e.g. `rm -rf $UNSET/*` becomes
// `rm -rf /*`. Quotes around the expansion (`"$UNSET"/`) are already stripped
// by tokenizeRespectingQuotes before this runs, so this regex doesn't need to
// match quote characters itself.
const DANGEROUS_RM_ROOT_VAR_RE =
  /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)\/(?:[*$/]|$)/;

// This one pattern stays bypass-immune even while a Bash call is
// otherwise auto-allowed by an allow rule or by yolo/accept-edits mode
// (the "Dangerous rm operation"/"Dangerous rmdir operation" ask is
// re-returned even when bypass is set). So — unlike the rest of
// bashWritePathDecision, whose "ask" is gated by `mode !== "yolo"` below —
// this check must be OR'd into `mustAsk` unconditionally.
export function bashDangerousRmRootVarDecision(command: string): "ask" | null {
  for (const rawSegment of splitBashSubcommands(command)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    const tokens = unwrapBashPathWrappers(tokenizeRespectingQuotes(segment));
    if (tokens === null) continue;
    const name = tokens[0];
    if (name !== "rm" && name !== "rmdir") continue;
    for (const arg of positionalArgs(tokens.slice(1))) {
      if (DANGEROUS_RM_ROOT_VAR_RE.test(arg)) return "ask";
    }
  }
  return null;
}

// Dangerous-removal / working-path check: a
// path that IS the filesystem root, the user's home directory, or a direct
// child of root (e.g. `/usr`, `/etc`) is a catastrophic rm/rmdir target on
// its own; a path that is a tracked working directory (session cwd or an
// additionalWorkingDirectory) — or an ancestor of one, since removing the
// ancestor removes the working directory with it — is equally catastrophic.
// This intentionally compares the plain (lexical) resolved path rather than a
// symlink-realpath'd one: a plain path-segment check, and
// avoiding a real filesystem quirk (e.g. macOS resolving `/etc` to
// `/private/etc`) silently moving a genuine direct-child-of-root target out
// from under the "direct child of root" shape.
function isCriticalSystemDirectory(absolutePath: string, homeDir: string): boolean {
  const parent = dirname(absolutePath);
  if (parent === absolutePath) return true; // filesystem root itself
  if (dirname(parent) === parent) return true; // direct child of root
  return absolutePath === homeDir;
}

// The dangerous-removal check runs ahead of any allow rule and stays
// bypass-immune even while yolo is set — the "Dangerous rm/rmdir operation"
// ask reason is re-returned by the narrow dangerous-rm exception regardless
// of bypass state.
// Like bashDangerousRmRootVarDecision above (a distinct, narrower
// pattern for unresolved `$VAR/` expansions), this must be OR'd into
// `mustAsk` unconditionally, never gated by `mode !== "yolo"`.
export function bashDangerousRmCriticalPathDecision(
  command: string,
  cwd: string,
  additionalWorkingDirectories: Iterable<string>,
): "ask" | null {
  const homeDir = resolve(homedir());
  const workingDirectories = [cwd, ...additionalWorkingDirectories].map((directory) =>
    resolve(directory),
  );
  for (const rawSegment of splitBashSubcommands(command)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    const tokens = unwrapBashPathWrappers(tokenizeRespectingQuotes(segment));
    if (tokens === null) continue;
    const name = tokens[0];
    if (name !== "rm" && name !== "rmdir") continue;
    for (const arg of positionalArgs(tokens.slice(1))) {
      // An unresolved shell expansion or glob cannot be safely resolved here
      // without risking a false match on the literal text; those forms are
      // covered separately by bashDangerousRmRootVarDecision (root-shaped
      // `$VAR/` expansions) and, for any resulting non-workspace target, by
      // bashWritePathDecision's mode-gated ask.
      if (arg.includes("$") || arg.includes("%") || /[*?[\]{}]/.test(arg)) continue;
      // On Windows the shell's `/` is Git's own folder, yet `/`, `/usr` and `/c` are as
      // catastrophic there as they read, so the path counts both as written and as opened.
      for (const target of new Set([arg, pathFromShell(arg)])) {
        const absoluteTarget = absoluteFilePath(target, cwd);
        if (isCriticalSystemDirectory(absoluteTarget, homeDir)) return "ask";
        if (workingDirectories.some((directory) => startsWithDir(directory, absoluteTarget)))
          return "ask";
      }
    }
  }
  return null;
}

/**
 * Whether a command does nothing but file writes a grant already covers: every
 * segment writes through a file command, and every operand names a path known before
 * the command runs that `covered` accepts. The file rules hold for Bash as they do for
 * the Edit tools, so a directory opened for edits takes these writes too.
 */
export function bashWritesCovered(
  command: string,
  covered: (filePath: string) => boolean,
): boolean {
  const segments = commandSegments(command);
  return segments.length > 0 && segments.every((segment) => segmentWritesCovered(segment, covered));
}

function segmentWritesCovered(segment: string, covered: (filePath: string) => boolean): boolean {
  if (containsUnsafeRedirect(segment)) return false;
  const write = bashWritePaths(segment);
  if (write === null || write.hasUnsupportedFlags || write.paths.length === 0) return false;
  return write.paths.every(
    (filePath) => !isUnresolvableWritePath(filePath) && covered(pathFromShell(filePath)),
  );
}

/**
 * The directories a lasting approval of a command's file writes opens: where each
 * write `covered` does not already allow lands. Null when a write cannot be granted
 * ahead of time — its target is only known once the command runs, a flag can carry
 * it elsewhere, a `cd` moves it, or it touches a sensitive path — so the next run
 * would ask again whatever was saved.
 */
export function bashWriteGrantDirectories(
  command: string,
  cwd: string,
  covered: (filePath: string) => boolean,
): string[] | null {
  const segments = commandSegments(command);
  const compoundHasCd = segments.length > 1 && segments.some(isDirectoryChange);
  const directories = new Set<string>();
  for (const segment of segments) {
    const write = bashWritePaths(segment);
    if (write === null) continue;
    if (write.hasUnsupportedFlags || compoundHasCd) return null;
    for (const written of write.paths) {
      if (isUnresolvableWritePath(written)) return null;
      const filePath = pathFromShell(written);
      if (
        filePathRepresentations(filePath, cwd, true).some((path) => isSensitiveFilePath(path, cwd))
      )
        return null;
      if (covered(filePath)) continue;
      directories.add(directoryForPath(absoluteFilePath(filePath, cwd)));
    }
  }
  return [...directories];
}

function commandSegments(command: string): string[] {
  return splitBashSubcommands(command)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Where a command's `cd` segments lead, as absolute directories, or null when a
 * destination cannot be known before the command runs (globs, `$VAR`, unparseable
 * wrappers) — the command then asks rather than track an effective directory.
 */
function cdDestinations(command: string, cwd: string): string[] | null {
  const destinations: string[] = [];
  for (const segment of splitBashSubcommands(command)) {
    const trimmed = segment.trim();
    if (!isDirectoryChange(trimmed)) continue;
    const tokens = unwrapBashPathWrappers(tokenizeRespectingQuotes(trimmed));
    if (tokens === null || tokens[0] !== "cd") return null;
    const args = tokens.slice(1);
    const destination = args.length === 0 ? homedir() : args.join(" ");
    if (
      destination.includes("$") ||
      destination.includes("%") ||
      destination.startsWith("=") ||
      (destination.startsWith("~") && destination !== "~" && !destination.startsWith("~/")) ||
      /[*?[\]{}]/.test(destination)
    )
      return null;
    destinations.push(absoluteFilePath(pathFromShell(destination), cwd));
  }
  return destinations;
}

/**
 * The paths a command's read-only segments read and its write segments write: each
 * operand as typed (in this system's spelling), so a rule written the same way matches,
 * plus its absolute forms.
 */
export interface BashPathOperands {
  reads: string[];
  writes: string[];
}

/**
 * Every path a command reads or writes, resolved against each directory the command
 * may run in: the working directory and any `cd` destination in it. A relative
 * operand after `cd <dir>` resolves there at runtime, so it is checked in both places.
 * Write operands whose target cannot be known before the command runs are left out;
 * the write check asks for those.
 */
export function bashPathOperands(command: string, cwd: string): BashPathOperands {
  const bases = [cwd, ...(cdDestinations(command, cwd) ?? [])];
  const resolved = (operand: string): string[] => {
    const filePath = pathFromShell(operand);
    return isAbsolute(expandHome(filePath))
      ? [filePath, absoluteFilePath(filePath, cwd)]
      : [filePath, ...bases.map((base) => absoluteFilePath(filePath, base))];
  };
  const reads = new Set<string>();
  const writes = new Set<string>();
  for (const segment of splitBashSubcommands(command)) {
    if (isReadOnlyBashCommand(segment)) {
      for (const filePath of bashReadPaths(segment) ?? []) {
        for (const path of resolved(filePath)) reads.add(path);
      }
    }
    for (const filePath of bashWritePaths(segment)?.paths ?? []) {
      if (isUnresolvableWritePath(filePath)) continue;
      for (const path of resolved(filePath)) writes.add(path);
    }
  }
  return { reads: [...reads], writes: [...writes] };
}

/**
 * The paths a command reads outside the workspace that no Read allow rule covers;
 * any of them makes the call ask. Every read-only segment is checked on its own:
 * another segment an allow rule covers must not let `npm test && cat ~/.ssh/config`
 * read outside unasked.
 */
export function bashBlockedReadPaths(
  command: string,
  cwd: string,
  additionalWorkingDirectories: Iterable<string>,
  readAllowed: (filePath: string) => boolean,
): string[] {
  const allowed = (filePath: string) =>
    pathWithinWorkspace(filePath, cwd, realpathSync, additionalWorkingDirectories) ||
    readAllowed(filePath);
  return bashPathOperands(command, cwd).reads.filter((filePath) => !allowed(filePath));
}

/**
 * The `cd` destinations outside the workspace that no Read allow rule opens, or null
 * when a destination cannot be known. Either makes the call ask: every later relative
 * operand resolves in that directory at runtime, so leaving the workspace needs the
 * user unless they already opened the directory for reading. A bare `cd <outside>` is
 * checked the same way as one inside a compound.
 */
export function bashBlockedCdDirectories(
  command: string,
  cwd: string,
  additionalWorkingDirectories: Iterable<string>,
  readAllowed: (filePath: string) => boolean,
): string[] | null {
  const destinations = cdDestinations(command, cwd);
  if (destinations === null) return null;
  return destinations.filter(
    (directory) =>
      !pathWithinWorkspace(directory, cwd, realpathSync, additionalWorkingDirectories) &&
      !readAllowed(directory),
  );
}
