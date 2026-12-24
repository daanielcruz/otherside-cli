/**
 * The options of a command that take a value. Only options that require one
 * everywhere the command exists are listed: reading a flag as taking a value
 * would hide the word after it, while reading a value as more flags or an
 * operand can only cost a prompt.
 */
export interface ValueOptions {
  /** Short letters whose value is the rest of the group or the next word. */
  short: string;
  /** Short letters whose optional value can only be glued (`-Iseconds`). */
  glued?: string;
  /** Long options whose value follows `=` or is the next word. */
  long?: readonly string[];
  /** Long names are read whole, never as an abbreviation of a listed one. */
  wholeLong?: boolean;
}

// BSD grep's -C and --context take an optional number.
const GREP_VALUES: ValueOptions = {
  short: "ABDdefm",
  long: [
    "--regexp",
    "--file",
    "--exclude",
    "--include",
    "--exclude-dir",
    "--exclude-from",
    "--max-count",
    "--after-context",
    "--before-context",
    "--label",
    "--binary-files",
    "--devices",
    "--directories",
    "--group-separator",
  ],
};

const VALUE_OPTIONS: Readonly<Record<string, ValueOptions>> = {
  egrep: GREP_VALUES,
  fgrep: GREP_VALUES,
  file: {
    short: "eFfmP",
    long: ["--exclude", "--separator", "--files-from", "--magic-file", "--parameter"],
  },
  // BSD find names a starting point with `-f path` among its leading options.
  find: { short: "f" },
  grep: GREP_VALUES,
  hostname: { short: "F", long: ["--file"] },
  jq: {
    short: "fL",
    long: [
      "--from-file",
      "--library-path",
      "--indent",
      "--arg",
      "--argjson",
      "--rawfile",
      "--slurpfile",
    ],
  },
  // BSD and GNU ls give -D, -I, -T and -w different meanings.
  ls: {
    short: "",
    long: [
      "--hide",
      "--ignore",
      "--tabsize",
      "--width",
      "--block-size",
      "--format",
      "--sort",
      "--time",
      "--time-style",
      "--quoting-style",
      "--indicator-style",
    ],
  },
  rg: {
    short: "ABCEMTdefgjmrt",
    long: [
      "--regexp",
      "--file",
      "--type",
      "--type-not",
      "--type-add",
      "--type-clear",
      "--glob",
      "--iglob",
      "--max-count",
      "--max-depth",
      "--max-columns",
      "--max-filesize",
      "--replace",
      "--after-context",
      "--before-context",
      "--context",
      "--context-separator",
      "--field-match-separator",
      "--field-context-separator",
      "--path-separator",
      "--ignore-file",
      "--encoding",
      "--threads",
      "--sort",
      "--sortr",
      "--colors",
      "--engine",
      "--pre",
      "--pre-glob",
      "--hostname-bin",
      "--dfa-size-limit",
      "--regex-size-limit",
      "--hyperlink-format",
    ],
  },
  tree: {
    short: "HILPTo",
    long: [
      "--gitfile",
      "--infofile",
      "--hintro",
      "--houtro",
      "--charset",
      "--filelimit",
      "--timefmt",
      "--sort",
      "--scheme",
      "--authority",
    ],
  },
};

const NO_VALUES: ValueOptions = { short: "" };

// GNU tools take any unambiguous prefix of a long option (`--outp` for
// `--output`), so a prefix is read as the option it may stand for.
export function isLongOption(token: string, option: string): boolean {
  const name = token.split("=")[0] ?? token;
  return name.length > 2 && name.startsWith("--") && option.startsWith(name);
}

/** One option a command receives: `-x` for a short letter, the long name as typed. */
export interface OptionWord {
  name: string;
  value: string | undefined;
  /** A long name that is exactly one of the command's value options, not a prefix. */
  exact?: boolean;
  /** The value is written in the option's own word: after `=` or glued to its letter. */
  joined?: boolean;
}

/** A command's arguments split into the options it reads and its operands. */
export interface CommandWords {
  options: OptionWord[];
  operands: string[];
}

function shortGroup(token: string, next: string | undefined, values: ValueOptions) {
  const options: OptionWord[] = [];
  for (let at = 1; at < token.length; at++) {
    const letter = token[at] ?? "";
    const rest = token.slice(at + 1);
    if (values.short.includes(letter)) {
      const glued = rest.length > 0;
      options.push({ name: `-${letter}`, value: glued ? rest : next, joined: glued });
      return { options, usedNext: !glued };
    }
    if (values.glued?.includes(letter)) {
      options.push({ name: `-${letter}`, value: rest || undefined, joined: rest.length > 0 });
      return { options, usedNext: false };
    }
    options.push({ name: `-${letter}`, value: undefined });
  }
  return { options, usedNext: false };
}

