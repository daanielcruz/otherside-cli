import {
  type CommandWords,
  isListedOption,
  type OptionTable,
  type OptionWord,
  optionWords,
  tableValueOptions,
} from "./options.ts";

// The command-line half of the read-only proof for `git`. Arguments arrive as
// the shell passes them, quotes already removed. A subcommand is proven only
// through its own table of options: an option the table does not hold, an
// abbreviation of one it holds, and any option before the subcommand are not
// proven.

interface GitReadRule {
  options: OptionTable;
  /** Whether the options and operands keep the subcommand read-only. */
  accepts?: (words: CommandWords) => boolean;
  /** Options taking a value only attached that may be given one after `=`. */
  namedValues?: readonly string[];
}

const NAMED_VALUES = [
  "--abbrev",
  "--relative",
  "--short",
  "--min-parents",
  "--max-parents",
  "--pretty",
  "--format",
  "--untracked-files",
  "--ignore-submodules",
] as const;

const REF_SELECTION: OptionTable = {
  "--all": "flag",
  "--branches": "attached",
  "--tags": "attached",
  "--remotes": "attached",
};

const DATE_FILTER: OptionTable = {
  "--since": "value",
  "--after": "value",
  "--until": "value",
  "--before": "value",
};

const LOG_DISPLAY: OptionTable = {
  "--oneline": "flag",
  "--graph": "flag",
  "--decorate": "attached",
  "--no-decorate": "flag",
  "--date": "value",
  "--relative-date": "flag",
};

const COUNT: OptionTable = { "--max-count": "value", "-n": "value" };

const STAT: OptionTable = {
  "--stat": "attached",
  "--numstat": "flag",
  "--shortstat": "flag",
  "--name-only": "flag",
  "--name-status": "flag",
};

const COLOR: OptionTable = { "--color": "attached", "--no-color": "flag" };

const PATCH: OptionTable = {
  "--patch": "flag",
  "-p": "flag",
  "--no-patch": "flag",
  "-s": "flag",
  "--no-ext-diff": "flag",
};

const WORD_DIFF: OptionTable = {
  "--word-diff": "attached",
  "--word-diff-regex": "value",
  "--color-words": "attached",
};

const AUTHOR_FILTER: OptionTable = {
  "--author": "value",
  "--committer": "value",
  "--grep": "value",
};

const PICKAXE: OptionTable = {
  "-S": "value",
  "-G": "value",
  "--pickaxe-regex": "flag",
  "--pickaxe-all": "flag",
};

const PRETTY: OptionTable = { "--pretty": "attached", "--format": "attached" };

const DIFF: OptionTable = {
  ...STAT,
  ...COLOR,
  ...WORD_DIFF,
  ...PICKAXE,
  "--dirstat": "attached",
  "--summary": "flag",
  "--patch-with-stat": "flag",
  "--no-renames": "flag",
  "--no-ext-diff": "flag",
  "--check": "flag",
  "--ws-error-highlight": "value",
  "--full-index": "flag",
  "--binary": "flag",
  "--abbrev": "attached",
  "--break-rewrites": "attached",
  "--find-renames": "attached",
  "--find-copies": "attached",
  "--find-copies-harder": "flag",
  "--irreversible-delete": "flag",
  "--diff-algorithm": "value",
  "--histogram": "flag",
  "--patience": "flag",
  "--minimal": "flag",
  "--ignore-space-at-eol": "flag",
  "--ignore-space-change": "flag",
  "--ignore-all-space": "flag",
  "--ignore-blank-lines": "flag",
  "--inter-hunk-context": "value",
  "--function-context": "flag",
  "--exit-code": "flag",
  "--quiet": "flag",
  "--cached": "flag",
  "--staged": "flag",
  "--no-index": "flag",
  "--relative": "attached",
  "--diff-filter": "value",
  "-p": "flag",
  "-u": "flag",
  "-s": "flag",
  "-M": "attached",
  "-C": "attached",
  "-B": "attached",
  "-D": "flag",
  "-l": "value",
  "-O": "value",
  "-R": "flag",
};

