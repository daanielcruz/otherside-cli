import {
  containsUnsafeRedirect,
  stripLeadingSafeEnvVars,
  tokenizeRespectingQuotes,
} from "@/kernel/permissions/bash-matcher.ts";
import { splitCommandParts } from "./commands.ts";
import { CHECKSUM_FLAGS, DATE_FLAGS, GREP_FLAGS, RG_FLAGS, SORT_FLAGS } from "./flag-lists.ts";
import { isReadOnlyGitInvocation } from "./git-read-only.ts";
import { hasOnlyListedFlags, listedFlagOperands } from "./listed-flags.ts";
import { commandWords, hasOption } from "./options.ts";
import { isReadOnlySedInvocation } from "./sed-read-only.ts";
import { tokenizeSegment, unquote } from "./shell-tokens.ts";
import { isTableCommand, isTableReadOnlyInvocation } from "./table-read-only.ts";

// Read-only Bash classifier — the gate that lets safe inspection commands run
// without a permission prompt.
//
// FAIL CLOSED: returns true ONLY when the command is provably read-only — every
// pipeline stage's base command is known-safe and its flags are validated. Any
// command, flag, redirect, substitution, or expansion we cannot prove harmless
// returns false, falling back to the normal permission prompt. A too-narrow
// allowlist only costs a prompt; it never opens a hole. Validation is per-FLAG,
// never per-name: a name set alone is exploitable (`find -exec`, `rg --pre`,
// `sort -o`, `sed -i` all start with an otherwise-safe command).

// Commands that cannot write files, execute code, or open the network under ANY
// flag or positional argument — read-only regardless of how they are invoked.
const ALWAYS_READ_ONLY: ReadonlySet<string> = new Set([
  // file content / metadata viewers
  "cat",
  "head",
  // following a file with -f/-F only waits for more to read
  "tail",
  "nl",
  "wc",
  "du",
  "strings",
  "stat",
  "od",
  "hexdump",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  // listing (no write or exec flag exists)
  "ls",
  // text transforms to stdout
  "cut",
  "paste",
  "tr",
  "column",
  "tac",
  "rev",
  "fold",
  "expand",
  "unexpand",
  "fmt",
  "pr",
  "comm",
  "cmp",
  "diff",
  // system info (no mutating positional)
  "pwd",
  "whoami",
  "id",
  "uname",
  "nproc",
  "groups",
  "cal",
  "uptime",
  "locale",
  "tsort",
  "df",
  // shell-neutral
  "echo",
  "true",
  "false",
  "which",
  "type",
  "seq",
  "expr",
]);

type SubcommandGuard = (args: string[]) => boolean;

function blocksAnyFlag(args: string[], isBlocked: (token: string) => boolean): boolean {
  return args.some((raw) => {
    const token = unquote(raw);
    const name = token.split("=")[0] ?? token;
    return isBlocked(token) || isBlocked(name);
  });
}

const FIND_WRITE_OR_EXEC_FLAGS: ReadonlySet<string> = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const SEARCH_FLAGS = {
  grep: { flags: GREP_FLAGS, gluedCounts: true },
  rg: { flags: RG_FLAGS, gluedCounts: true },
} as const;

function testsNoVariable(args: string[]): boolean {
  return !args.some((arg) => arg === "-v" || arg === "-R");
}

const UNIQ_COUNTED = new Set(["-f", "-s", "-w"]);

function isUniqFilter(args: string[]): boolean {
  for (let at = 0; at < args.length; at++) {
    const token = args[at] ?? "";
    if (UNIQ_COUNTED.has(token) && /^\d+$/.test(args[at + 1] ?? "")) at++;
    else if (!/^-[a-zA-Z]+$|^--[a-zA-Z-]+(?:=\S+)?$/.test(token)) return false;
  }
  return true;
}

