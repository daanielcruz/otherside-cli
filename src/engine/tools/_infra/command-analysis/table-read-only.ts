import {
  type CommandWords,
  isListedOption,
  leadingOptionWords,
  type OptionTable,
  type OptionWord,
  optionWords,
  tableValueOptions,
} from "./options.ts";

// The read-only proof for commands proven through a table of their options, the
// way git subcommands are. Arguments arrive as the shell passes them, quotes
// already removed. An option the table does not hold, an abbreviation of one it
// holds, and a flag given a value are not proven; each rule then says which
// operands and values keep the command read-only.

interface TableRule {
  options: OptionTable;
  /** The command stops reading options at its first operand. */
  leadingOptions?: boolean;
  /** Whether the options and operands keep the command read-only. */
  accepts?: (words: CommandWords) => boolean;
}

const NUMBER = /^\d+$/;

function hasNoOperands(words: CommandWords): boolean {
  return words.operands.length === 0;
}

function isBare(words: CommandWords): boolean {
  return words.options.length === 0 && hasNoOperands(words);
}

function everyValue(
  words: CommandWords,
  names: readonly string[],
  allowed: (value: string) => boolean,
): boolean {
  return words.options.every(
    (word) => !names.includes(word.name) || (word.value !== undefined && allowed(word.value)),
  );
}

// fd runs a program for its results with -x/-X and `ls` with -l.
const FD: OptionTable = {
  "-h": "flag",
  "--help": "flag",
  "-V": "flag",
  "--version": "flag",
  "-H": "flag",
  "--hidden": "flag",
  "-I": "flag",
  "--no-ignore": "flag",
  "--no-ignore-vcs": "flag",
  "--no-ignore-parent": "flag",
  "-s": "flag",
  "--case-sensitive": "flag",
  "-i": "flag",
  "--ignore-case": "flag",
  "-g": "flag",
  "--glob": "flag",
  "--regex": "flag",
  "-F": "flag",
  "--fixed-strings": "flag",
  "-a": "flag",
  "--absolute-path": "flag",
  "-L": "flag",
  "--follow": "flag",
  "-p": "flag",
  "--full-path": "flag",
  "-0": "flag",
  "--print0": "flag",
  "-1": "flag",
  "-q": "flag",
  "--quiet": "flag",
  "--show-errors": "flag",
  "--strip-cwd-prefix": "flag",
  "--one-file-system": "flag",
  "--prune": "flag",
  "--no-require-git": "flag",
  "--hyperlink": "attached",
  "-d": "value",
  "--max-depth": "value",
  "--min-depth": "value",
  "--exact-depth": "value",
  "-t": "value",
  "--type": "value",
  "-e": "value",
  "--extension": "value",
  "-S": "value",
  "--size": "value",
  "--changed-within": "value",
  "--changed-before": "value",
  "-o": "value",
  "--owner": "value",
  "-E": "value",
  "--exclude": "value",
  "--ignore-file": "value",
  "-c": "value",
  "--color": "value",
  "-j": "value",
  "--threads": "value",
  "--max-buffer-time": "value",
  "--max-results": "value",
  "--search-path": "value",
  "--path-separator": "value",
  "--batch-size": "value",
  "--and": "value",
  "--format": "value",
};

const FD_RULE: TableRule = { options: FD };

// A page named with a separator or `~` is a file man reads; -P, -M, -C and -p
// name a pager, a search path, a configuration and preprocessors.
const MAN: OptionTable = {
  "-a": "flag",
  "--all": "flag",
  "-d": "flag",
  "-f": "flag",
  "--whatis": "flag",
  "-h": "flag",
  "-k": "flag",
  "--apropos": "flag",
  "-w": "flag",
  "-S": "value",
  "-s": "value",
};

function namesPagesOnly(words: CommandWords): boolean {
  return words.operands.every((operand) => !/[/\\~]/.test(operand) && !operand.startsWith("-"));
}

const NETSTAT: OptionTable = {
  "-a": "flag",
  "-L": "flag",
  "-l": "flag",
  "-n": "flag",
  "-g": "flag",
  "-i": "flag",
  "-s": "flag",
  "-r": "flag",
  "-m": "flag",
  "-v": "flag",
  "-f": "value",
  "-I": "value",
};