const LOG: OptionTable = {
  ...LOG_DISPLAY,
  ...REF_SELECTION,
  ...DATE_FILTER,
  ...COUNT,
  ...STAT,
  ...COLOR,
  ...PATCH,
  ...AUTHOR_FILTER,
  ...PICKAXE,
  ...PRETTY,
  "--abbrev-commit": "flag",
  "--full-history": "flag",
  "--dense": "flag",
  "--sparse": "flag",
  "--simplify-merges": "flag",
  "--ancestry-path": "attached",
  "--source": "flag",
  "--first-parent": "flag",
  "--merges": "flag",
  "--no-merges": "flag",
  "--reverse": "flag",
  "--walk-reflogs": "flag",
  "--skip": "value",
  "--max-age": "value",
  "--min-age": "value",
  "--no-min-parents": "flag",
  "--no-max-parents": "flag",
  "--follow": "flag",
  "--no-walk": "attached",
  "--left-right": "flag",
  "--cherry-mark": "flag",
  "--cherry-pick": "flag",
  "--boundary": "flag",
  "--topo-order": "flag",
  "--date-order": "flag",
  "--author-date-order": "flag",
  "--diff-filter": "value",
};

const SHOW: OptionTable = {
  ...LOG_DISPLAY,
  ...STAT,
  ...COLOR,
  ...PATCH,
  ...WORD_DIFF,
  ...PRETTY,
  "--abbrev-commit": "flag",
  "--first-parent": "flag",
  "--raw": "flag",
  "--diff-filter": "value",
  "-m": "flag",
  "--quiet": "flag",
};

const SHORTLOG: OptionTable = {
  ...REF_SELECTION,
  ...DATE_FILTER,
  "-s": "flag",
  "--summary": "flag",
  "-n": "flag",
  "--numbered": "flag",
  "-e": "flag",
  "--email": "flag",
  "-c": "flag",
  "--committer": "flag",
  "--group": "value",
  "--format": "attached",
  "--no-merges": "flag",
  "--author": "value",
};

const REFLOG_SHOW: OptionTable = {
  ...LOG_DISPLAY,
  ...REF_SELECTION,
  ...DATE_FILTER,
  ...COUNT,
  ...AUTHOR_FILTER,
};

const STASH_LIST: OptionTable = { ...LOG_DISPLAY, ...REF_SELECTION, ...COUNT };

const STASH_SHOW: OptionTable = {
  ...STAT,
  ...COLOR,
  ...PATCH,
  ...WORD_DIFF,
  "--diff-filter": "value",
  "--abbrev": "attached",
};

const STATUS: OptionTable = {
  "--short": "flag",
  "-s": "flag",
  "--branch": "flag",
  "-b": "flag",
  "--porcelain": "attached",
  "--long": "flag",
  "--verbose": "flag",
  "-v": "flag",
  "--untracked-files": "attached",
  "-u": "attached",
  "--ignored": "attached",
  "--ignore-submodules": "attached",
  "--column": "attached",
  "--no-column": "flag",
  "--ahead-behind": "flag",
  "--no-ahead-behind": "flag",
  "--renames": "flag",
  "--no-renames": "flag",
  "--find-renames": "attached",
  "-M": "attached",
};

const BLAME: OptionTable = {
  ...COLOR,
  "-L": "value",
  "--porcelain": "flag",
  "-p": "flag",
  "--line-porcelain": "flag",
  "--incremental": "flag",
  "--root": "flag",
  "--show-stats": "flag",
  "--show-name": "flag",
  "-f": "flag",
  "--show-number": "flag",
  "-n": "flag",
  "--show-email": "flag",
  "-e": "flag",
  "-w": "flag",
  "--ignore-rev": "value",
  "--ignore-revs-file": "value",
  "-M": "attached",
  "-C": "attached",
  "--score-debug": "flag",
  "--abbrev": "attached",
  "-s": "flag",
  "-l": "flag",
  "-t": "flag",
};

const LS_FILES: OptionTable = {
  "--cached": "flag",
  "-c": "flag",
  "--deleted": "flag",
  "-d": "flag",
  "--modified": "flag",
  "-m": "flag",
  "--others": "flag",
  "-o": "flag",
  "--ignored": "flag",
  "-i": "flag",
  "--stage": "flag",
  "-s": "flag",
  "--killed": "flag",
  "-k": "flag",
  "--unmerged": "flag",
  "-u": "flag",
  "--directory": "flag",
  "--no-empty-directory": "flag",
  "--eol": "flag",
  "--full-name": "flag",
  "--abbrev": "attached",
  "--debug": "flag",
  "-z": "flag",
  "-t": "flag",
  "-v": "flag",
  "-f": "flag",
  "--exclude": "value",
  "-x": "value",
  "--exclude-from": "value",
  "-X": "value",
  "--exclude-per-directory": "value",
  "--exclude-standard": "flag",
  "--error-unmatch": "flag",
  "--recurse-submodules": "flag",
};

