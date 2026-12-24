import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  type BackgroundTask,
  clear as clearBackgroundTasks,
  get as getBackgroundTask,
  list as listBackgroundTasks,
  resetEmitThrottleForTests,
  subscribeCompletion,
} from "@/engine/background/tasks/background.ts";
import { backgroundMovableCalls } from "@/engine/background/tasks/background-controllers.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { hasBlockingSessionTask } from "@/engine/queue/runtime/background-completion.ts";
import { computeInterruptionResult } from "@/engine/queue/runtime/cancellation.ts";
import {
  deliverNotificationRecords,
  dispatchTurnToolCalls,
} from "@/engine/queue/runtime/turn/tool-dispatch.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { appendRecord, loadSessionForResume, nowIso, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { killBackground, listBackground } from "@/engine/tools/builtins/background.ts";
import {
  Bash,
  MAIN_BASH_WAIT_MS,
  OUTPUT_CAP,
  runForegroundBash,
} from "@/engine/tools/builtins/bash.ts";
import { Edit } from "@/engine/tools/builtins/edit/edit.ts";
import {
  clearReadStateForScope,
  MAIN_SCOPE,
  readScopeKey,
  readState,
} from "@/engine/tools/builtins/read/state.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { providerToolDeclarations } from "@/engine/translator/tools.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { fileSnapshotStatsForTurn, setActiveRewindTurn } from "@/kernel/storage/file-history.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { type KeyEventData, type StringViewContext, stripAnsi } from "@/terminal-runtime";
import { activateStringViewBackgroundCompletions } from "@/ui/app/dispatch/string-view-background-completions.ts";
import { createBackgroundTasksPanel } from "@/ui/panels/background-tasks/string-view.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { formatToolInput } from "@/ui/transcript/records/entry-builders.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import type { TranscriptEntry } from "@/ui/transcript/types.ts";

const TINY_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const MAIN_DESCRIPTION_SENTENCE =
  "A command that ends quickly returns its output directly; any other keeps running in the background and its output arrives in a notification, so there is never a reason to sleep or poll for it. Commands of one message run in order, so a command that does not end by itself (a server) goes last or alone.";

const runtimeBefore = getRuntimeKind();
let root: string;
let savedTrackedCwd: string;
let savedConfigDir: string | undefined;
let sessionId: string;

beforeAll(() => {
  registerAllBuiltins();
  registerAllProviders();
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bash-bg-contract-"));
  savedTrackedCwd = getTrackedCwd();
  setTrackedCwd(root);
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  sessionId = `session-${crypto.randomUUID()}`;
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  emitQueue._resetForTests();
  setRuntimeKind("interactive");
});

afterEach(() => {
  for (const shell of listBackground()) killBackground(shell.id);
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  emitQueue._resetForTests();
  clearReadStateForScope(sessionId);
  clearReadStateForScope(MAIN_SCOPE);
  resetShellSnapshotForTests();
  setTrackedCwd(savedTrackedCwd);
  setRuntimeKind(runtimeBefore);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

function mainContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    effort: null,
    permissionMode: "yolo",
    sessionId,
    cwd: root,
    originalCwd: root,
    ...overrides,
  };
}

function subagentContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return mainContext({
    subagentLabel: "collab_spawn",
    agentOwnerId: `owner-${crypto.randomUUID()}`,
    ...overrides,
  });
}

function makeHost(session: Session): TurnLoopHost {
  return {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set<AbortController>(),
    injections: makeQueue(),
    deps: {
      session,
      broker: {
        read: () => ({
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          effort: null,
          fastMode: false,
          permissionMode: "yolo",
          multiProvider: false,
        }),
        dispatch: () => {},
      },
      config: { ...DEFAULT_CONFIG },
    },
    compactState: {
      rapidRefillBreakerOpen: false,
      rapidRefillCount: 0,
      consecutiveCompactFailures: 0,
      turnsSinceLast: Number.POSITIVE_INFINITY,
      lastAutoCompactAttemptTurnId: null,
    },
    sessionAllowedToolPatterns: new Set<string>(),
    pendingUserInputDrainer: null,
    cancel: () => {},
  };
}

function shellIdOf(result: ToolResult): string {
  const id = result.meta?.kind === "bash" ? result.meta.shell_id : undefined;
  if (typeof id !== "string") throw new Error("expected shell_id in ToolResultMeta");
  return id;
}