// Base command → guard validating that THIS invocation stays read-only. A guard
// runs only after the global substitution/redirect checks pass.
const GUARDED: Readonly<Record<string, SubcommandGuard>> = {
  // file reports types unless -C/--compile writes a compiled magic file; it
  // also asks before -m loads magic from a file and before -f reads the files
  // a list names, unseen by the read-path check.
  file: (args) => !hasOption("file", args, ["--compile", "--magic-file", "--files-from"], "Cfm"),
  // grep, egrep and fgrep search with their listed flags only; BSD -S, which
  // follows every link, is not among them.
  grep: (args) => hasOnlyListedFlags(args, SEARCH_FLAGS.grep),
  egrep: (args) => hasOnlyListedFlags(args, SEARCH_FLAGS.grep),
  fgrep: (args) => hasOnlyListedFlags(args, SEARCH_FLAGS.grep),
  sha256sum: (args) => hasOnlyListedFlags(args, { flags: CHECKSUM_FLAGS }),
  sha1sum: (args) => hasOnlyListedFlags(args, { flags: CHECKSUM_FLAGS }),
  md5sum: (args) => hasOnlyListedFlags(args, { flags: CHECKSUM_FLAGS }),
  // jq runs a filter it reads from a file (-f), which may read modules or the
  // environment; it reads modules from -L directories, or as the filter says;
  // `env` and `$ENV` print the environment, as `env` itself would, and any word
  // `env` asks, a field of that name too; it asks
  // before binding files to names (--rawfile, --slurpfile).
  jq: (args) =>
    !hasOption("jq", args, ["--from-file", "--library-path", "--rawfile", "--slurpfile"], "fL") &&
    !args.some((token) => /\b(?:import|include)\b|\$ENV\b|\benv\b/.test(token)),
  // printf -v assigns its output to a shell variable, PATH among them.
  printf: (args) => !(args[0]?.startsWith("-") && args[0] !== "--"),
  // -v and -R evaluate an array subscript, which can run a command substitution.
  test: testsNoVariable,
  "[": testsNoVariable,
  // arch prints the architecture; given arguments, macOS runs them as a command.
  arch: (args) => args.length === 0,
  // find is read-only unless it can exec or write, or takes its starting points
  // from a file (-files0-from) the read-path check never sees.
  find: (args) =>
    !blocksAnyFlag(args, (t) => FIND_WRITE_OR_EXEC_FLAGS.has(t) || t === "-files0-from"),
  // ripgrep searches with its listed flags only: no preprocessor (--pre), no
  // ignore rules read from a file (--ignore-file).
  rg: (args) => hasOnlyListedFlags(args, SEARCH_FLAGS.rg),
  // sort writes no file and runs no program with its listed flags.
  sort: (args) => hasOnlyListedFlags(args, { flags: SORT_FLAGS }),
  // uniq filters standard input to standard output: an operand is a file to
  // read or, the second, one to write.
  uniq: isUniqFilter,
  // date prints with its listed flags, and an operand that is not a +format
  // sets the clock. The file -r names is a read the read-path check sees.
  date: (args) =>
    listedFlagOperands(args, { flags: DATE_FLAGS })?.every((operand) => operand.startsWith("+")) ??
    false,
  // tree prints the listing unless -o redirects it into a file.
  tree: (args) => !hasOption("tree", args, [], "o"),
  // hostname prints the name unless it SETS it: any positional argument sets the
  // hostname, and -b/--boot / -F/--file / -y/--yp/--nis set it from another
  // source. Only display flags (-f/-s/-i/-I/-a/-d/-A/…) keep it read-only.
  hostname: (args) =>
    commandWords("hostname", args).operands.length === 0 &&
    !hasOption("hostname", args, ["--boot", "--file", "--yp", "--nis"], "bFy"),
  // git is read-only only for an explicit inspection allowlist, with no global
  // relocation and no per-invocation write/exec flag (see isReadOnlyGitInvocation).
  git: (args) => isReadOnlyGitInvocation(args),
  // sed only in two provably-safe shapes — print-only -n and single s/// to
  // stdout; the script is parsed and w/W/e + -i gated (see sed-read-only.ts).
  sed: (args) => isReadOnlySedInvocation(args),
};

// Detects command substitution `$(…)` and backticks outside single quotes —
// both execute arbitrary code. `${VAR}` and `$((arith))` are not substitution
// and are left to the per-command expansion guard. Process substitution `<(`/
// `>(` is caught earlier by the redirect check (it contains `<`/`>`).
function hasCommandSubstitution(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;
    if (ch === "`") return true;
    if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") return true;
  }
  return false;
}

// Commands whose glob-expanded operands stay read-only no matter what the
// pattern matches: every member can only ever READ whatever paths the shell
// hands it (no write/exec flag can be smuggled in via a filename because the
// member's flags are still validated by its ALWAYS/GUARDED entry). The
// read-only auto-allow leans on this: `ls src/*` or `cat *.json`
// must flow without a prompt, while a glob under any other command stays
// unknowable and prompts. Path containment for glob operands is enforced
// separately by the Bash read-path gate (lexical resolution against the
// workspace), so an out-of-workspace glob still prompts.
const GLOB_SAFE_READ_ONLY: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "grep",
  "egrep",
  "fgrep",
  "diff",
  "du",
  "df",
  "echo",
  "strings",
  "hexdump",
  "od",
  "nl",
  "cut",
  "column",
  "tr",
  "tac",
  "rev",
  "cmp",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "sha256sum",
  "sha1sum",
  "md5sum",
]);