// Read only through `--get`, given first.
const CONFIG_GET: OptionTable = {
  "--local": "flag",
  "--global": "flag",
  "--system": "flag",
  "--worktree": "flag",
  "--default": "value",
  "--type": "value",
  "--bool": "flag",
  "--int": "flag",
  "--bool-or-int": "flag",
  "--path": "flag",
  "--expiry-date": "flag",
  "-z": "flag",
  "--null": "flag",
  "--name-only": "flag",
  "--show-origin": "flag",
  "--show-scope": "flag",
};

const REV_PARSE: OptionTable = {
  "--verify": "flag",
  "--short": "attached",
  "--abbrev-ref": "attached",
  "--symbolic": "flag",
  "--symbolic-full-name": "flag",
  "--show-toplevel": "flag",
  "--show-cdup": "flag",
  "--show-prefix": "flag",
  "--git-dir": "flag",
  "--git-common-dir": "flag",
  "--absolute-git-dir": "flag",
  "--show-superproject-working-tree": "flag",
  "--is-inside-work-tree": "flag",
  "--is-inside-git-dir": "flag",
  "--is-bare-repository": "flag",
  "--is-shallow-repository": "flag",
  "--is-shallow-update": "flag",
  "--path-prefix": "flag",
};

const REV_LIST: OptionTable = {
  ...REF_SELECTION,
  ...DATE_FILTER,
  ...COUNT,
  ...AUTHOR_FILTER,
  ...PRETTY,
  "--count": "flag",
  "--reverse": "flag",
  "--first-parent": "flag",
  "--ancestry-path": "attached",
  "--merges": "flag",
  "--no-merges": "flag",
  "--min-parents": "attached",
  "--max-parents": "attached",
  "--no-min-parents": "flag",
  "--no-max-parents": "flag",
  "--skip": "value",
  "--max-age": "value",
  "--min-age": "value",
  "--walk-reflogs": "flag",
  "--oneline": "flag",
  "--abbrev-commit": "flag",
  "--abbrev": "attached",
  "--full-history": "flag",
  "--dense": "flag",
  "--sparse": "flag",
  "--source": "flag",
  "--graph": "flag",
};

const DESCRIBE: OptionTable = {
  "--tags": "flag",
  "--match": "value",
  "--exclude": "value",
  "--long": "flag",
  "--abbrev": "attached",
  "--always": "flag",
  "--contains": "flag",
  "--exact-match": "flag",
  "--first-match": "flag",
  "--candidates": "value",
  "--dirty": "attached",
  "--broken": "attached",
};

const CAT_FILE: OptionTable = {
  "-t": "flag",
  "-s": "flag",
  "-p": "flag",
  "-e": "flag",
  "--batch-check": "attached",
  "--allow-undetermined-type": "flag",
};

const REF_FILTER: OptionTable = {
  "--contains": "value",
  "--no-contains": "value",
  "--merged": "value",
  "--no-merged": "value",
  "--points-at": "value",
  "--sort": "value",
};

const FOR_EACH_REF: OptionTable = { ...REF_FILTER, "--format": "value", "--count": "value" };

const GREP: OptionTable = {
  "-e": "value",
  "-E": "flag",
  "--extended-regexp": "flag",
  "-G": "flag",
  "--basic-regexp": "flag",
  "-F": "flag",
  "--fixed-strings": "flag",
  "-P": "flag",
  "--perl-regexp": "flag",
  "-i": "flag",
  "--ignore-case": "flag",
  "-v": "flag",
  "--invert-match": "flag",
  "-w": "flag",
  "--word-regexp": "flag",
  "-n": "flag",
  "--line-number": "flag",
  "-c": "flag",
  "--count": "flag",
  "-l": "flag",
  "--files-with-matches": "flag",
  "-L": "flag",
  "--files-without-match": "flag",
  "-h": "flag",
  "-H": "flag",
  "--heading": "flag",
  "--break": "flag",
  "--full-name": "flag",
  "--color": "attached",
  "--no-color": "flag",
  "-o": "flag",
  "--only-matching": "flag",
  "-A": "value",
  "--after-context": "value",
  "-B": "value",
  "--before-context": "value",
  "-C": "value",
  "--context": "value",
  "--and": "flag",
  "--or": "flag",
  "--not": "flag",
  "--max-depth": "value",
  "--untracked": "flag",
  "--no-index": "flag",
  "--recurse-submodules": "flag",
  "--cached": "flag",
  "--threads": "value",
  "-q": "flag",
  "--quiet": "flag",
};