function bashResultRow(callId: string, input: unknown, result: ToolResult): TranscriptEntry {
  return {
    id: `r_${callId}`,
    kind: "tool",
    title: "Bash",
    input: formatToolInput(input),
    text: String(result.content),
    isError: result.is_error === true,
    ...(result.meta ? { resultMeta: result.meta } : {}),
  };
}

function rowsText(entries: readonly TranscriptEntry[]): string {
  return renderSettledEntries(100, mapTranscriptEntries(entries), "compact")
    .map(stripAnsi)
    .join("\n");
}

function waitForTaskCompletion(taskId: string): Promise<BackgroundTask> {
  const existing = getBackgroundTask(taskId);
  if (existing && existing.status !== "running") return Promise.resolve(existing);
  return new Promise((resolve) => {
    const unsubscribe = subscribeCompletion((task) => {
      if (task.id !== taskId) return;
      unsubscribe();
      resolve(task);
    });
  });
}

async function waitForFile(path: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8").trim();
      if (content.length > 0) return content;
    }
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("1. Scope and 8/9. Schema and tool text", () => {
  test("main conversation in interactive and acp answers quick commands directly and detaches after two seconds while subagents and print/piped stay foreground", async () => {
    expect(MAIN_BASH_WAIT_MS).toBe(2_000);
    // The first command of a process prepares the shell, which a loaded machine can take seconds to do.
    setRuntimeKind("print");
    await Bash.run(
      {
        id: "first-command",
        name: "Bash",
        input: { command: "true", dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );
    for (const runtime of ["interactive", "acp"] as const) {
      clearBackgroundTasks();
      setRuntimeKind(runtime);
      const quickMain = await Bash.run(
        {
          id: `main-quick-${runtime}`,
          name: "Bash",
          input: { command: "printf ok", dangerouslyDisableSandbox: true },
        },
        mainContext(),
      );
      expect(quickMain.content).toBe("ok");
      expect(quickMain.meta).toMatchObject({ kind: "bash", status: "completed", exit_code: 0 });
      expect(emitQueue.drainForBoundary("turn_start", sessionId).notifications).toEqual([]);
      expect(listBackgroundTasks()).toEqual([]);

      const slowMain = await Bash.run(
        {
          id: `main-slow-${runtime}`,
          name: "Bash",
          input: { command: "sleep 2.2 && printf slow-ok", dangerouslyDisableSandbox: true },
        },
        mainContext(),
      );
      expect(slowMain.meta).toMatchObject({
        kind: "bash",
        status: "background",
        main_command: true,
      });
      await waitForTaskCompletion(shellIdOf(slowMain));
      expect(emitQueue.drainForBoundary("turn_start", sessionId).notifications).toHaveLength(1);

      const subRes = await Bash.run(
        {
          id: `sub-${runtime}`,
          name: "Bash",
          input: { command: "printf sub-ok", dangerouslyDisableSandbox: true },
        },
        subagentContext(),
      );
      expect(subRes.meta).toMatchObject({ kind: "bash", status: "completed", exit_code: 0 });
      expect(subRes.content).toBe("sub-ok");
    }

    for (const runtime of ["print", "piped"] as const) {
      setRuntimeKind(runtime);
      const printRes = await Bash.run(
        {
          id: `print-${runtime}`,
          name: "Bash",
          input: { command: "printf fg-ok", dangerouslyDisableSandbox: true },
        },
        mainContext(),
      );
      expect(printRes.meta).toMatchObject({ kind: "bash", status: "completed", exit_code: 0 });
      expect(printRes.content).toBe("fg-ok");
    }
  }, 15_000);

  test("provider tool declarations omit timeout and run_in_background only for main conversation in interactive/acp", () => {
    const provider = providers.get("anthropic");
    setRuntimeKind("interactive");
    const mainBash = providerToolDeclarations(provider, DEFAULT_CONFIG, { mainAgent: true }).find(
      (tool) => tool.name === "Bash",
    );
    const mainProps = (mainBash?.input_schema.properties ?? {}) as Record<string, unknown>;
    expect(mainProps.timeout).toBeUndefined();
    expect(mainProps.run_in_background).toBeUndefined();
    expect(mainBash?.description).toContain(MAIN_DESCRIPTION_SENTENCE);

    const subBash = providerToolDeclarations(provider, DEFAULT_CONFIG, { mainAgent: false }).find(
      (tool) => tool.name === "Bash",
    );
    const subProps = (subBash?.input_schema.properties ?? {}) as Record<string, unknown>;
    expect(subProps.timeout).toBeDefined();
    expect(subProps.run_in_background).toBeDefined();

    setRuntimeKind("print");
    const printBash = providerToolDeclarations(provider, DEFAULT_CONFIG, { mainAgent: true }).find(
      (tool) => tool.name === "Bash",
    );
    const printProps = (printBash?.input_schema.properties ?? {}) as Record<string, unknown>;
    expect(printProps.timeout).toBeDefined();
    expect(printProps.run_in_background).toBeDefined();
    expect(printBash?.description).toContain("`run_in_background`");
    expect(printBash?.description).not.toContain(MAIN_DESCRIPTION_SENTENCE);
  });
});

describe("2. Two-second wait window and 3. Completion notification result", () => {
  test("answers quick failed and image commands directly with foreground shape and zero notifications", async () => {
    const failCmd = "printf 'out-line\\n'; printf 'err-line\\n' >&2; exit 7";
    const fgFail = await runForegroundBash(
      {
        id: "fg-q-fail",
        name: "Bash",
        input: { command: failCmd, dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );
    const quickFail = await Bash.run(
      {
        id: "bg-q-fail",
        name: "Bash",
        input: { command: failCmd, dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );
    expect(quickFail.is_error).toBe(true);
    expect(quickFail.content).toBe(fgFail.content);
    expect(quickFail.meta).toMatchObject({ kind: "bash", status: "failed", exit_code: 7 });

    const imgCmd = `printf '%s' '${TINY_PNG_DATA_URI}'`;
    const quickImg = await Bash.run(
      { id: "bg-q-img", name: "Bash", input: { command: imgCmd, dangerouslyDisableSandbox: true } },
      mainContext(),
    );
    expect(Array.isArray(quickImg.content)).toBe(true);
    expect(emitQueue.drainForBoundary("turn_start", sessionId).notifications).toEqual([]);
  });

  test("returns a short receipt at two seconds and delivers failed, large, and image results in notification <result>", async () => {
    const failCmd = "sleep 2.2; printf 'out-line\\n'; printf 'err-line\\n' >&2; exit 7";
    const fgFail = await runForegroundBash(
      {
        id: "fg-fail",
        name: "Bash",
        input: {
          command: "printf 'out-line\\n'; printf 'err-line\\n' >&2; exit 7",
          dangerouslyDisableSandbox: true,
        },
      },
      mainContext(),
    );
    const start = Date.now();
    const bgFail = await Bash.run(
      { id: "bg-fail", name: "Bash", input: { command: failCmd, dangerouslyDisableSandbox: true } },
      mainContext(),
    );
    const elapsed = Date.now() - start;
    const failId = shellIdOf(bgFail);

    expect(elapsed).toBeGreaterThanOrEqual(MAIN_BASH_WAIT_MS - 100);
    expect(elapsed).toBeLessThan(MAIN_BASH_WAIT_MS + 700);
    expect(bgFail.content).toBe(
      `Command running in background with ID: ${failId}. You will receive a notification with its output when it completes.`,
    );
    expect(String(bgFail.content).toLowerCase()).not.toContain("timeout");

    const failTask = await waitForTaskCompletion(failId);
    expect(failTask.status).toBe("error");
    expect(failTask.exitCode).toBe(7);
    expect(failTask.result?.content).toBe(String(fgFail.content));

    const failDrain = emitQueue.drainForBoundary("turn_start", sessionId);
    expect(failDrain.notifications).toHaveLength(1);
    expect(failDrain.notifications[0]?.text).toContain("<status>failed</status>");
    expect(failDrain.notifications[0]?.text).toContain(
      `<result>${String(fgFail.content)}</result>`,
    );

    const lineCount = Math.ceil((OUTPUT_CAP * 2) / 40);
    const largeCmd = `sleep 2.2 && ${JSON.stringify(process.execPath)} -e "for (let i = 0; i < ${lineCount}; i++) console.log('line-' + i + '-' + 'x'.repeat(32))"`;
    const bgLarge = await Bash.run(
      {
        id: "bg-large",
        name: "Bash",
        input: { command: largeCmd, dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );
    const largeTask = await waitForTaskCompletion(shellIdOf(bgLarge));
    expect(largeTask.status).toBe("completed");
    expect(largeTask.result?.content).toContain("full output persisted to ");
    const largeDrain = emitQueue.drainForBoundary("turn_start", sessionId);
    expect(largeDrain.notifications[0]?.text).toContain("<result>");
    expect(largeDrain.notifications[0]?.text).toContain("full output persisted to ");

    const imgCmd = `sleep 2.2 && printf '%s' '${TINY_PNG_DATA_URI}'`;
    const bgImg = await Bash.run(
      { id: "bg-img", name: "Bash", input: { command: imgCmd, dangerouslyDisableSandbox: true } },
      mainContext(),
    );
    const imgTask = await waitForTaskCompletion(shellIdOf(bgImg));
    expect(imgTask.status).toBe("completed");
    expect(imgTask.result?.content).toContain("[image · image/png");
    expect(imgTask.result?.content).toContain("Binary content (image/png");
    expect(imgTask.result?.content).toContain("saved to ");
  }, 20_000);
});

describe("4. Order inside one message, cascaded receipts, and later messages", () => {
  test("answers the first quick command directly and returns the receipts of a slow second and a waiting third while the second still runs", async () => {
    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const logFile = join(root, "cascade.txt");
    const calls: ToolCall[] = [
      {
        id: "cas-1",
        name: "Bash",
        input: {
          command: `printf 'first\\n' > ${JSON.stringify(logFile)} && cat ${JSON.stringify(logFile)}`,
          dangerouslyDisableSandbox: true,
        },
      },
      {
        id: "cas-2",
        name: "Bash",
        input: {
          command: `sleep 5 && printf 'second\\n' >> ${JSON.stringify(logFile)} && cat ${JSON.stringify(logFile)}`,
          dangerouslyDisableSandbox: true,
        },
      },
      {
        id: "cas-3",
        name: "Bash",
        input: {
          command: `printf 'third\\n' >> ${JSON.stringify(logFile)} && cat ${JSON.stringify(logFile)}`,
          dangerouslyDisableSandbox: true,
        },
      },
    ];

    const events = await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: new AbortController(),
        toolCalls: calls,
        ctx: mainContext(),
        cancelled: () => false,
      }),
    );
    expect(readFileSync(logFile, "utf8")).toBe("first\n");

    const completions = events.filter((ev) => ev.kind === "tool_dispatch_complete");
    expect(completions).toHaveLength(3);
    expect(completions[0]?.content).toBe("first");
    expect(completions[0]?.meta).toMatchObject({ kind: "bash", status: "completed" });
    expect(completions[1]?.meta).toMatchObject({
      kind: "bash",
      status: "background",
      main_command: true,
    });
    expect(completions[2]?.meta).toMatchObject({
      kind: "bash",
      status: "background",
      main_command: true,
    });

    const id2 = completions[1]?.meta?.kind === "bash" ? (completions[1].meta.shell_id ?? "") : "";
    const id3 = completions[2]?.meta?.kind === "bash" ? (completions[2].meta.shell_id ?? "") : "";
    expect(getBackgroundTask(id2)?.status).toBe("running");
    expect(getBackgroundTask(id3)?.queued).toBe(true);
    const [task2, task3] = await Promise.all([
      waitForTaskCompletion(id2),
      waitForTaskCompletion(id3),
    ]);

    expect(task2.result?.content.trim()).toBe("first\nsecond");
    expect(task3.result?.content.trim()).toBe("first\nsecond\nthird");
    expect(readFileSync(logFile, "utf8")).toBe("first\nsecond\nthird\n");
  }, 15_000);

  test("a server that never ends in one message does not block commands of a later message", async () => {
    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const pidFile = join(root, "server.pid");
    const serverScript = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;

    await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: new AbortController(),
        toolCalls: [
          {
            id: "srv-call",
            name: "Bash",
            input: {
              command: `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`,
              dangerouslyDisableSandbox: true,
            },
          },
        ],
        ctx: mainContext(),
        cancelled: () => false,
      }),
    );
    const serverPid = Number(await waitForFile(pidFile));
    expect(serverPid).toBeGreaterThan(0);

    const secondEvents = await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: new AbortController(),
        toolCalls: [
          {
            id: "next-msg-call",
            name: "Bash",
            input: {
              command: "printf 'later-message-ran'",
              dangerouslyDisableSandbox: true,
            },
          },
        ],
        ctx: mainContext(),
        cancelled: () => false,
      }),
    );
    const secondComplete = secondEvents.find((ev) => ev.kind === "tool_dispatch_complete");
    expect(secondComplete?.kind === "tool_dispatch_complete" ? secondComplete.content : "").toBe(
      "later-message-ran",
    );
    expect(() => process.kill(serverPid, 0)).not.toThrow();
  }, 15_000);
});

