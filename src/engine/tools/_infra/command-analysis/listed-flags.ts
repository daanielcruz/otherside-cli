/**
 * How a listed flag takes its value: `none` takes none; `number` and `string`
 * take one after `=` or as the next word, a number being digits only.
 */
export type ListedFlagValue = "none" | "number" | "string";

/** The flags a command may receive, each spelled whole. */
export interface ListedFlags {
  flags: Readonly<Record<string, ListedFlagValue>>;
  /** A count may be glued to its letter (`-A3`). */
  gluedCounts?: boolean;
}

const FLAG = /^-[a-zA-Z0-9_-]/;

function isFlag(token: string): boolean {
  return token.length > 1 && FLAG.test(token);
}

function isGluedCount(name: string, listed: ListedFlags): boolean {
  if (!listed.gluedCounts || name.startsWith("--") || name.length <= 2) return false;
  const kind = listed.flags[name.slice(0, 2)];
  return kind !== undefined && kind !== "none" && /^\d+$/.test(name.slice(2));
}

function isGroupOfPlainFlags(name: string, listed: ListedFlags): boolean {
  if (name.startsWith("--") || name.length <= 2) return false;
  return [...name.slice(1)].every((letter) => listed.flags[`-${letter}`] === "none");
}

/**
 * The operands of `args` when every flag in them is listed and spelled the
 * strict way, or undefined otherwise: no abbreviation, a group only of letters
 * that take no value, a value only after `=` or as the next word (glued only as
 * a count where allowed), a number of digits, and a string never starting with
 * `-`.
 */
export function listedFlagOperands(
  args: readonly string[],
  listed: ListedFlags,
): string[] | undefined {
  const operands: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const token = args[at] ?? "";
    if (token === "--") return [...operands, ...args.slice(at + 1)];
    if (!isFlag(token)) {
      operands.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = equals < 0 ? token : token.slice(0, equals);
    const kind = listed.flags[name];
    if (kind === undefined) {
      if (equals < 0 && (isGluedCount(name, listed) || isGroupOfPlainFlags(name, listed))) continue;
      return undefined;
    }
    if (kind === "none") {
      if (equals >= 0) return undefined;
      continue;
    }
    let value = token.slice(equals + 1);
    if (equals < 0) {
      const next = args[at + 1];
      if (next === undefined || isFlag(next)) return undefined;
      value = next;
      at++;
    }
    if (kind === "string" && value.startsWith("-")) return undefined;
    if (kind === "number" && !/^\d+$/.test(value)) return undefined;
  }
  return operands;
}

/** Whether every flag in `args` is listed and spelled the strict way. */
export function hasOnlyListedFlags(args: readonly string[], listed: ListedFlags): boolean {
  return listedFlagOperands(args, listed) !== undefined;
}
