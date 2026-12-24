import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type BackgroundTask, subscribeCompletion } from "@/engine/background/tasks/background.ts";
import { resolveTaskLogPath } from "@/engine/background/tasks/output-files.ts";
import BASH_TOOL from "@/harness/tools/Bash/tool.json";
import { pathFromShell } from "@/kernel/std/fs/shell-path.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { findShell } from "@/kernel/std/proc/shell.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { killBackground, listBackground } from "../background.ts";
import { Bash } from "../bash.ts";

const DEADLINE_NOTICE =
  "If it is still running after 30m in the background, it will be stopped and you will be notified.";
const SHORT_TIMEOUT_MS = 50;

const runtimeBefore = getRuntimeKind();

afterEach(() => {
  for (const shell of listBackground()) killBackground(shell.id);
  setRuntimeKind(runtimeBefore);
});

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "<model>",
    effort: null,
    permissionMode: "yolo",
    sessionId: `<session>-${crypto.randomUUID()}`,
    cwd: process.cwd(),
    originalCwd: process.cwd(),
    subagentLabel: "<agent>",
    agentOwnerId: `<owner>-${crypto.randomUUID()}`,
    ...overrides,
  };
}

async function runBash(input: Record<string, unknown>, ctx = context()): Promise<ToolResult> {
  const call: ToolCall = {
    id: `call-${crypto.randomUUID()}`,
    name: "Bash",
    input: { dangerouslyDisableSandbox: true, ...input },
  };
  return Bash.run(call, ctx);
}

function completionOf(taskId: string): Promise<BackgroundTask> {
  return new Promise((resolve) => {
    const unsubscribe = subscribeCompletion((task) => {
      if (task.id !== taskId) return;
      unsubscribe();
      resolve(task);
    });
  });
}

function shellId(result: ToolResult): string {
  const id = result.meta?.kind === "bash" ? result.meta.shell_id : undefined;
  if (typeof id !== "string") throw new Error("expected a background shell id");
  return id;
}

/** The folder a `pwd` printed, spelled as this system spells it. */
function printedFolder(result: Awaited<ReturnType<typeof runBash>>): string {
  const [folder = "", ...rest] = String(result.content).split("\n");
  return [pathFromShell(folder), ...rest].join("\n");
}