describe("Commands already running", () => {
  test("ten servers still running do not refuse a quick command", async () => {
    const servers = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        Bash.run(
          {
            id: `server_${index}`,
            name: "Bash",
            input: { command: "sleep 30", dangerouslyDisableSandbox: true },
          },
          mainContext(),
        ),
      ),
    );
    expect(servers.every((server) => server.is_error !== true)).toBe(true);
    expect(listBackground().filter((shell) => shell.status === "running")).toHaveLength(10);

    const quick = await Bash.run(
      {
        id: "quick",
        name: "Bash",
        input: { command: "echo answered", dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );

    expect(quick.is_error).toBe(false);
    expect(quick.content).toBe("answered");
  }, 20_000);
});

describe("A move request that arrives while a quick command is ending", () => {
  test("still answers the call with the command's output", async () => {
    const call = Bash.run(
      {
        id: "ending-call",
        name: "Bash",
        input: { command: "echo visible-output", dangerouslyDisableSandbox: true },
      },
      mainContext(),
    );
    while (listBackgroundTasks().length === 0) await Bun.sleep(1);
    while (listBackgroundTasks().length > 0) await Bun.sleep(1);

    const moved = backgroundMovableCalls("queued_input");
    const result = await call;

    expect(result.content).toBe("visible-output");
    expect(result.meta).toMatchObject({ kind: "bash", status: "completed", exit_code: 0 });
    expect(moved).toEqual([]);
  }, 15_000);
});

