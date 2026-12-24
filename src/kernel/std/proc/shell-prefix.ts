import { stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedShell } from "@/kernel/std/proc/process-groups/spawn.ts";
import { bashCommand } from "@/kernel/std/proc/shell.ts";
import { truncateBytesAnnotated } from "@/kernel/std/text/text.ts";

const BLOCK_PATTERN = /```!\s*\n?([\s\S]*?)\n?```/g;
const INLINE_PATTERN = /(?<=^|\s)!`([^`]+)`/gm;

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 65_536;

/**
 * A text cut at its shell commands: the prose around them, and each command
 * found where the text marks one. A command's `env` carries values it reads
 * as variables, so they reach it without ever being read as shell syntax.
 */
export type PromptSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "command";
      readonly command: string;
      readonly env?: Readonly<Record<string, string>>;
    };

/** Whether a text runs shell commands when expanded (a ```! block or an inline !`cmd`). */
export function hasShellPrefix(text: string): boolean {
  return splitShellCommands(text).some((segment) => segment.kind === "command");
}

/** The text cut at the commands it marks; a marker inside a block is part of that block. */
export function splitShellCommands(text: string): PromptSegment[] {
  const blocks = [...text.matchAll(BLOCK_PATTERN)];
  const insideBlock = (index: number): boolean =>
    blocks.some((block) => index >= block.index && index < block.index + block[0].length);
  const inline = text.includes("!`")
    ? [...text.matchAll(INLINE_PATTERN)].filter((match) => !insideBlock(match.index))
    : [];
  const commands = [...blocks, ...inline].sort((a, b) => a.index - b.index);

  const segments: PromptSegment[] = [];
  let cursor = 0;
  for (const match of commands) {
    if (match.index > cursor)
      segments.push({ kind: "text", text: text.slice(cursor, match.index) });
    segments.push({ kind: "command", command: match[1]?.trim() ?? "" });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}

export interface ShellPrefixOptions {
  cwd?: string;
  timeoutMs?: number;
}

export function expandShellPrefix(text: string, options: ShellPrefixOptions = {}): Promise<string> {
  return runShellCommands(splitShellCommands(text), options);
}

/**
 * Each command replaced by its output, and the prose kept as it is: nothing in
 * the prose or in an output is looked at again for commands.
 */
export async function runShellCommands(
  segments: readonly PromptSegment[],
  options: ShellPrefixOptions = {},
): Promise<string> {
  const parts = await Promise.all(
    segments.map((segment) => {
      if (segment.kind === "text") return segment.text;
      if (segment.command.length === 0) return "";
      return runCommand(segment.command, { ...options, env: segment.env });
    }),
  );
  return parts.join("");
}

interface CommandOptions extends ShellPrefixOptions {
  env?: Readonly<Record<string, string>> | undefined;
}

async function runCommand(command: string, options: CommandOptions): Promise<string> {
  const timeout = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  try {
    const proc = spawnOwnedShell(command, (script) => bashCommand(script), {
      cwd: options.cwd ?? process.cwd(),
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const timeoutId = setTimeout(() => void stopProcessGroup(proc.pid), timeout);
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    clearTimeout(timeoutId);
    return truncateBytesAnnotated(stdout || stderr, MAX_OUTPUT_BYTES);
  } catch (err) {
    return `(shell-prefix error: ${err instanceof Error ? err.message : String(err)})`;
  }
}