// Only letters every ps reads as a display or selection flag: no environment
// (`e`, `E`), and none that takes a value. -C is a flag on BSD and takes a value
// on Linux, so it is left out.
const PS: OptionTable = {
  "-e": "flag",
  "-A": "flag",
  "-a": "flag",
  "-d": "flag",
  "-N": "flag",
  "--deselect": "flag",
  "-f": "flag",
  "-F": "flag",
  "-l": "flag",
  "-j": "flag",
  "-y": "flag",
  "-w": "flag",
  "-c": "flag",
  "-H": "flag",
  "--forest": "flag",
  "--headers": "flag",
  "--no-headers": "flag",
  "-L": "flag",
  "-T": "flag",
  "-m": "flag",
  "--help": "flag",
  "--info": "flag",
  "-V": "flag",
  "--version": "flag",
  "--width": "value",
  "--sort": "value",
  "-G": "value",
  "-g": "value",
  "-p": "value",
  "--pid": "value",
  "-q": "value",
  "--quick-pid": "value",
  "-s": "value",
  "--sid": "value",
  "-t": "value",
  "--tty": "value",
  "-U": "value",
  "-u": "value",
  "--user": "value",
};

const PS_LETTER_GROUP = /^[auxwjlvmrcSTh]+$/;

// -o writes the output to a file. -i names the input on one system and ignores
// garbage on another, so the word after it is read as an operand: a file.
const BASE64: OptionTable = {
  "-d": "flag",
  "-D": "flag",
  "--decode": "flag",
  "-i": "flag",
  "--ignore-garbage": "flag",
  "-h": "flag",
  "--help": "flag",
  "--version": "flag",
  "-b": "value",
  "--break": "value",
  "-w": "value",
  "--wrap": "value",
  "--input": "value",
};

// -D builds a device cache file, -A and -k name files to read, and `+` options
// (`+m` writes a mount supplement file, `+D` walks a directory) are left out.
// Letters whose value is optional take the next word only when it is no
// option, so reading them as flags never hides an option.
const LSOF: OptionTable = {
  ...Object.fromEntries(
    [..."?hvabClnNOPQRtUVXHEFgiKLorsSTx"].map((letter) => [`-${letter}`, "flag" as const]),
  ),
  "-c": "value",
  "-d": "value",
  "-e": "value",
  "-p": "value",
  "-u": "value",
};

// A host named after `@` is looked up on the network.
function lsofStaysLocal(words: CommandWords): boolean {
  return (
    words.operands.every((operand) => !operand.startsWith("+") && !operand.includes("@")) &&
    words.options.every((word) => !/^[-+]/.test(word.value ?? ""))
  );
}

const PGREP: OptionTable = {
  "-l": "flag",
  "--list-name": "flag",
  "-a": "flag",
  "--list-full": "flag",
  "-v": "flag",
  "--inverse": "flag",
  "-w": "flag",
  "--lightweight": "flag",
  "-c": "flag",
  "--count": "flag",
  "-f": "flag",
  "--full": "flag",
  "-i": "flag",
  "--ignore-case": "flag",
  "-n": "flag",
  "--newest": "flag",
  "-o": "flag",
  "--oldest": "flag",
  "-x": "flag",
  "--exact": "flag",
  "-L": "flag",
  "--logpidfile": "flag",
  "--help": "flag",
  "-V": "flag",
  "--version": "flag",
  "-d": "value",
  "--delimiter": "value",
  "-g": "value",
  "--pgroup": "value",
  "-G": "value",
  "--group": "value",
  "-O": "value",
  "--older": "value",
  "-P": "value",
  "--parent": "value",
  "-s": "value",
  "--session": "value",
  "-t": "value",
  "--terminal": "value",
  "-u": "value",
  "--euid": "value",
  "-U": "value",
  "--uid": "value",
  "-F": "value",
  "--pidfile": "value",
  "-r": "value",
  "--runstates": "value",
  "--ns": "value",
  "--nslist": "value",
};

// Capabilities that reset or initialize the terminal (running the program its
// description names), clear it, or reprogram its keys and printer.
const TERMINAL_STATE_CAPABILITIES: ReadonlySet<string> = new Set([
  "init",
  "reset",
  "rs1",
  "rs2",
  "rs3",
  "is1",
  "is2",
  "is3",
  "iprog",
  "if",
  "rf",
  "clear",
  "flash",
  "mc0",
  "mc4",
  "mc5",
  "mc5i",
  "mc5p",
  "pfkey",
  "pfloc",
  "pfx",
  "pfxl",
  "smcup",
  "rmcup",
]);

// -S reads capability names from standard input.
const TPUT: OptionTable = { "-T": "value", "-V": "flag", "-x": "flag" };

function printsCapability(words: CommandWords): boolean {
  const [capability, ...parameters] = words.operands;
  return (
    everyValue(words, ["-T"], (term) => !term.includes("/")) &&
    (capability === undefined ||
      (/^[A-Za-z0-9]+$/.test(capability) && !TERMINAL_STATE_CAPABILITIES.has(capability))) &&
    parameters.every((parameter) => /^-?\d+$/.test(parameter))
  );
}

