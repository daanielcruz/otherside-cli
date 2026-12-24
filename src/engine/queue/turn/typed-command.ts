// A `!` command typed in the prompt runs as the model's own Bash call: the same
// progress, the same move to the background by the user's key or at its
// timeout, the same timeout rule.

import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import {
  type BashInputRun,
  bashRunResultMeta,
  commandFailureText,
} from "@/engine/queue/turn/bash-input.ts";
import { backgroundShellsDisabled } from "@/engine/tools/builtins/background.ts";
import { runForegroundBash } from "@/engine/tools/builtins/bash.ts";
import type { BackgroundController } from "@/kernel/std/types/events.ts";
import {
  type ToolResult,
  type ToolResultMeta,
  toolResultText,
} from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/** How a `!` command's run ended, which decides whether a reply follows it. */
export type TypedCommandOutcome = "finished" | "backgrounded" | "interrupted";

export interface TypedCommandRun {
  outcome: TypedCommandOutcome;
  run: BashInputRun;
  /** The command's result as the Bash tool reports it, for its transcript row. */
  resultMeta: ToolResultMeta;
}

export interface TypedCommandHooks {
  /** The id the user's background key and interrupt know the running command by. */
  callId: string;
  onProgress: (text: string) => void;
  /** Told the moment the user stops the command, before it has wound down. */
  onInterrupt: () => void;
}

/**
 * Runs a `!` command. Never throws: a failure to start comes back as stderr, so
 * the wire turn and the transcript echo always have something to carry.
 */
export async function runTypedCommand(
  command: string,
  ctx: RequestContext,
  hooks: TypedCommandHooks,
): Promise<TypedCommandRun> {
  const abortController = new AbortController();
  const startedAt = Date.now();
  let moved = false;
  let move: () => void = () => {};
  const controller: BackgroundController = {
    signal: () => {
      if (moved) return;
      moved = true;
      move();
    },
    isBackgrounded: () => moved,
    canMoveNow: () =>
      !backgroundShellsDisabled() && backgroundControllers.pastProgressThreshold(startedAt),
    abort: () => {
      if (abortController.signal.aborted) return;
      abortController.abort();
      hooks.onInterrupt();
    },
    signaled: new Promise<void>((resolve) => {
      move = resolve;
    }),
  };
  const release = backgroundControllers.register(hooks.callId, controller);
  try {
    const result = await runForegroundBash(
      { id: hooks.callId, name: "Bash", input: { command, dangerouslyDisableSandbox: true } },
      {
        ...ctx,
        abortSignal: abortController.signal,
        backgroundController: controller,
        progressSink: (progress) => {
          if (progress.kind === "text") hooks.onProgress(progress.text);
        },
      },
    );
    return typedCommandRun(result, abortController.signal.aborted);
  } catch (err) {
    const run = { stdout: "", stderr: commandFailureText(err), exitCode: 1 };
    return {
      outcome: abortController.signal.aborted ? "interrupted" : "finished",
      run,
      resultMeta: bashRunResultMeta(run),
    };
  } finally {
    release();
  }
}

// A moved command's output, for now, is what the model is told of it: where it
// runs and where its output goes.
function typedCommandRun(result: ToolResult, interrupted: boolean): TypedCommandRun {
  const meta = result.meta;
  if (meta?.kind === "bash" && meta.status === "background") {
    return {
      outcome: "backgrounded",
      run: { stdout: toolResultText(result.content), stderr: "", exitCode: 0 },
      resultMeta: meta,
    };
  }
  const run =
    meta?.kind === "bash"
      ? { stdout: meta.stdout ?? "", stderr: meta.stderr ?? "", exitCode: meta.exit_code ?? 0 }
      : { stdout: toolResultText(result.content), stderr: "", exitCode: 0 };
  return {
    outcome: interrupted ? "interrupted" : "finished",
    run,
    resultMeta: meta ?? bashRunResultMeta(run),
  };
}