/**
 * The options and operands `command` receives from `args`, read the way its
 * option parser reads them: a short-option group sets each letter until one
 * that takes a value, whose value is the rest of the group or the next word;
 * a long option's value follows `=`, or is the next word when it takes one;
 * everything after `--`, and a lone `-`, is an operand.
 */
export function commandWords(command: string, args: readonly string[]): CommandWords {
  return optionWords(args, VALUE_OPTIONS[command] ?? NO_VALUES);
}

/** The options and operands `args` hold under the value options `values`. */
export function optionWords(args: readonly string[], values: ValueOptions): CommandWords {
  const words: CommandWords = { options: [], operands: [] };
  for (let at = 0; at < args.length; at++) {
    const token = args[at] ?? "";
    if (token === "--") {
      words.operands.push(...args.slice(at + 1));
      break;
    }
    if (isOperand(token)) {
      words.operands.push(token);
      continue;
    }
    const read = optionAt(args, at, values);
    words.options.push(...read.options);
    if (read.usedNext) at++;
  }
  return words;
}

/**
 * The options and operands `args` hold for a command that stops reading options
 * at its first operand: every word from that operand on is an operand.
 */
export function leadingOptionWords(args: readonly string[], values: ValueOptions): CommandWords {
  const options: OptionWord[] = [];
  for (let at = 0; at < args.length; at++) {
    const token = args[at] ?? "";
    if (token === "--") return { options, operands: args.slice(at + 1) };
    if (isOperand(token)) return { options, operands: args.slice(at) };
    const read = optionAt(args, at, values);
    options.push(...read.options);
    if (read.usedNext) at++;
  }
  return { options, operands: [] };
}

function isOperand(token: string): boolean {
  return token === "-" || !token.startsWith("-");
}

function optionAt(args: readonly string[], at: number, values: ValueOptions) {
  const token = args[at] ?? "";
  if (!token.startsWith("--")) return shortGroup(token, args[at + 1], values);
  const equals = token.indexOf("=");
  const name = equals < 0 ? token : token.slice(0, equals);
  const exact = values.long?.includes(name) ?? false;
  const takesValue = values.wholeLong
    ? exact
    : values.long?.some((option) => isLongOption(name, option));
  if (equals >= 0) {
    const value = token.slice(equals + 1);
    return { options: [{ name, value, exact, joined: true }], usedNext: false };
  }
  if (takesValue) return { options: [{ name, value: args[at + 1], exact }], usedNext: true };
  return { options: [{ name, value: undefined }], usedNext: false };
}

/**
 * How an option takes its value: `flag` takes none; `attached` takes one only
 * after `=` or glued to a short letter; `value` takes one after `=`, glued, or
 * as the next word. An option is read as taking the next word only where the
 * command always does, so no word it reads as an option is skipped as a value.
 */
export type OptionValue = "flag" | "attached" | "value";

/** Every option a proof accepts for a command, by the name it is typed with. */
export type OptionTable = Readonly<Record<string, OptionValue>>;

function namesOf(options: OptionTable, kind: OptionValue, long: boolean): string[] {
  return Object.entries(options)
    .filter(([name, value]) => value === kind && name.startsWith("--") === long)
    .map(([name]) => name);
}

function letters(names: readonly string[]): string {
  return names.map((name) => name.slice(1)).join("");
}

/** How `options` take their values, with long names read whole. */
export function tableValueOptions(options: OptionTable): ValueOptions {
  return {
    short: letters(namesOf(options, "value", false)),
    glued: letters(namesOf(options, "attached", false)),
    long: namesOf(options, "value", true),
    wholeLong: true,
  };
}

/** Whether `options` hold `word` by its exact name, with a value only where it takes one. */
export function isListedOption(word: OptionWord, options: OptionTable): boolean {
  const kind = options[word.name];
  if (kind === undefined) return false;
  return kind !== "flag" || word.value === undefined;
}

/** Whether `word` is one of the `long` options or a short letter of `short`. */
function isOption(word: OptionWord, long: readonly string[], short = ""): boolean {
  if (word.exact) return long.includes(word.name);
  if (word.name.startsWith("--")) return long.some((option) => isLongOption(word.name, option));
  return short.includes(word.name.slice(1));
}

/** Whether `command` receives any of the `long` options or a short letter of `short`. */
export function hasOption(
  command: string,
  args: readonly string[],
  long: readonly string[],
  short = "",
): boolean {
  return commandWords(command, args).options.some((word) => isOption(word, long, short));
}