// -K closes sockets, -D dumps them to a file, -F reads a filter from a file and
// -N enters another network namespace.
const SS: OptionTable = {
  ...Object.fromEntries(
    [
      "-h",
      "--help",
      "-V",
      "--version",
      "-n",
      "--numeric",
      "-a",
      "--all",
      "-l",
      "--listening",
      "-o",
      "--options",
      "-e",
      "--extended",
      "-m",
      "--memory",
      "-p",
      "--processes",
      "-i",
      "--info",
      "-s",
      "--summary",
      "-4",
      "--ipv4",
      "-6",
      "--ipv6",
      "-0",
      "--packet",
      "-t",
      "--tcp",
      "-M",
      "--mptcp",
      "-S",
      "--sctp",
      "-u",
      "--udp",
      "-d",
      "--dccp",
      "-w",
      "--raw",
      "-x",
      "--unix",
      "--tipc",
      "--vsock",
      "-Z",
      "--context",
      "-z",
      "--contexts",
      "-b",
      "--bpf",
      "-E",
      "--events",
      "-H",
      "--no-header",
      "-O",
      "--oneline",
      "--tipcinfo",
      "--tos",
      "--cgroup",
      "--inet-sockopt",
    ].map((name) => [name, "flag" as const]),
  ),
  "-f": "value",
  "--family": "value",
  "-A": "value",
  "--query": "value",
  "--socket": "value",
};

const FREE: OptionTable = {
  ...Object.fromEntries(
    [
      "-b",
      "--bytes",
      "-k",
      "--kibi",
      "-m",
      "--mebi",
      "-g",
      "--gibi",
      "--tebi",
      "--pebi",
      "--kilo",
      "--mega",
      "--giga",
      "--tera",
      "--peta",
      "-h",
      "--human",
      "--si",
      "-l",
      "--lohi",
      "-L",
      "--line",
      "-t",
      "--total",
      "-v",
      "--committed",
      "-w",
      "--wide",
      "--help",
      "-V",
      "--version",
    ].map((name) => [name, "flag" as const]),
  ),
  "-s": "value",
  "--seconds": "value",
  "-c": "value",
  "--count": "value",
};

// numfmt converts the numbers it is given or reads from standard input.
const NUMFMT: OptionTable = {
  "--from": "value",
  "--to": "value",
  "--from-unit": "value",
  "--to-unit": "value",
  "--format": "value",
  "--padding": "value",
  "-d": "value",
  "--delimiter": "value",
  "--field": "value",
  "--round": "value",
  "--suffix": "value",
  "--unit-separator": "value",
  "--invalid": "value",
  "--header": "attached",
  "--grouping": "flag",
  "-z": "flag",
  "--zero-terminated": "flag",
  "--debug": "flag",
  "--help": "flag",
  "--version": "flag",
};

const DURATION = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$|^inf(?:inity)?$/;

function waitsFor(words: CommandWords): boolean {
  return words.operands.length > 0 && words.operands.every((operand) => DURATION.test(operand));
}

const INTERFACE = /^[A-Za-z][A-Za-z0-9_-]*$/;

function exactly(option: string): TableRule {
  return { options: { [option]: "flag" }, accepts: hasOneOptionOnly };
}

function hasOneOptionOnly(words: CommandWords): boolean {
  return words.options.length === 1 && hasNoOperands(words);
}

// xargs runs the command its stdin completes; only commands that print their
// arguments are proven. A reader of files would read whatever files stdin
// names, which the path check never sees. -p and -o read the terminal.
const XARGS: OptionTable = {
  "-0": "flag",
  "-t": "flag",
  "-r": "flag",
  "-x": "flag",
  "-I": "value",
  "-n": "value",
  "-P": "value",
  "-L": "value",
  "-s": "value",
  "-E": "value",
  "-d": "value",
};

const XARGS_PRINTERS: ReadonlySet<string> = new Set(["echo", "printf"]);

function runsPrinter(words: CommandWords): boolean {
  const [target] = words.operands;
  return (
    everyValue(words, ["-I"], (value) => value === "{}") &&
    everyValue(words, ["-E"], (value) => value === "EOF") &&
    everyValue(words, ["-n", "-P", "-L", "-s"], (value) => NUMBER.test(value)) &&
    everyValue(words, ["-d"], (value) => value.length === 1) &&
    (target === undefined || XARGS_PRINTERS.has(target))
  );
}

// Options naming another daemon, configuration or credentials come before the
// subcommand, where no rule reads them.
const DOCKER_PS: OptionTable = {
  "-a": "flag",
  "--all": "flag",
  "-l": "flag",
  "--latest": "flag",
  "--no-trunc": "flag",
  "-q": "flag",
  "--quiet": "flag",
  "-s": "flag",
  "--size": "flag",
  "-f": "value",
  "--filter": "value",
  "--format": "value",
  "-n": "value",
  "--last": "value",
};

