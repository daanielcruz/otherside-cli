// `!` bash input mode: prompt-side prefix encoding, the detached `!&` start, and
// the wire shape of the follow-up model turn.
//
// A bash-mode submission travels as `!command` (the prefix is also the storage
// form in prompt history). The dispatch layer runs the command locally, echoes
// it to the transcript, and then runs a FULL model turn whose user message
// carries two text blocks:
//
//   <bash-input>command</bash-input>\n
//   <bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>
//
// stdout/stderr are XML-escaped on the wire; the command itself is not.
//
// A `!&` command, and a `!` command moved to the background or stopped by the
// user, starts no turn: the same wrapped blocks join the conversation as meta
// messages that the model reads on its next turn.

import { escapeXml } from "@/engine/background/tasks/notification.ts";
import { spawnUserDetachedShell } from "@/kernel/std/proc/process-groups/spawn.ts";
import { shellCommand } from "@/kernel/std/proc/shell.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { ContentBlock, ToolResultMeta } from "@/kernel/std/types/message.ts";

export const BASH_MODE_PREFIX = "!";
// After the mode prefix: the command keeps running when the session ends.
export const DETACHED_COMMAND_MARK = "&";

export type PromptInputMode = "prompt" | "bash";

export function promptInputModeOf(text: string): PromptInputMode {
  return text.startsWith(BASH_MODE_PREFIX) ? "bash" : "prompt";
}

// The command body of a bash-mode submission ("!ls -la" → "ls -la").
// Non-bash text passes through unchanged.
export function stripBashPrefix(text: string): string {
  return promptInputModeOf(text) === "bash" ? text.slice(BASH_MODE_PREFIX.length) : text;
}

export function withPromptMode(text: string, mode: PromptInputMode): string {
  return mode === "bash" ? BASH_MODE_PREFIX + text : text;
}

export interface BashInputRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** A `!&` command: the body of a bash-mode submission with the detach mark removed, or null. */
export function detachedCommandOf(command: string): string | null {
  if (!command.startsWith(DETACHED_COMMAND_MARK)) return null;
  const body = command.slice(DETACHED_COMMAND_MARK.length).trim();
  return body.length > 0 ? body : null;
}

export function commandFailureText(err: unknown): string {
  return `Command failed: ${err instanceof Error ? err.message : String(err)}`;
}

// `!& <command>`: the user's explicit opt-out from session ownership. It is
// started and left running; the session never waits on it or stops it.
export function startDetachedCommand(command: string, cwd: string = getTrackedCwd()): BashInputRun {
  try {
    const pid = spawnUserDetachedShell(command, (script) => shellCommand(script), cwd);
    return {
      stdout: `Started in the background (pid ${pid}); it keeps running after this session ends.`,
      stderr: "",
      exitCode: 0,
    };
  } catch (err) {
    return { stdout: "", stderr: commandFailureText(err), exitCode: 1 };
  }
}

// The two user-message text blocks of the follow-up model turn.
export function bashTurnBlocks(command: string, run: BashInputRun): ContentBlock[] {
  return [
    { type: "text", text: `<bash-input>${command}</bash-input>\n` },
    {
      type: "text",
      text: `<bash-stdout>${escapeXml(run.stdout)}</bash-stdout><bash-stderr>${escapeXml(run.stderr)}</bash-stderr>`,
    },
  ];
}

// Flat form of the same turn, used as the persisted user-record content so a
// resumed session can rebuild the transcript echo via parseBashTurnText.
export function bashTurnText(command: string, run: BashInputRun): string {
  return bashTurnBlocks(command, run)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

export interface BashTurnParts {
  command: string;
  stdout: string;
  stderr: string;
}

function unescapeXml(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

// Recognize a persisted bash-mode user record. Returns null for any other
// user-message content.
export function parseBashTurnText(text: string): BashTurnParts | null {
  const command = text.match(/^<bash-input>([\s\S]*?)<\/bash-input>/)?.[1];
  if (command === undefined) return null;
  const stdout = text.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/)?.[1] ?? "";
  const stderr = text.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/)?.[1] ?? "";
  return { command, stdout: unescapeXml(stdout), stderr: unescapeXml(stderr) };
}

// resultMeta for the transcript echo: the payload-driven tool gutter renders
// the command output from this, exactly like a Bash tool result.
export function bashRunResultMeta(run: BashInputRun): ToolResultMeta {
  return {
    kind: "bash",
    status: "completed",
    exit_code: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
  };
}