const TAG: OptionTable = {
  ...REF_FILTER,
  "-l": "flag",
  "--list": "flag",
  "-n": "attached",
  "--format": "value",
  "--column": "attached",
  "--no-column": "flag",
  "-i": "flag",
  "--ignore-case": "flag",
};

const BRANCH: OptionTable = {
  ...REF_FILTER,
  "-l": "flag",
  "--list": "flag",
  "-a": "flag",
  "--all": "flag",
  "-r": "flag",
  "--remotes": "flag",
  "-v": "flag",
  "--verbose": "flag",
  "--color": "attached",
  "--no-color": "flag",
  "--column": "attached",
  "--no-column": "flag",
  "--abbrev": "attached",
  "--no-abbrev": "flag",
  "--show-current": "flag",
  "-i": "flag",
  "--ignore-case": "flag",
};

const MERGE_BASE: OptionTable = {
  "--is-ancestor": "flag",
  "--fork-point": "flag",
  "--octopus": "flag",
  "--independent": "flag",
  "--all": "flag",
};

const WORKTREE_LIST: OptionTable = {
  "--porcelain": "flag",
  "-v": "flag",
  "--verbose": "flag",
  "-z": "flag",
  "--expire": "value",
};

// Only the default remote: an operand would name another repository, and a
// server option would send its value to the remote.
const LS_REMOTE: OptionTable = {
  "--branches": "flag",
  "-b": "flag",
  "--tags": "flag",
  "-t": "flag",
  "--heads": "flag",
  "-h": "flag",
  "--refs": "flag",
  "--quiet": "flag",
  "-q": "flag",
  "--exit-code": "flag",
  "--get-url": "flag",
  "--symref": "flag",
  "--sort": "value",
};

const REMOTE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

function hasNoOperands(words: CommandWords): boolean {
  return words.operands.length === 0;
}

function hasAtMostOneOperand(words: CommandWords): boolean {
  return words.operands.length <= 1;
}

function hasOptionNamed(words: CommandWords, names: readonly string[]): boolean {
  return words.options.some((word) => names.includes(word.name));
}

// A positional names a branch or tag to create unless list mode is explicit.
function onlyLists(words: CommandWords): boolean {
  return hasNoOperands(words) || hasOptionNamed(words, ["-l", "--list"]);
}

// Annotation lines (`-n`) list tags too, the positionals being patterns.
function onlyListsTags(words: CommandWords): boolean {
  return onlyLists(words) || hasOptionNamed(words, ["-n"]);
}

// Without `-n` the remote is contacted.
function showsRemoteOffline(words: CommandWords): boolean {
  const [name = "", ...more] = words.operands;
  return hasOptionNamed(words, ["-n"]) && more.length === 0 && REMOTE_NAME.test(name);
}

const GIT_READ_RULES: Readonly<Record<string, GitReadRule>> = {
  status: { options: STATUS, namedValues: [...NAMED_VALUES, "--find-renames"] },
  diff: { options: DIFF },
  log: { options: LOG },
  show: { options: SHOW },
  shortlog: { options: SHORTLOG },
  reflog: { options: REFLOG_SHOW, accepts: hasNoOperands },
  "reflog show": { options: REFLOG_SHOW },
  "reflog list": { options: {}, accepts: hasNoOperands },
  "stash list": { options: STASH_LIST, accepts: hasNoOperands },
  "stash show": { options: STASH_SHOW, accepts: hasAtMostOneOperand },
  blame: { options: BLAME },
  "ls-files": { options: LS_FILES },
  "config --get": { options: CONFIG_GET },
  remote: { options: { "-v": "flag", "--verbose": "flag" }, accepts: hasNoOperands },
  "remote show": { options: { "-n": "flag" }, accepts: showsRemoteOffline },
  "merge-base": { options: MERGE_BASE },
  "rev-parse": { options: REV_PARSE },
  "rev-list": { options: REV_LIST },
  describe: { options: DESCRIBE },
  "cat-file": { options: CAT_FILE },
  "for-each-ref": { options: FOR_EACH_REF },
  "ls-remote": { options: LS_REMOTE, accepts: hasNoOperands },
  grep: { options: GREP },
  "worktree list": { options: WORKTREE_LIST, accepts: hasNoOperands },
  tag: { options: TAG, accepts: onlyListsTags },
  branch: { options: BRANCH, accepts: onlyLists },
};