describe("5. cd carry, file snapshots, mutations, and primed inline reads", () => {
  test("carries cd across ordered commands inside the same message", async () => {
    const subDir = join(root, "nested");
    mkdirSync(subDir, { recursive: true });
    const session = new Session(sessionId, root);
    const host = makeHost(session);

    const events = await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: new AbortController(),
        toolCalls: [
          {
            id: "cd-1",
            name: "Bash",
            input: { command: "cd nested", dangerouslyDisableSandbox: true },
          },
          {
            id: "pwd-2",
            name: "Bash",
            input: { command: "pwd -P", dangerouslyDisableSandbox: true },
          },
        ],
        ctx: mainContext(),
        cancelled: () => false,
      }),
    );
    const completions = events.filter((ev) => ev.kind === "tool_dispatch_complete");
    expect(completions[1]?.content.trim()).toEndWith("/nested");
    expect(getTrackedCwd()).toEndWith(join("", sep, "nested"));
  });

  test("snapshots before sed -i, records edited_paths and diff, and primes inline cat views so Edit works", async () => {
    const target = join(root, "sample.txt");
    writeFileSync(target, "hello world\n", "utf8");
    const rewindTurnId = `turn-${crypto.randomUUID()}`;
    setActiveRewindTurn(sessionId, rewindTurnId);
    const ctx = mainContext({ rewindTurnId });

    const sedRes = await Bash.run(
      {
        id: "sed-inplace",
        name: "Bash",
        input: {
          command:
            process.platform === "darwin"
              ? "sed -i '' 's/world/planet/' sample.txt"
              : "sed -i 's/world/planet/' sample.txt",
          dangerouslyDisableSandbox: true,
        },
      },
      ctx,
    );
    expect(sedRes.is_error).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("hello planet\n");
    expect(sedRes.meta?.kind === "bash" ? sedRes.meta.edited_paths : []).toEqual([target]);
    expect(sedRes.meta?.kind === "bash" ? sedRes.meta.sed_edit?.diff : "").toContain(
      "+hello planet",
    );
    expect(fileSnapshotStatsForTurn(sessionId, rewindTurnId).filesChanged).toContain(target);
    setActiveRewindTurn(sessionId, null);

    const catRes = await Bash.run(
      {
        id: "cat-prime",
        name: "Bash",
        input: { command: "cat sample.txt", dangerouslyDisableSandbox: true },
      },
      ctx,
    );
    expect(catRes.is_error).toBe(false);
    expect(readState(readScopeKey(ctx), target)?.content).toBe("hello planet\n");

    const editRes = await Edit.run(
      {
        id: "edit-after-cat",
        name: "Edit",
        input: {
          file_path: target,
          old_string: "hello planet",
          new_string: "hello universe",
        },
      },
      ctx,
    );
    expect(editRes.is_error).not.toBe(true);
    expect(readFileSync(target, "utf8")).toBe("hello universe\n");
  });
});

