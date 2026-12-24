/**
 * How the arguments typed after a command land in its instructions. Every way a
 * skill or command runs — typed, or invoked by the model — fills its words here.
 *
 * - `$ARGUMENTS` is the whole argument string.
 * - `$ARGUMENTS[N]` and `$N` are the Nth argument, counted from 0; quotes group words.
 * - `$name` is the argument at the position `name` holds in the `arguments` frontmatter.
 * - A backslash keeps a placeholder literal: `\$ARGUMENTS`, `\$1`, `\$name`.
 * - Words with no placeholder to fill are appended, so they are never dropped.
 * - Placeholders fill the same way inside the shell commands the instructions
 *   mark, but there a value never becomes part of the command text: the
 *   placeholder turns into a variable reference and the value is passed in the
 *   environment. A command that evaluates that variable as code (`eval`, a
 *   nested shell, arithmetic) runs it, as any script would, which is why every
 *   skill with shell commands asks permission first. A placeholder inside
 *   single quotes stays a literal reference: splicing a value into quoted text
 *   would hand it to whatever reads that text (`bash -c '…'`, awk) as code.
 */

import type { PromptSegment } from "@/kernel/std/proc/shell-prefix.ts";

/** A value a shell command reads is handed to it in a variable named with this and its order. */
const ARGUMENT_VARIABLE_PREFIX = "OTHERSIDE_ARGUMENT_";

const NAMED_ARGUMENT_PATTERN = /^[\w-]+$/;
const NUMERIC_PATTERN = /^\d+$/;

/** The names an `arguments` frontmatter field gives to positions: a list or space-separated words. */
export function parseArgumentNames(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const listed = raw.trim().replace(/^\[|\]$/g, "");
  return listed
    .split(/[\s,]+/)
    .map((word) => word.replace(/^-$/, "").replace(/^["']|["']$/g, ""))
    .filter((name) => NAMED_ARGUMENT_PATTERN.test(name) && !NUMERIC_PATTERN.test(name));
}

/** The argument string split into words, with quoted runs kept together. */
export function splitArguments(args: string): string[] {
  if (args.trim().length === 0) return [];
  return splitQuoted(args) ?? args.split(/\s+/).filter(Boolean);
}

/** The instructions with every argument placeholder filled from `args`. */
export function substituteArguments(
  body: string,
  args: string,
  argumentNames: readonly string[] = [],
): string {
  return substituteArgumentsAroundCommands([{ kind: "text", text: body }], args, argumentNames)
    .map((segment) => (segment.kind === "text" ? segment.text : ""))
    .join("");
}

/**
 * The same filling for instructions already cut at their shell commands. The
 * cut is made before any value is in place, so a value can never open, close or
 * become a command; inside a command a value is passed as an environment
 * variable and never becomes part of the command text.
 */
export function substituteArgumentsAroundCommands(
  segments: readonly PromptSegment[],
  args: string,
  argumentNames: readonly string[] = [],
): PromptSegment[] {
  const values = { args, words: splitArguments(args), argumentNames };
  let substituted = false;
  const filled = segments.map((segment): PromptSegment => {
    if (segment.kind === "text") {
      const result = fillPlaceholders(segment.text, values, (value) => value);
      substituted ||= result.substituted;
      return { kind: "text", text: result.text };
    }
    const env: Record<string, string> = { ...segment.env };
    const asVariable = (value: string): string => {
      const name = `${ARGUMENT_VARIABLE_PREFIX}${Object.keys(env).length}`;
      env[name] = value;
      return `\${${name}}`;
    };
    const result = fillPlaceholders(segment.command, values, asVariable);
    substituted ||= result.substituted;
    return Object.keys(env).length > 0
      ? { kind: "command", command: result.text, env }
      : { kind: "command", command: result.text };
  });
  if (!substituted && args.length > 0) {
    filled.push({ kind: "text", text: `\n\nARGUMENTS: ${args}` });
  }
  return filled;
}

interface ArgumentValues {
  readonly args: string;
  readonly words: readonly string[];
  readonly argumentNames: readonly string[];
}

/**
 * `text` with its placeholders replaced by what `write` makes of each value,
 * in one pass: a name from the frontmatter first, then `$ARGUMENTS[N]`, `$N`
 * and `$ARGUMENTS`. What a value holds is never read for placeholders.
 */
function fillPlaceholders(
  text: string,
  values: ArgumentValues,
  write: (value: string) => string,
): { text: string; substituted: boolean } {
  const positionOf = new Map<string, number>();
  values.argumentNames.forEach((name, position) => {
    if (!positionOf.has(name)) positionOf.set(name, position);
  });
  let substituted = false;
  let filled = "";
  let cursor = 0;
  for (const match of text.matchAll(placeholderPattern([...positionOf.keys()]))) {
    filled += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    if (match[0].startsWith("\\")) {
      filled += "$";
      continue;
    }
    const value = placeholderValue(match.groups ?? {}, values, positionOf);
    if (value === undefined) {
      filled += match[0];
      continue;
    }
    substituted = true;
    filled += write(value);
  }
  return { text: filled + text.slice(cursor), substituted };
}

/** What a matched placeholder stands for; undefined for a position past the last word. */
function placeholderValue(
  { name, indexed, shorthand }: Record<string, string | undefined>,
  { args, words }: ArgumentValues,
  positionOf: ReadonlyMap<string, number>,
): string | undefined {
  if (name !== undefined) return words[positionOf.get(name) ?? -1] ?? "";
  const index = indexed ?? shorthand;
  return index === undefined ? args : words[Number(index)];
}

/**
 * Every placeholder, and a `\$` that keeps one literal (consumed as a `$`). A
 * name is never claimed by a shorter one it starts with: what follows a name
 * cannot continue a word or open an index.
 */
function placeholderPattern(names: readonly string[]): RegExp {
  const named = names.map((name) => `${name}(?![\\[\\w])`);
  const escapable = ["\\d", "ARGUMENTS", ...named].join("|");
  const fillable = [
    ...(names.length > 0 ? [`(?<name>${names.join("|")})(?![\\[\\w])`] : []),
    "ARGUMENTS\\[(?<indexed>\\d+)\\]",
    "(?<shorthand>\\d+)(?!\\w)",
    "ARGUMENTS",
  ].join("|");
  return new RegExp(`(?<!\\\\)\\\\\\$(?=${escapable})|\\$(?:${fillable})`, "g");
}

/** Shell-style word splitting; null when a quote is left open. */
function splitQuoted(args: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < args.length; index++) {
    const char = args[index] ?? "";
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && (args[index + 1] === '"' || args[index + 1] === "\\")) {
        word += args[index + 1];
        index++;
      } else word += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      continue;
    }
    inWord = true;
    if (char === "'" || char === '"') quote = char;
    else if (char === "\\" && index + 1 < args.length) {
      word += args[index + 1];
      index++;
    } else word += char;
  }
  if (quote !== null) return null;
  if (inWord) words.push(word);
  return words;
}