const DOCKER_IMAGES: OptionTable = {
  "-a": "flag",
  "--all": "flag",
  "--digests": "flag",
  "--no-trunc": "flag",
  "-q": "flag",
  "--quiet": "flag",
  "--tree": "flag",
  "-f": "value",
  "--filter": "value",
  "--format": "value",
};

const DOCKER_LOGS: OptionTable = {
  "-f": "flag",
  "--follow": "flag",
  "-t": "flag",
  "--timestamps": "flag",
  "--details": "flag",
  "-n": "value",
  "--tail": "value",
  "--since": "value",
  "--until": "value",
};

const DOCKER_INSPECT: OptionTable = {
  "-s": "flag",
  "--size": "flag",
  "-f": "value",
  "--format": "value",
  "--type": "value",
};

const TABLE_RULES: Readonly<Record<string, TableRule>> = {
  fd: FD_RULE,
  fdfind: FD_RULE,
  man: { options: MAN, accepts: namesPagesOnly },
  help: { options: { "-d": "flag" }, accepts: namesPagesOnly },
  netstat: { options: NETSTAT, accepts: hasNoOperands },
  ps: {
    options: PS,
    accepts: (words) => words.operands.every((operand) => PS_LETTER_GROUP.test(operand)),
  },
  base64: {
    options: BASE64,
    accepts: (words) => everyValue(words, ["-b", "--break", "-w", "--wrap"], (v) => NUMBER.test(v)),
  },
  lsof: { options: LSOF, accepts: lsofStaysLocal },
  pgrep: { options: PGREP },
  tput: { options: TPUT, accepts: printsCapability },
  ss: { options: SS, accepts: hasNoOperands },
  free: { options: FREE, accepts: hasNoOperands },
  numfmt: { options: NUMFMT },
  sleep: { options: { "--help": "flag", "--version": "flag" }, accepts: waitsFor },
  history: {
    options: {},
    accepts: (words) =>
      words.operands.length <= 1 && words.operands.every((operand) => NUMBER.test(operand)),
  },
  alias: { options: {}, accepts: isBare },
  ifconfig: {
    options: {},
    accepts: (words) =>
      words.operands.length <= 1 && words.operands.every((operand) => INTERFACE.test(operand)),
  },
  "ip addr": { options: {}, accepts: isBare },
  node: { options: { "-v": "flag", "--version": "flag" }, accepts: hasOneOptionOnly },
  python: exactly("--version"),
  python3: exactly("--version"),
  xargs: { options: XARGS, leadingOptions: true, accepts: runsPrinter },
  "docker ps": { options: DOCKER_PS, accepts: hasNoOperands },
  "docker images": { options: DOCKER_IMAGES, accepts: (words) => words.operands.length <= 1 },
  "docker logs": { options: DOCKER_LOGS, accepts: (words) => words.operands.length === 1 },
  "docker inspect": { options: DOCKER_INSPECT, accepts: (words) => words.operands.length > 0 },
};

const TABLE_COMMANDS: ReadonlySet<string> = new Set(
  Object.keys(TABLE_RULES).map((name) => name.split(" ")[0] ?? name),
);

function ruleFor(command: string, args: readonly string[]) {
  const [mode = ""] = args;
  const withMode = TABLE_RULES[`${command} ${mode}`];
  if (withMode) return { rule: withMode, rest: args.slice(1) };
  const rule = TABLE_RULES[command];
  return rule ? { rule, rest: args } : undefined;
}

function tableWords(command: string, args: readonly string[]): CommandWords | undefined {
  const found = ruleFor(command, args);
  if (!found) return undefined;
  const values = tableValueOptions(found.rule.options);
  return found.rule.leadingOptions
    ? leadingOptionWords(found.rest, values)
    : optionWords(found.rest, values);
}

/** Whether a table proves commands named `command`. */
export function isTableCommand(command: string): boolean {
  return TABLE_COMMANDS.has(command);
}

// The shell expands `~` after `=` or `:` in some words, into a path the
// command line never spells.
const TILDE_AFTER_SEPARATOR = /[=:]~/;

/** Whether the command line `command <args>` is proven read-only by its table. */
export function isTableReadOnlyInvocation(command: string, args: readonly string[]): boolean {
  const found = ruleFor(command, args);
  const words = tableWords(command, args);
  if (!found || !words) return false;
  if (args.some((arg) => TILDE_AFTER_SEPARATOR.test(arg))) return false;
  const listed = (word: OptionWord) => isListedOption(word, found.rule.options);
  if (!words.options.every(listed)) return false;
  return found.rule.accepts?.(words) ?? true;
}