describe("6. Delivery, idle wakeup, and ordered draining of concurrent completions", () => {
  test("delivers concurrent read-only completions in message order even when the second finishes first", async () => {
    const slowFile = join(root, "a.txt");
    writeFileSync(slowFile, "alpha\n", "utf8");

    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const events = await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: new AbortController(),
        toolCalls: [
          {
            id: "ro-first",
            name: "Bash",
            input: { command: "sleep 2.5 && cat a.txt", dangerouslyDisableSandbox: true },
          },
          {
            id: "ro-second",
            name: "Bash",
            input: { command: "sleep 2.2 && pwd", dangerouslyDisableSandbox: true },
          },
        ],
        ctx: mainContext(),
        cancelled: () => false,
      }),
    );
    const ids = events
      .filter((ev) => ev.kind === "tool_dispatch_complete")
      .map((ev) => (ev.meta?.kind === "bash" ? (ev.meta.shell_id ?? "") : ""));
    await Promise.all(ids.map(waitForTaskCompletion));

    const drained = emitQueue.drainForBoundary("turn_start", sessionId);
    expect(drained.notifications).toHaveLength(2);
    expect(drained.notifications[0]?.text).toContain(`<task-id>${ids[0]}</task-id>`);
    expect(drained.notifications[1]?.text).toContain(`<task-id>${ids[1]}</task-id>`);
  }, 15_000);

  test("wakes an idle interactive session, shows the completion row when the model reads it, and does not block ACP session completion", async () => {
    let entries: readonly TranscriptEntry[] = [];
    let wakes = 0;
    const stop = activateStringViewBackgroundCompletions({
      session: { id: sessionId },
      requestRepaint: () => {},
      requestBackgroundResume: () => {
        wakes += 1;
      },
      isTurnBusy: () => false,
      getTranscriptEntries: () => entries,
      updateTranscript: (updater) => {
        entries = updater(entries);
      },
    });
    try {
      const res = await Bash.run(
        {
          id: "wake-call",
          name: "Bash",
          input: { command: "sleep 2.2 && printf woke", dangerouslyDisableSandbox: true },
        },
        mainContext(),
      );
      const id = shellIdOf(res);
      entries = [
        {
          id: "r_wake-call",
          kind: "tool",
          title: "Bash",
          input: JSON.stringify({ command: "sleep 2.2 && printf woke" }),
          text: String(res.content),
          isError: false,
          ...(res.meta ? { resultMeta: res.meta } : {}),
        },
      ];
      expect(hasBlockingSessionTask(sessionId)).toBe(false);

      await waitForTaskCompletion(id);
      expect(wakes).toBeGreaterThanOrEqual(1);
      const launchRow = entries[0];
      expect(entries).toHaveLength(1);

      emitQueue.drainForBoundary("turn_start", sessionId);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toBe(launchRow!);
      expect(rowsText(entries)).toContain(
        'Background command "sleep 2.2 && printf woke" completed (exit code 0)',
      );
    } finally {
      stop();
    }
  }, 15_000);
});

