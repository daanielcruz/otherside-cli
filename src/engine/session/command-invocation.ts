/**
 * A command invocation is the slash line the user ran, carried to the model as
 * tags: the command's name, its arguments, and for a local command the name
 * once more as its message. Every producer writes those tags here and every
 * transcript surface reads them back here, so each one shows the invocation as
 * the line the user typed, `/name args`, and never as the tags themselves.
 */

const NAME_OPEN = "<command-name>";
const NAME_CLOSE = "</command-name>";
const MESSAGE_OPEN = "<command-message>";
const MESSAGE_CLOSE = "</command-message>";
const ARGS_OPEN = "<command-args>";
const ARGS_CLOSE = "</command-args>";

const TAG_PAIRS = [
  [NAME_OPEN, NAME_CLOSE],
  [MESSAGE_OPEN, MESSAGE_CLOSE],
  [ARGS_OPEN, ARGS_CLOSE],
] as const;

/** Lines after the first in a local command's echo carry this indent. */
const LOCAL_ECHO_INDENT = "\n            ";

export interface CommandInvocation {
  /** The command's name without its slash, e.g. `dream` or `plugin:ship`. */
  readonly name: string;
  /** What the user typed after the name; empty when nothing was. */
  readonly args: string;
}

/** The line the user typed to run the command. */
export function slashCommandLine(invocation: CommandInvocation): string {
  const line = `/${bareName(invocation.name)}`;
  return invocation.args.length > 0 ? `${line} ${invocation.args}` : line;
}

/**
 * What precedes a command's instructions when the model loads them: the name,
 * then the arguments when there are any.
 */
export function commandInvocationHeader(invocation: CommandInvocation): string {
  const name = `${NAME_OPEN}${bareName(invocation.name)}${NAME_CLOSE}\n`;
  return invocation.args.length > 0 ? `${name}${ARGS_OPEN}${invocation.args}${ARGS_CLOSE}\n` : name;
}

/**
 * The opening message of a command running as its own agent. Its instructions
 * are already that agent's own, so the message names the command and hands
 * over the arguments, or asks for a plain run when there are none.
 */
export function commandForkPrompt(invocation: CommandInvocation): string {
  const header = commandInvocationHeader(invocation);
  if (invocation.args.length > 0) return header.slice(0, -1);
  return `${header}${plainRunLine(invocation.name)}`;
}

/** The record a local command leaves in the conversation for the model. */
export function localCommandEcho(invocation: CommandInvocation): string {
  const name = bareName(invocation.name);
  return `${NAME_OPEN}/${name}${NAME_CLOSE}${LOCAL_ECHO_INDENT}${MESSAGE_OPEN}${name}${MESSAGE_CLOSE}${LOCAL_ECHO_INDENT}${ARGS_OPEN}${invocation.args}${ARGS_CLOSE}`;
}

interface TagRun {
  readonly start: number;
  readonly end: number;
  readonly tags: ReadonlyMap<string, string>;
}

/**
 * Reads the first run of invocation tags in the text, in whatever order they
 * come and whatever whitespace separates them. Null when the text has no run
 * or the run names no command.
 */
function readTagRun(text: string): TagRun | null {
  const first = Math.min(
    ...TAG_PAIRS.map(([open]) => text.indexOf(open)).filter((index) => index !== -1),
  );
  if (!Number.isFinite(first)) return null;
  const tags = new Map<string, string>();
  let cursor = first;
  let end = first;
  while (cursor < text.length) {
    const pair = TAG_PAIRS.find(([open]) => text.startsWith(open, cursor));
    if (pair === undefined || tags.has(pair[0])) break;
    const [open, close] = pair;
    const closeAt = text.indexOf(close, cursor + open.length);
    if (closeAt === -1) break;
    tags.set(open, text.slice(cursor + open.length, closeAt));
    end = closeAt + close.length;
    cursor = end;
    while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
  }
  const rawName = tags.get(NAME_OPEN)?.trim();
  if (rawName === undefined) return null;
  const name = bareName(rawName);
  if (name.length === 0 || /[\s<>]/.test(name)) return null;
  return { start: first, end, tags };
}

/**
 * The command a message invokes when the whole message is that invocation:
 * the tags open it, and anything after them is the command's own words for
 * the model. A command agent's opening message that predates its arguments
 * tag carries the arguments as that trailing text.
 */
export function readCommandInvocation(text: string): CommandInvocation | null {
  const run = readTagRun(text);
  if (run === null || text.slice(0, run.start).trim().length > 0) return null;
  const name = bareName(run.tags.get(NAME_OPEN)?.trim() ?? "");
  const tagged = run.tags.get(ARGS_OPEN);
  if (tagged !== undefined) return { name, args: tagged.trim() };
  const trailing = text.slice(run.end).trim();
  return { name, args: trailing === plainRunLine(name) ? "" : trailing };
}

/**
 * A local command's echo as {@link localCommandEcho} writes it: the slashed
 * name first, the same name as its message, its arguments, and nothing else.
 */
export function readLocalCommandEcho(text: string): CommandInvocation | null {
  if (!text.startsWith(`${NAME_OPEN}/`)) return null;
  const run = readTagRun(text);
  if (run === null || run.end !== text.length) return null;
  const name = bareName(run.tags.get(NAME_OPEN) ?? "");
  if (/[\s/]/.test(name)) return null;
  const args = run.tags.get(ARGS_OPEN);
  if (run.tags.get(MESSAGE_OPEN) !== name || args === undefined) return null;
  return { name, args };
}

/**
 * Text with its invocation tags turned into the slash line they stand for,
 * the words around them kept.
 */
export function withSlashCommandLine(text: string): string {
  const run = readTagRun(text);
  if (run === null) return text;
  const name = bareName(run.tags.get(NAME_OPEN)?.trim() ?? "");
  const line = slashCommandLine({ name, args: run.tags.get(ARGS_OPEN)?.trim() ?? "" });
  return `${text.slice(0, run.start)}${line}${text.slice(run.end)}`;
}

function bareName(name: string): string {
  return name.startsWith("/") ? name.slice(1) : name;
}

function plainRunLine(name: string): string {
  return `Run the ${bareName(name)} skill.`;
}