describe("Bash working directory", () => {
  let previousCwd: string;
  let previousMaintain: string | undefined;

  function mainContext(overrides: Partial<RequestContext> = {}): RequestContext {
    const ctx = context(overrides);
    delete ctx.subagentLabel;
    delete ctx.agentOwnerId;
    return ctx;
  }

  beforeEach(() => {
    previousCwd = getTrackedCwd();
    previousMaintain = process.env.OTHERSIDE_BASH_MAINTAIN_PROJECT_WORKING_DIR;
    delete process.env.OTHERSIDE_BASH_MAINTAIN_PROJECT_WORKING_DIR;
    setTrackedCwd(process.cwd());
  });

  afterEach(() => {
    setTrackedCwd(previousCwd);
    if (previousMaintain === undefined)
      delete process.env.OTHERSIDE_BASH_MAINTAIN_PROJECT_WORKING_DIR;
    else process.env.OTHERSIDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = previousMaintain;
  });

  test.each([
    [
      "lean",
      "Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.",
    ],
    [
      "full",
      "Shell state does not persist. Commands run in bash or zsh, with the aliases and functions of the user's profile.",
    ],
  ] as const)("describes directory persistence in %s", (tier, shellState) => {
    expect(BASH_TOOL.description[tier]).toContain(
      `\`cd\` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. ${shellState}`,
    );
    expect(BASH_TOOL.description[tier]).not.toContain("working directory persists");
    expect(BASH_TOOL.description[tier]).not.toContain("Working directory persists");
  });

  test("main-session cd carries to the next call", async () => {
    const ctx = mainContext();
    expect((await runBash({ command: "cd src" }, ctx)).is_error).not.toBe(true);
    expect(getTrackedCwd()).toBe(join(process.cwd(), "src"));
    expect(printedFolder(await runBash({ command: "pwd -P" }, ctx))).toContain(
      join(process.cwd(), "src"),
    );
  });

  test("subagent cd leaves the next call at its start folder", async () => {
    const ctx = context();
    expect((await runBash({ command: "cd src" }, ctx)).is_error).not.toBe(true);
    expect(getTrackedCwd()).toBe(process.cwd());
    const nextResult = printedFolder(await runBash({ command: "pwd -P" }, ctx));
    expect(nextResult).toContain(process.cwd());
    expect(nextResult).not.toContain(join(process.cwd(), "src"));
  });

  test("cd outside the working directories resets to the start folder", async () => {
    const ctx = mainContext({ cwd: join(process.cwd(), "src") });
    setTrackedCwd(ctx.cwd);
    const result = await runBash({ command: "cd .." }, ctx);
    expect(result.is_error).not.toBe(true);
    expect(getTrackedCwd()).toBe(ctx.cwd);
    expect(String(result.content)).toContain(`Shell cwd was reset to ${ctx.cwd}`);
  });

  test("cd into an additional working directory carries to the next call", async () => {
    const ctx = mainContext({
      cwd: join(process.cwd(), "src"),
      additionalWorkingDirectories: new Set([process.cwd()]),
    });
    setTrackedCwd(ctx.cwd);
    expect((await runBash({ command: "cd .." }, ctx)).is_error).not.toBe(true);
    expect(getTrackedCwd()).toBe(process.cwd());
  });

  test.each([
    "cd harness && false",
    "cd harness; false",
  ])("a failed command after cd keeps the prior tracked directory: %s", async (command) => {
    const ctx = mainContext();
    setTrackedCwd(join(process.cwd(), "src"));
    const result = await runBash({ command }, ctx);
    expect(result.is_error).toBe(true);
    expect(getTrackedCwd()).toBe(join(process.cwd(), "src"));
    expect(printedFolder(await runBash({ command: "pwd -P" }, ctx))).toContain(
      join(process.cwd(), "src"),
    );
  });

  test("a failed cd outside the working directories keeps the last accepted cwd", async () => {
    setTrackedCwd(join(process.cwd(), "src"));
    const result = await runBash({ command: "cd ../.. && false" }, mainContext());
    expect(result.is_error).toBe(true);
    expect(getTrackedCwd()).toBe(join(process.cwd(), "src"));
    expect(result.content).not.toContain("Shell cwd was reset");
  });

  test("main-conversation background cd updates the tracked directory when it ends", async () => {
    setRuntimeKind("interactive");
    const result = await runBash({ command: "cd src && sleep 2.2" }, mainContext());
    expect(getTrackedCwd()).toBe(process.cwd());
    const task = await completionOf(shellId(result));
    expect(task.status).toBe("completed");
    expect(getTrackedCwd()).toBe(join(process.cwd(), "src"));
  });

  test("subagent explicitly backgrounded cd never changes the tracked directory", async () => {
    setRuntimeKind("interactive");
    const result = await runBash(
      { command: "cd src && sleep 0.2", run_in_background: true },
      context(),
    );
    expect(getTrackedCwd()).toBe(process.cwd());
    const task = await completionOf(shellId(result));
    expect(task.status).toBe("completed");
    expect(getTrackedCwd()).toBe(process.cwd());
  });

  test("subagent timed-out cd moved to the background never changes the tracked directory", async () => {
    setRuntimeKind("interactive");
    const result = await runBash(
      { command: "cd src && sleep 0.2", timeout: SHORT_TIMEOUT_MS },
      context(),
    );
    expect(getTrackedCwd()).toBe(process.cwd());
    const task = await completionOf(shellId(result));
    expect(task.status).toBe("completed");
    expect(getTrackedCwd()).toBe(process.cwd());
  });

  test.each([
    ["cd src; sleep 0.01 &", "/src"],
    ["cd src && sleep 0.01 &", findShell()?.includes("zsh") ? "/src" : ""],
  ])("shell background syntax keeps only the parent shell's cd: %s", async (command, suffix) => {
    const result = await runBash({ command }, mainContext());
    expect(result.is_error).not.toBe(true);
    expect(getTrackedCwd()).toBe(join(process.cwd(), suffix));
  });

  test("a cd killed at its timeout leaves the tracked directory unchanged", async () => {
    const previousDisabled = process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
    process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
    try {
      const result = await runBash(
        { command: "cd src && sleep 30", timeout: SHORT_TIMEOUT_MS },
        mainContext(),
      );
      expect(result.meta?.kind === "bash" ? result.meta.status : undefined).toBe("timeout");
      expect(getTrackedCwd()).toBe(process.cwd());
    } finally {
      if (previousDisabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
      else process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = previousDisabled;
    }
  });

  test("an interrupted cd leaves the tracked directory unchanged", async () => {
    const controller = new AbortController();
    const result = await runBash(
      { command: "cd src && printf cwd-ready && sleep 30" },
      mainContext({
        abortSignal: controller.signal,
        progressSink: () => controller.abort("cancel"),
      }),
    );
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("cwd-ready");
    expect(result.content).toContain("Interrupted by user");
    expect(getTrackedCwd()).toBe(process.cwd());
  });
});

describe("Bash background time limit", () => {
  beforeEach(() => {
    setRuntimeKind("print");
  });

  test("stops a run_in_background command once its timeout passes", async () => {
    const result = await runBash({
      command: "sleep 30",
      run_in_background: true,
      timeout: SHORT_TIMEOUT_MS,
    });

    const task = await completionOf(shellId(result));

    expect(task.status).toBe("killed");
    expect(task.stopCause).toBe("deadline");
  });

  test("a command started in the background is not told about the moved-command limit", async () => {
    const result = await runBash({ command: "sleep 30", run_in_background: true });

    expect(result.content).not.toContain(DEADLINE_NOTICE);
  });

  test("a command moved to the background is told when it will be stopped", async () => {
    const ctx = context({
      backgroundController: {
        signal: () => {},
        isBackgrounded: () => false,
        signaled: Promise.resolve(),
      },
    });

    const result = await runBash({ command: "sleep 30" }, ctx);

    expect(String(result.content).endsWith(` ${DEADLINE_NOTICE}`)).toBe(true);
  });
});

describe("Bash background shells in an interactive session", () => {
  beforeEach(() => {
    setRuntimeKind("interactive");
  });

  function expectOutputGuidance(result: ToolResult): void {
    expect(String(result.content)).toEndWith(
      `${resolveTaskLogPath(shellId(result))}. You will be notified when it completes. Do not poll the log. Use Read only if you need the output or the user asks for a progress update.`,
    );
  }

  test("a run_in_background command keeps running past its timeout", async () => {
    const result = await runBash({
      command: "sleep 30",
      run_in_background: true,
      timeout: SHORT_TIMEOUT_MS,
    });
    expectOutputGuidance(result);
    await Bun.sleep(SHORT_TIMEOUT_MS * 4);

    expect(listBackground().find((shell) => shell.id === shellId(result))?.status).toBe("running");
  });

  test("a compound command still running at its timeout moves to the background", async () => {
    const result = await runBash({ command: "cd . && sleep 30", timeout: SHORT_TIMEOUT_MS });
    const id = shellId(result);
    const content = String(result.content);

    expect(content).toBe(
      `Command did not complete within its 1s timeout and was moved to the background (ID: ${id}). Output is being written to: ${resolveTaskLogPath(id)}. You will be notified when it completes. It is running now: do not start a second copy while it runs. No output had been read from it when it was moved. A program that buffers its output, or a pipe into one such as tail, can keep the output file empty until the command finishes. To check interim output, use Read on that file path.`,
    );
    expect(listBackground().find((shell) => shell.id === id)?.status).toBe("running");
  });

  test("a quick main-conversation command returns its output directly without notifying", async () => {
    const { subagentLabel: _agent, agentOwnerId: _owner, ...mainAgent } = context();
    const result = await runBash({ command: "printf hello-main" }, mainAgent);

    expect(result.content).toBe("hello-main");
    expect(result.meta).toMatchObject({ kind: "bash", status: "completed", exit_code: 0 });
  });

  test("a main-conversation command past two seconds returns a short receipt with no timeout account", async () => {
    const { subagentLabel: _agent, agentOwnerId: _owner, ...mainAgent } = context();
    const result = await runBash({ command: "sleep 2.2 && printf slow-main" }, mainAgent);
    const id = shellId(result);

    expect(String(result.content)).toBe(
      `Command running in background with ID: ${id}. You will receive a notification with its output when it completes.`,
    );
    expect(String(result.content)).not.toContain("timeout");
    const task = await completionOf(id);
    expect(task.status).toBe("completed");
    expect(task.result?.content).toBe("slow-main");
  });

  test("a command that printed before its timeout is not told its output may be buffered", async () => {
    // Git Bash, or any shell on a loaded machine, takes longer than the short limit to start.
    const timeout = 2_000;
    const result = await runBash({ command: "echo started; sleep 30", timeout });

    expect(String(result.content)).toEndWith(
      `${resolveTaskLogPath(shellId(result))}. You will be notified when it completes. It is running now: do not start a second copy while it runs. To check interim output, use Read on that file path.`,
    );
  });

  test("a command that opens with a sleep moves to the background at its timeout", async () => {
    const result = await runBash({ command: "sleep 30", timeout: SHORT_TIMEOUT_MS });

    expect(listBackground().find((shell) => shell.id === shellId(result))?.status).toBe("running");
  });

  test("a command the user moved is told only where its output goes", async () => {
    const ctx = context({
      backgroundController: {
        signal: () => {},
        isBackgrounded: () => false,
        signaled: Promise.resolve(),
      },
    });

    const result = await runBash({ command: "sleep 30" }, ctx);
    const id = shellId(result);

    expect(String(result.content)).toStartWith(
      `Command was manually backgrounded by user with ID: ${id}. Output is being written to: `,
    );
    expect(String(result.content)).toEndWith(`${resolveTaskLogPath(id)}.`);
    expect(String(result.content)).not.toContain("You will be notified");
  });

  test("a command moved aside for queued input is told it has not finished", async () => {
    const ctx = context({
      backgroundController: {
        signal: () => {},
        isBackgrounded: () => false,
        moveCause: () => "queued_input",
        signaled: Promise.resolve(),
      },
    });

    const result = await runBash({ command: "sleep 30" }, ctx);
    const id = shellId(result);

    expect(String(result.content)).toBe(
      `Command was moved to the background (ID: ${id}) so that a message that arrived while it was running can reach you; it was not interrupted. Output is being written to: ${resolveTaskLogPath(id)}. You will be notified when it completes. Until then it has not finished, whatever its output shows, so do not start a step that needs its result. It is running now: do not start a second copy while it runs. To check interim output, use Read on that file path.`,
    );
  });

  test("a command moved to the background is not told about a limit", async () => {
    const ctx = context({
      backgroundController: {
        signal: () => {},
        isBackgrounded: () => false,
        signaled: Promise.resolve(),
      },
    });

    const result = await runBash({ command: "sleep 30" }, ctx);

    expect(result.content).not.toContain("it will be stopped");
  });
});

describe("Bash with background shells disabled", () => {
  const disabledBefore = process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;

  beforeEach(() => {
    setRuntimeKind("interactive");
    process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  });

  afterEach(() => {
    if (disabledBefore === undefined) delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
    else process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = disabledBefore;
  });

  test("a command still running at its timeout is stopped", async () => {
    const result = await runBash({ command: "cd . && sleep 30", timeout: SHORT_TIMEOUT_MS });

    expect(result.meta?.kind === "bash" ? result.meta.status : undefined).toBe("timeout");
  });

  test("a run_in_background request runs in the foreground", async () => {
    const result = await runBash({ command: "echo ran-in-foreground", run_in_background: true });

    expect(String(result.content)).toContain("ran-in-foreground");
    expect(result.meta?.kind === "bash" ? result.meta.status : undefined).toBe("completed");
  });
});