describe("7. Screen, background panel stop, Ctrl+O, and session resume", () => {
  test("shows a command as running until its call is answered, then as running in the background", async () => {
    const input = { command: "sleep 30", dangerouslyDisableSandbox: true };
    const pending = Bash.run({ id: "open-call", name: "Bash", input }, mainContext());
    while (listBackgroundTasks().length === 0) await Bun.sleep(1);
    await Bun.sleep(1_100);

    const open: TranscriptEntry = {
      id: "t_open-call",
      kind: "tool",
      title: "Bash",
      text: formatToolInput(input),
      startedAt: Date.now(),
    };
    expect(rowsText([open])).toMatch(/Running… \(\d+s\)/);
    expect(rowsText([open])).not.toContain("ctrl+b");

    const receipt = await pending;
    const settled = rowsText([bashResultRow("open-call", input, receipt)]);
    expect(settled).toContain("Running in the background (↓ to manage)");
    expect(settled).not.toContain("Running…");
  }, 15_000);

  test("keeps the launch row as it settled and tells the ending in a row of its own, live and after a resume", async () => {
    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const finishedInput = {
      command: "sleep 2.2 && printf 'row-%s\\n' 1 2 3",
      description: "Print three rows",
      dangerouslyDisableSandbox: true,
    };
    const unfinishedInput = { command: "sleep 30", dangerouslyDisableSandbox: true };
    let liveEntries: readonly TranscriptEntry[] = [];
    const stop = activateStringViewBackgroundCompletions({
      session: { id: sessionId },
      requestRepaint: () => {},
      isTurnBusy: () => true,
      getTranscriptEntries: () => liveEntries,
      updateTranscript: (updater) => {
        liveEntries = updater(liveEntries);
      },
    });

    await appendRecord(session, {
      type: "tool_call",
      ts: nowIso(),
      call_id: "call-fin",
      tool_name: "Bash",
      args: finishedInput,
    });
    const finRes = await Bash.run(
      { id: "call-fin", name: "Bash", input: finishedInput },
      mainContext(),
    );
    await appendRecord(session, {
      type: "tool_result",
      ts: nowIso(),
      call_id: "call-fin",
      result: finRes.content,
      is_error: false,
      ...(finRes.meta ? { meta: finRes.meta } : {}),
    });

    await appendRecord(session, {
      type: "tool_call",
      ts: nowIso(),
      call_id: "call-unfin",
      tool_name: "Bash",
      args: unfinishedInput,
    });
    const unfinRes = await Bash.run(
      { id: "call-unfin", name: "Bash", input: unfinishedInput },
      mainContext(),
    );
    await appendRecord(session, {
      type: "tool_result",
      ts: nowIso(),
      call_id: "call-unfin",
      result: unfinRes.content,
      is_error: false,
      ...(unfinRes.meta ? { meta: unfinRes.meta } : {}),
    });

    liveEntries = [
      bashResultRow("call-fin", finishedInput, finRes),
      bashResultRow("call-unfin", unfinishedInput, unfinRes),
    ];
    const launchRows = rowsText(liveEntries);
    try {
      await waitForTaskCompletion(shellIdOf(finRes));
      expect(rowsText(liveEntries)).toBe(launchRows);

      const drained = emitQueue.drainForBoundary("turn_start", sessionId);
      await Array.fromAsync(deliverNotificationRecords(host, drained.notifications));
      await enqueueWrite(sessionPathForCwd(session.storageCwd, session.id), async () => {});
    } finally {
      stop();
    }

    const live = rowsText(liveEntries);
    expect(live).toStartWith(launchRows);
    expect(live.slice(launchRows.length).trim()).toBe(
      `${Glyph.bullet} Background command "Print three rows" completed (exit code 0)`,
    );
    expect(live).not.toContain("row-1");

    const loadedWhileRunning = await loadSessionForResume(session.id, session.cwd);
    expect(rowsText(sessionRecordsToTranscript(loadedWhileRunning.records))).toBe(live);

    for (const shell of listBackground()) killBackground(shell.id);
    clearBackgroundTasks();

    const loadedCold = await loadSessionForResume(session.id, session.cwd);
    expect(rowsText(sessionRecordsToTranscript(loadedCold.records))).toBe(live);
  }, 15_000);

  test("lists a running command in the background panel from its first moment and stops it with x", async () => {
    const pidFile = join(root, "panel.pid");
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const input = {
      command: `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
      description: "Run panel fixture server",
      dangerouslyDisableSandbox: true,
    };
    const pendingRes = Bash.run({ id: "panel-call", name: "Bash", input }, mainContext());
    const pid = Number(await waitForFile(pidFile));

    const panelCtx: StringViewContext = {
      requestRender: () => {},
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 30,
    };
    const panel = createBackgroundTasksPanel(() => {});
    panel.mount?.(panelCtx);
    const renderedPanel = panel.render(100).map(stripAnsi).join("\n");
    expect(renderedPanel).toContain("Status:   running");
    expect(renderedPanel).toContain("panel.pid");
    expect(renderedPanel).toContain("x to stop");

    panel.handleKey?.({ name: "x", sequence: "x" } as KeyEventData);
    panel.unmount?.();

    const res = await pendingRes;
    const id = shellIdOf(res);
    const stoppedTask = await waitForTaskCompletion(id);
    expect(stoppedTask.status).toBe("killed");
    const stopDeadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < stopDeadline) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(25);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
    expect(stoppedTask.result?.content).toContain("Killed by user");
    expect(rowsText([bashResultRow("panel-call", input, res)])).not.toContain("Running…");
  }, 15_000);
});

describe("10. Interrupting a turn leaves running commands running", () => {
  test("interrupting a turn during the two-second wait detaches with a receipt and leaves the command running", async () => {
    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const turnController = new AbortController();
    const readyFile = join(root, "during-ready.txt");
    const outFile = join(root, "during-survived.txt");

    const dispatching = Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: turnController,
        toolCalls: [
          {
            id: "during-call",
            name: "Bash",
            input: {
              command: `printf 'ready' > ${JSON.stringify(readyFile)} && sleep 0.6 && printf 'survived-during' > ${JSON.stringify(outFile)}`,
              dangerouslyDisableSandbox: true,
            },
          },
        ],
        ctx: mainContext(),
        cancelled: () => turnController.signal.aborted,
      }),
    );

    await waitForFile(readyFile);
    const interruptedSnapshot = computeInterruptionResult({
      entries: [
        {
          id: "t_during-call",
          kind: "tool",
          title: "Bash",
          text: JSON.stringify({ command: "sleep 0.6" }),
          startedAt: Date.now(),
        },
      ],
      partialText: "",
      committedLen: 0,
      streamingId: null,
      currentTurnUserId: "u_1",
      showFeedback: true,
      partialIdFallback: "a_int",
      interruptId: "sys_int",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      nowIso: nowIso(),
    });
    expect(interruptedSnapshot.nextEntries[0]).toMatchObject({
      id: "r_during-call",
      isError: false,
      resultMeta: { kind: "bash", status: "background", main_command: true },
    });
    expect(interruptedSnapshot.nextEntries[1]?.kind).toBe("system");

    turnController.abort("user-cancel");
    for (const ctrl of host.activeToolAbortControllers) ctrl.abort("user-cancel");
    host.cancelled = true;

    const events = await dispatching;
    const completed = events.find((ev) => ev.kind === "tool_dispatch_complete");
    expect(completed?.kind === "tool_dispatch_complete" ? completed.isError : true).toBe(false);
    const id =
      completed?.kind === "tool_dispatch_complete" && completed.meta?.kind === "bash"
        ? completed.meta.shell_id
        : undefined;
    expect(typeof id).toBe("string");

    const task = await waitForTaskCompletion(id ?? "");
    expect(task.status).toBe("completed");
    expect(readFileSync(outFile, "utf8")).toBe("survived-during");
  }, 15_000);

  test("interrupting a turn after the two-second wait leaves the command running until it finishes", async () => {
    const session = new Session(sessionId, root);
    const host = makeHost(session);
    const turnController = new AbortController();
    const outFile = join(root, "after-survived.txt");

    const events = await Array.fromAsync(
      dispatchTurnToolCalls({
        host,
        controller: turnController,
        toolCalls: [
          {
            id: "after-call",
            name: "Bash",
            input: {
              command: `sleep 2.3 && printf 'survived-after' > ${JSON.stringify(outFile)}`,
              dangerouslyDisableSandbox: true,
            },
          },
        ],
        ctx: mainContext({ abortSignal: turnController.signal }),
        cancelled: () => turnController.signal.aborted,
      }),
    );
    const completed = events.find((ev) => ev.kind === "tool_dispatch_complete");
    const id =
      completed?.kind === "tool_dispatch_complete" && completed.meta?.kind === "bash"
        ? completed.meta.shell_id
        : undefined;

    turnController.abort("user-cancel");
    host.cancelled = true;

    const task = await waitForTaskCompletion(id ?? "");
    expect(task.status).toBe("completed");
    expect(readFileSync(outFile, "utf8")).toBe("survived-after");
  }, 15_000);
});