// Signature placeholders and atoms make git run the configured verifier.
const SIGNATURE_FORMAT = /%[-+ ]?G|%\(\*?signature/;
const FORMAT_OPTIONS: ReadonlySet<string> = new Set(["--format", "--pretty", "--sort", "--group"]);
const BUILT_IN_PRETTY_FORMATS: ReadonlySet<string> = new Set([
  "oneline",
  "short",
  "medium",
  "full",
  "fuller",
  "email",
  "raw",
]);

// A pretty format by any other name is defined in configuration.
function isPlainFormat(word: OptionWord): boolean {
  const value = word.value;
  if (value === undefined || !FORMAT_OPTIONS.has(word.name)) return true;
  if (value.includes("signature")) return false;
  if (word.name !== "--format" && word.name !== "--pretty") return true;
  return (
    value === "" ||
    value.includes("%") ||
    value.startsWith("format:") ||
    value.startsWith("tformat:") ||
    BUILT_IN_PRETTY_FORMATS.has(value)
  );
}

function withoutCountShorthand(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  return args.filter((word, at) => (end >= 0 && at > end) || !/^-\d+$/.test(word));
}

function ruleFor(args: readonly string[]): { rule: GitReadRule; rest: string[] } | undefined {
  const [subcommand = "", mode = ""] = args;
  const withMode = GIT_READ_RULES[`${subcommand} ${mode}`];
  if (withMode) return { rule: withMode, rest: args.slice(2) };
  const rule = GIT_READ_RULES[subcommand];
  return rule ? { rule, rest: args.slice(1) } : undefined;
}

// `-<n>` stands for a count after any subcommand (`git log -5`).
function wordsOf(rule: GitReadRule, rest: readonly string[]): CommandWords {
  return optionWords(withoutCountShorthand(rest), tableValueOptions(rule.options));
}

/** Whether the command line `git <args>` only inspects the repository. */
// A value is glued to no short letter, follows `=` only where the option is
// named for one, and never starts like an option, but for a reversed sort key.
function isSpelledWhole(word: OptionWord, rule: GitReadRule): boolean {
  const kind = rule.options[word.name];
  if (word.value === undefined) return true;
  if (word.joined && !word.name.startsWith("--")) return false;
  if (kind === "attached") return (rule.namedValues ?? NAMED_VALUES).includes(word.name);
  return !word.value.startsWith("-") || (word.name === "--sort" && /^-[a-zA-Z]/.test(word.value));
}

// A group of short letters holds only letters that take no value.
function groupsOnlyFlags(rest: readonly string[], rule: GitReadRule): boolean {
  const end = rest.indexOf("--");
  return (end < 0 ? rest : rest.slice(0, end)).every(
    (word) =>
      !/^-[^-]./.test(word) ||
      /^-\d+$/.test(word) ||
      [...word.slice(1)].every((letter) => rule.options[`-${letter}`] === "flag"),
  );
}

// Braces with a comma or `..` may be a brace expansion.
function mayExpandBraces(word: string): boolean {
  return word.includes("{") && (word.includes(",") || word.includes(".."));
}

export function isReadOnlyGitInvocation(args: string[]): boolean {
  const found = ruleFor(args);
  if (!found) return false;
  const { rule, rest } = found;
  if (args.some(mayExpandBraces)) return false;
  if (rest.some((word) => SIGNATURE_FORMAT.test(word))) return false;
  const words = wordsOf(rule, rest);
  if (!words.options.every((word) => isListedOption(word, rule.options))) return false;
  if (!words.options.every((word) => isSpelledWhole(word, rule))) return false;
  if (!groupsOnlyFlags(rest, rule)) return false;
  if (!words.options.every(isPlainFormat)) return false;
  return rule.accepts?.(words) ?? true;
}
