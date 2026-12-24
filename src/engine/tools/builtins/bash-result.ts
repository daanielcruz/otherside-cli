import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import { annotateStderrWithSandboxDenials, cleanupAfterCommand } from "@/engine/sandbox/manager.ts";
import {
  classifyCommandOutcome,
  isSilentCommand,
} from "@/engine/tools/_infra/command-analysis/commands.ts";
import { buildGhRateLimitReminderIfDue } from "@/engine/tools/_infra/command-analysis/gh-rate-limit.ts";
import {
  loadInlineRead,
  outputShowsRead,
  parseEmbeddedReadCommands,
} from "@/engine/tools/_infra/command-analysis/inline-read-prefetch.ts";
import {
  buildSedEditDiff,
  type SedEditDiff,
} from "@/engine/tools/_infra/command-analysis/sed-edit.ts";
import { maybeBuildStaleReadHint } from "@/engine/tools/_infra/command-analysis/stale-read.ts";
import {
  persistLargeToolResult,
  shouldPersist,
} from "@/engine/tools/_infra/tool-results/persist.ts";
import { boundedStreamText } from "@/engine/tools/builtins/auto-bg.ts";
import type { BackgroundShell } from "@/engine/tools/builtins/background.ts";
import {
  appendShellResetMessage,
  cleanupCwdFile,
  isWithinAllowedWorkingDir,
  maintainProjectWorkingDir,
  resolveTrackedCwd,
} from "@/engine/tools/builtins/cwd.ts";
import type { ForegroundResult } from "@/engine/tools/builtins/foreground.ts";
import {
  appendExitCodeNote,
  bashOutputCap,
  capHeadCombined,
  mergeStdoutStderr,
} from "@/engine/tools/builtins/output.ts";
import {
  readScopeKey,
  readSetContains,
  readSetEntries,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import { countNonEmptyLines, isReadOrSearchCommand } from "@/engine/tools/builtins/safety.ts";
import { persistImageBlocks } from "@/kernel/mcp/client/output/persist.ts";
import { pathFromShell } from "@/kernel/std/fs/shell-path.ts";
import { parseImageDataUri } from "@/kernel/std/image-data-uri.ts";
import { setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { type ToolResult, toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { recordFileMutationResult } from "@/kernel/storage/file-history.ts";

export function resolveCommandPath(filePath: string, cwd: string): string {
  return resolve(cwd, pathFromShell(filePath));
}

export function readTextFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

interface PrimeInlineReadInput {
  scope: string;
  command: string;
  exitCode: number;
  signal: AbortSignal | undefined;
  cwd: string;
  /** What the model was shown of stdout; unset when the output was cut or set aside. */
  shownOutput: string | undefined;
}

async function primeInlineReadCache(input: PrimeInlineReadInput): Promise<void> {
  const { scope, command, exitCode, signal, cwd, shownOutput } = input;
  for (const plan of parseEmbeddedReadCommands(command)) {
    if (plan.onlyOnSuccess === true && exitCode !== 0) continue;
    const absolutePath = resolveCommandPath(plan.filePath, cwd);
    if (readSetContains(scope, absolutePath)) continue;
    const loaded = await loadInlineRead(absolutePath, plan, signal);
    if (loaded === null) continue;
    const notInContext = plan.notInContext === true || shownOutput === undefined;
    if (!notInContext && !outputShowsRead(shownOutput, loaded.content, plan.numbered === true)) {
      continue;
    }
    recordFileView(scope, absolutePath, { ...loaded, ...(notInContext ? { notInContext } : {}) });
  }
}

function maybeImageToolResult(
  callId: string,
  stdoutRaw: string,
  ctx: RequestContext,
): ToolResult | null {
  const parsed = parseImageDataUri(stdoutRaw);
  if (parsed === null) return null;
  if (!canSendNatively(ctx.provider, ctx.model)) return null;
  return {
    tool_use_id: callId,
    content: [
      { type: "text", text: `[image · ${parsed.mediaType} · ${parsed.data.length} base64 chars]` },
      {
        type: "image",
        source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
      },
    ],
  };
}

export interface FinalizeBashExecutionInput {
  callId: string;
  command: string;
  ctx: RequestContext;
  isSidechain: boolean;
  projectDir: string;
  executionCwd: string;
  cwdFilePath: string | null;
  sandboxed: boolean;
  sandboxLogTag: string | null;
  commandStartTimeMs: number;
  inplaceTargets: string[];
  sedEditPath: string | null;
  sedEditBefore: string | null;
  destructiveWarning: string | null;
  out: ForegroundResult;
  executionSignal: AbortSignal | undefined;
  delivery: "call" | "notification";
}

export async function finalizeBashExecution(
  input: FinalizeBashExecutionInput,
): Promise<ToolResult> {
  const {
    callId,
    command,
    ctx,
    isSidechain,
    projectDir,
    executionCwd,
    cwdFilePath,
    sandboxed,
    sandboxLogTag,
    commandStartTimeMs,
    inplaceTargets,
    sedEditPath,
    sedEditBefore,
    destructiveWarning,
    out,
    executionSignal,
    delivery,
  } = input;

  let cwdWasReset = false;
  if (cwdFilePath !== null && !isSidechain) {
    try {
      const newCwd = pathFromShell(readFileSync(cwdFilePath, "utf8").trim().normalize("NFC"));
      if (newCwd.length > 0) {
        const resolution = resolveTrackedCwd({
          newCwd,
          originalCwd: ctx.cwd,
          maintain: maintainProjectWorkingDir(),
          isAllowed: (candidate) =>
            isWithinAllowedWorkingDir(candidate, ctx.cwd, ctx.additionalWorkingDirectories ?? []),
        });
        setTrackedCwd(resolution.cwd);
        cwdWasReset = resolution.didReset;
      }
    } catch {}
  }
  cleanupCwdFile(cwdFilePath);

  await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  const scrubbedFiles = cleanupAfterCommand(commandStartTimeMs, projectDir);
  let sedEditDiff: SedEditDiff | null = null;
  if (sedEditPath !== null && sedEditBefore !== null && out.exitCode === 0 && !out.timedOut) {
    const sedEditAfter = readTextFileOrNull(sedEditPath);
    if (sedEditAfter !== null) {
      sedEditDiff = buildSedEditDiff({
        filePath: sedEditPath,
        before: sedEditBefore,
        after: sedEditAfter,
      });
    }
  }
  const editedPaths = out.exitCode === 0 && !out.timedOut ? inplaceTargets : [];
  if (out.exitCode === 0 && !out.timedOut) {
    for (const target of editedPaths) recordFileMutationResult(ctx, target);
    const imageResult = maybeImageToolResult(callId, out.stdoutRaw, ctx);
    if (imageResult !== null) {
      if (out.processNotice && Array.isArray(imageResult.content)) {
        imageResult.content.unshift({ type: "text", text: out.processNotice });
      }
      if (delivery === "call") return imageResult;
      const persistedImageText = toolResultText(
        persistImageBlocks(imageResult.content, {
          cwd: projectDir,
          sessionId: ctx.sessionId,
          serverName: "bash",
          toolName: "Bash",
          toolUseId: callId,
        }),
      );
      return {
        tool_use_id: callId,
        content: persistedImageText,
        is_error: false,
        meta: {
          kind: "bash",
          status: "completed",
          exit_code: out.exitCode,
          stdout: persistedImageText,
          stderr: "",
          elapsed_ms: out.elapsedMs,
        },
      };
    }
  }
  const annotatedStderrBase = sandboxed
    ? annotateStderrWithSandboxDenials(out.stderr, sandboxLogTag)
    : out.stderr;
  const annotatedStderrScrubbed =
    scrubbedFiles.length > 0
      ? `${annotatedStderrBase}\n[sandbox] scrubbed planted bare-repo files from cwd: ${scrubbedFiles.join(", ")}`
      : annotatedStderrBase;
  const annotatedStderr = cwdWasReset
    ? appendShellResetMessage(annotatedStderrScrubbed, ctx.cwd)
    : annotatedStderrScrubbed;
  const interpreted = classifyCommandOutcome(command, out.exitCode);
  const noOutputExpected = isSilentCommand(command);
  const searchSummary = isReadOrSearchCommand(command)
    ? { lines: countNonEmptyLines(out.stdoutRaw) }
    : null;
  const fullStderrBase = sandboxed
    ? annotateStderrWithSandboxDenials(out.stderrRaw, sandboxLogTag)
    : out.stderrRaw;
  const fullStderr = cwdWasReset
    ? appendShellResetMessage(fullStderrBase, ctx.cwd)
    : fullStderrBase;
  const exitCodeNote = interpreted.isError && out.exitCode !== 0 ? `Exit code ${out.exitCode}` : "";
  const stdoutRawWithExit = appendExitCodeNote(out.stdoutRaw, exitCodeNote);
  const stdoutWithExit = appendExitCodeNote(out.stdout, exitCodeNote);
  const fullContent = mergeStdoutStderr(stdoutRawWithExit, fullStderr);
  const persisted = shouldPersist(fullContent.length)
    ? persistLargeToolResult({
        toolName: "Bash",
        callId,
        content: fullContent,
        cwd: projectDir,
        sessionId: ctx.sessionId,
      })
    : null;
  const contentBase = persisted
    ? persisted.preview
    : mergeStdoutStderr(stdoutWithExit, annotatedStderr);
  const ghReminder = buildGhRateLimitReminderIfDue(command, `${out.stdoutRaw}\n${out.stderrRaw}`);
  const staleReadHint = await maybeBuildStaleReadHint({
    command,
    entries: readSetEntries(readScopeKey(ctx)),
    startTimeMs: commandStartTimeMs,
    cwd: ctx.cwd,
  });
  if (!out.timedOut && executionSignal?.aborted !== true) {
    const stdoutShownWhole = persisted === null && out.stdoutRaw.length <= bashOutputCap();
    await primeInlineReadCache({
      scope: readScopeKey(ctx),
      command,
      exitCode: out.exitCode,
      signal: executionSignal,
      cwd: executionCwd,
      shownOutput: stdoutShownWhole ? out.stdoutRaw : undefined,
    });
  }
  const reminders = [out.processNotice, destructiveWarning, ghReminder, staleReadHint].filter(
    (reminder): reminder is string => !!reminder,
  );
  const content =
    reminders.length > 0 ? `${reminders.join("\n\n")}\n\n${contentBase}` : contentBase;
  const failed = out.timedOut || interpreted.isError;
  const status = out.timedOut ? "timeout" : interpreted.isError ? "failed" : "completed";
  return {
    tool_use_id: callId,
    content,
    is_error: failed,
    meta: {
      kind: "bash",
      status,
      exit_code: out.exitCode,
      stdout: out.stdout,
      stderr: annotatedStderr,
      elapsed_ms: out.elapsedMs,
      ...(searchSummary ? { search_summary: searchSummary } : {}),
      ...(noOutputExpected ? { no_output_expected: true } : {}),
      ...(interpreted.message !== undefined
        ? { return_code_interpretation: interpreted.message }
        : {}),
      ...(sedEditDiff ? { sed_edit: sedEditDiff } : {}),
      ...(editedPaths.length > 0 ? { edited_paths: editedPaths } : {}),
    },
  };
}

/** What a stopped command leaves: why it stopped, over what it had printed. */
export function stoppedShellOutput(shell: BackgroundShell, reason: string): string {
  const stdoutText = boundedStreamText(shell.stdout.buffer);
  const realStderr = boundedStreamText(shell.stderr.buffer);
  const stopLine = reason.length > 0 ? reason : "Interrupted by user";
  const stderrText = realStderr.length > 0 ? `${stopLine}\n${realStderr}` : stopLine;
  const capped = capHeadCombined(stdoutText, stderrText);
  const merged = mergeStdoutStderr(capped.stdout, capped.stderr);
  return merged.length > 0 ? merged : stopLine;
}