// `$VAR`-style expansion is unknowable at approval time: it could become a
// dangerous flag or path we never validated. `$` expands inside double-quotes
// too; single-quoted text is literal. `$'…'` and `$"…"` can spell any character
// through escapes, so the word is not what it looks like. `$(`/backtick is handled by
// hasCommandSubstitution.
function containsDollarExpansion(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;
    if (ch === "$") {
      const next = command[i + 1] ?? "";
      // `{` covers `${VAR}` parameter expansion; `(` is command substitution,
      // handled separately by hasCommandSubstitution.
      if (/[A-Za-z_@*#?!${0-9-]/.test(next)) return true;
      if (!inDouble && (next === "'" || next === '"')) return true;
    }
  }
  return false;
}

// Expansions that turn a word into paths the read-path check cannot see from
// its spelling: braces (`{..,x}/f` is `../f x/f`), tilde forms other than
// `~` and `~/` (`~user`, `~+`, `~-`), and zsh's `=command`.
function containsPathExpansion(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inBrace = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (ch === "\\" && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "{") inBrace = true;
    else if (ch === "}") inBrace = false;
    else if (inBrace && (ch === "," || (ch === "." && command[i + 1] === "."))) return true;
    const wordStart = i === 0 || /[\s|&;(]/.test(command[i - 1] ?? "");
    const next = command[i + 1] ?? "";
    if (wordStart && ch === "~" && !/^(?:$|[\s/|&;)])/.test(next)) return true;
    if (wordStart && ch === "=" && /[A-Za-z_]/.test(next)) return true;
  }
  return false;
}

// Glob characters outside all quotes expand at runtime. That is only
// acceptable for GLOB_SAFE_READ_ONLY bases (see above); any other command with
// an unquoted glob stays unclassified and falls back to the prompt.
function containsGlobExpansion(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (const ch of command) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (/[?*[\]]/.test(ch)) return true;
  }
  return false;
}

/**
 * The words of one command after its leading assignments to the locale, colour
 * and layout variables, which change neither what it runs nor what it reads.
 */
function commandTokens(part: string): string[] {
  return stripLeadingSafeEnvVars(tokenizeRespectingQuotes(part.trim()));
}

function isSubcommandReadOnly(part: string): boolean {
  // Flags are judged as the command receives them, after the shell removes
  // quotes: `-"exec"` is `-exec`.
  const tokens = commandTokens(part);
  if (tokens.length === 0) return false;
  const base = unquote(tokens[0] ?? "");
  if (base.length === 0) return false;
  const args = tokens.slice(1);
  if (ALWAYS_READ_ONLY.has(base)) return true;
  const guard = GUARDED[base];
  if (guard) return guard(args);
  return isTableCommand(base) && isTableReadOnlyInvocation(base, args);
}

function isGlobSafeSubcommand(part: string): boolean {
  const tokens = stripLeadingSafeEnvVars(tokenizeSegment(part.trim()));
  const base = unquote(tokens[0] ?? "");
  return GLOB_SAFE_READ_ONLY.has(base);
}

// What the part splitter does not separate, a shell still runs: a second command after an
// unquoted line break or a lone `&`, and code inside parentheses attached to a word (zsh's
// `=(cmd)` and `<(cmd)` substitutions, a glob qualifier such as `*(e:'cmd':)`). None of
// these can be proven read-only from the parts, so any of them leaves the command to the prompt.
function containsUnsplitExecution(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (ch === "\\" && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;
    if (ch === "\n" || ch === "\r") return true;
    if (inDouble) continue;
    const previous = command[i - 1] ?? "";
    const next = command[i + 1] ?? "";
    if (ch === "&" && previous !== "&" && next !== "&" && next !== ">" && !/[<>]/.test(previous)) {
      return true;
    }
    if (ch === "(" && i > 0 && !/[\s|&;($]/.test(previous)) return true;
  }
  return false;
}

export function isReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (hasCommandSubstitution(trimmed)) return false;
  if (containsDollarExpansion(trimmed)) return false;
  if (containsPathExpansion(trimmed)) return false;
  if (containsUnsplitExecution(trimmed)) return false;
  if (containsUnsafeRedirect(trimmed)) return false;
  const parts = splitCommandParts(trimmed);
  if (parts.length === 0) return false;
  if (!parts.every(isSubcommandReadOnly)) return false;
  // An unquoted glob is tolerated only when EVERY pipeline stage is a
  // glob-safe reader; a single non-glob-safe stage makes the whole command
  // unknowable (the expansion could feed it a flag or path never validated).
  if (containsGlobExpansion(trimmed)) return parts.every(isGlobSafeSubcommand);
  return true;
}

/** Whether a part of `command` runs git, read by the same words as the proof. */
export function runsGit(command: string): boolean {
  return splitCommandParts(command.trim()).some(
    (part) => unquote(commandTokens(part)[0] ?? "") === "git",
  );
}
