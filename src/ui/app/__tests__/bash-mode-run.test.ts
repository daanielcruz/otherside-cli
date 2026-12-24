import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearBackgroundTasks, list } from "@/engine/background/tasks/background.ts";
import {
  get as backgroundController,
  callIds as backgroundControllerIds,
  FOREGROUND_PROGRESS_THRESHOLD_MS,
} from "@/engine/background/tasks/background-controllers.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { killBackground } from "@/engine/tools/builtins/background.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import {
  getShellSnapshotPath,
  resetShellSnapshotForTests,
} from "@/kernel/storage/shell-snapshot.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  handleSlashRef,
  recordPanelCommitRef,
  runningRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { activateStringViewBackgroundCompletions } from "@/ui/app/dispatch/string-view-background-completions.ts";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const CTRL_B_KEY = { name: "b", ctrl: true } as KeyEventData;
const ESCAPE_KEY = { name: "escape" } as KeyEventData;
const LONG_COMMAND = "printf started; sleep 30";
const LONG_INPUT = `<bash-input>${LONG_COMMAND}</bash-input>`;
const CAVEAT = "<local-command-caveat>";
const WAIT_LIMIT_MS = 6000;

const disposers: (() => Promise<void>)[] = [];

// The shell snapshot sources the user's shell configuration in a login shell, which
// takes a second or more. It is the same for every test here, so it is made once
// in a folder of the file's own and every test's commands use it.
const snapshotRoot = mkdtempSync(join(tmpdir(), "bash-mode-run-snapshot-"));

beforeAll(async () => {
  registerAllProviders();
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(snapshotRoot, "config");
  try {
    await getShellSnapshotPath();
  } finally {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  }
});

afterAll(() => {
  resetShellSnapshotForTests();
  removeScratch(snapshotRoot);
});

afterEach(async () => {
  setSystemTime();
  for (const dispose of disposers.splice(0)) await dispose();
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The rows the transcript draws for the command's line. */
function commandRows(): string[] {
  const row = getTranscriptEntries().find((entry) => entry.kind === "bash_input");
  const [settled] = row ? mapTranscriptEntries([row]) : [];
  return settled ? entryLines(settled, 110).map((line) => stripAnsi(line).trimEnd()) : [];
}

function commandStartedAt(): number {
  const row = getTranscriptEntries().find((entry) => entry.kind === "bash_input");
  return row?.startedAt ?? Date.now();
}

function commandSettled(): boolean {
  return getTranscriptEntries().some(
    (entry) => entry.kind === "bash_input" && entry.resultMeta !== undefined,
  );
}

/** The model-facing text the conversation holds, in order. */
function conversationText(session: Session): string {
  return JSON.stringify(session.messages);
}

/**
 * The real dispatch, turn loop and root key handler over a provider that only
 * replies: every request it receives is a turn the session started.
 */
function shellHarness() {
  const savedTmux = process.env.TMUX;
  delete process.env.TMUX;
  const savedTimeout = process.env.BASH_DEFAULT_TIMEOUT_MS;
  const root = mkdtempSync(join(tmpdir(), "bash-mode-run-"));
  const savedCwd = getTrackedCwd();
  setTrackedCwd(root);
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const savedRuntime = getRuntimeKind();
  setRuntimeKind("interactive");
  const provider = providers.get("anthropic");
  const session = new Session("bash-mode-run", root);
  const broker = new Broker(
    {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    {
      findModel: () => ({ provider: "anthropic" }),
      effortLevelsForModel: () => ["high"],
      defaultEffortForModel: () => "high",
      defaultModelForProvider: () => "claude-opus-5-5",
    },
  );
  const agent = new Agent({ session, broker, config: { ...DEFAULT_CONFIG, memoryRecall: false } });
  const requestBodies: string[] = [];
  const reply = async function* (): AsyncGenerator<ProviderEvent> {
    yield { kind: "message_start", id: `fixture-reply-${requestBodies.length}` };
    yield { kind: "text_delta", text: "fixture reply" };
    yield { kind: "message_stop", stop_reason: "stop" };
  };
  providers.register({
    ...provider,
    startStreamAttempt: (_ctx, body) => {
      requestBodies.push(JSON.stringify(body));
      return { events: reply(), abort: () => {} };
    },
  });
  sessionTitleActions.setAttempted(true);
  clearBackgroundTasks();
  emitQueue._resetForTests();
  transcriptStore.setState(() => ({ entries: [] }));
  setPromptText("");
  queueActions.clear();
  const previousRefs = {
    run: runSubmittedTurnRef.current,
    slash: handleSlashRef.current,
    submit: submitPromptRef.current,
    panel: recordPanelCommitRef.current,
  };
  const otherCalls = new Set(backgroundControllerIds());
  const commandController = () => {
    const id = backgroundControllerIds().find((candidate) => !otherCalls.has(candidate));
    return id === undefined ? undefined : backgroundController(id);
  };
  const ui = createStringViewSubmit({ session, broker, agent, version: "fixture", exit: () => {} });
  const transcript = new StringViewTranscript();
  const prompt = new StringViewPrompt(() => {});
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  const keys = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
    ui.cancel,
    ui.backgroundCurrentTool,
    ui.cancelLoop,
    ui.sendQueuedNow,
  );
  keys.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    currentFocus: () => prompt,
  });
  const deactivateCompletions = activateStringViewBackgroundCompletions({
    requestRepaint: () => {},
    requestBackgroundResume: ui.requestBackgroundResume,
  });
  disposers.push(async () => {
    deactivateCompletions();
    keys.unmount();
    if (runningRef.current) ui.cancel();
    await until(() => !runningRef.current, "the turn to end").catch(() => {});
    for (const task of list()) if (task.kind === "shell") killBackground(task.id);
    ui.dispose();
    runSubmittedTurnRef.current = previousRefs.run;
    handleSlashRef.current = previousRefs.slash;
    submitPromptRef.current = previousRefs.submit;
    recordPanelCommitRef.current = previousRefs.panel;
    await enqueueWrite(sessionPathForCwd(root, session.id), async () => {});
    broker.release();
    providers.register(provider);
    clearBackgroundTasks();
    emitQueue._resetForTests();
    queueActions.clear();
    setPromptText("");
    sessionTitleActions.setAttempted(false);
    setRuntimeKind(savedRuntime);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedTimeout === undefined) delete process.env.BASH_DEFAULT_TIMEOUT_MS;
    else process.env.BASH_DEFAULT_TIMEOUT_MS = savedTimeout;
    if (savedTmux !== undefined) process.env.TMUX = savedTmux;
    setTrackedCwd(savedCwd);
    removeScratch(root);
  });
  return {
    ui,
    keys,
    session,
    requestBodies,
    /** The background controller the running command is known by. */
    commandController,
    running: () =>
      until(
        () => runningRef.current && commandRows().length > 0 && commandController() !== undefined,
        "the command's row",
      ),
    turnEnded: () => until(() => !runningRef.current, "the turn to end"),
  };
}

describe("a `!` command typed in the prompt", () => {
  it("reads as plain Running… the background key leaves alone for its first 2s", async () => {
    const harness = shellHarness();
    harness.ui.submit(`!${LONG_COMMAND}`);
    await harness.running();
    setSystemTime(new Date(commandStartedAt() + FOREGROUND_PROGRESS_THRESHOLD_MS - 1));

    expect(commandRows()).toEqual([`! ${LONG_COMMAND}`, `${GUTTER_HEAD}Running…`]);
    harness.keys.handleKey(CTRL_B_KEY);
    expect(harness.commandController()?.isBackgrounded()).toBe(false);
    expect(commandRows()).toEqual([`! ${LONG_COMMAND}`, `${GUTTER_HEAD}Running…`]);

    setSystemTime();
    harness.keys.handleKey(ESCAPE_KEY);
    await until(commandSettled, "the command's row to settle");
  });

  it("past 2s shows its elapsed time and the background key, which moves it at once, and starts no reply", async () => {
    const harness = shellHarness();
    harness.ui.submit(`!${LONG_COMMAND}`);
    await harness.running();
    setSystemTime(new Date(Date.now() + FOREGROUND_PROGRESS_THRESHOLD_MS));

    expect(commandRows()).toEqual([
      `! ${LONG_COMMAND}`,
      `${GUTTER_HEAD}Running… (2s)`,
      `${GUTTER_CONT}(ctrl+b to run in background)`,
    ]);
    expect(harness.keys.handleKey(CTRL_B_KEY)).toBe(true);
    setSystemTime();
    await until(commandSettled, "the command's row to settle");
    await harness.turnEnded();
    await Bun.sleep(50);

    const [task] = list();
    expect(task?.kind).toBe("shell");
    expect(task?.status).toBe("running");
    expect(harness.requestBodies).toHaveLength(0);
    expect(commandRows()).toEqual([
      `! ${LONG_COMMAND}`,
      `${GUTTER_HEAD}Running in the background (↓ to manage)`,
    ]);
    const held = conversationText(harness.session);
    expect(occurrences(held, CAVEAT)).toBe(1);
    expect(held).toContain(LONG_INPUT);
    expect(held).toContain(
      `<bash-stdout>Command was manually backgrounded by user with ID: ${task?.id}. Output is being written to: `,
    );

    harness.ui.submit("what is it doing?");
    await until(() => harness.requestBodies.length === 1, "the next prompt's request");
    await harness.turnEnded();
    const [next] = harness.requestBodies;
    expect(occurrences(next ?? "", LONG_INPUT)).toBe(1);
    expect(next?.indexOf(LONG_INPUT)).toBeLessThan(next?.indexOf("what is it doing?") ?? -1);
  }, 10_000);

  it("past 2s shows what it printed over its elapsed time, with the background key under it", async () => {
    const harness = shellHarness();
    harness.ui.submit(`!${LONG_COMMAND}`);
    await harness.running();
    await until(() => commandRows()[1] === `${GUTTER_HEAD}started`, "the command's output");

    const [, , meter, hint] = commandRows();
    expect(meter).toMatch(new RegExp(`^${GUTTER_CONT}\\(\\d+s\\)$`));
    expect(hint).toBe(`${GUTTER_CONT}(ctrl+b to run in background)`);

    harness.keys.handleKey(ESCAPE_KEY);
    await until(commandSettled, "the command's row to settle");
  });

  it("moves to the background at its timeout, starts no reply, and the model reads its completion", async () => {
    const harness = shellHarness();
    process.env.BASH_DEFAULT_TIMEOUT_MS = "300";
    harness.ui.submit("!printf started; sleep 1");
    await until(commandSettled, "the command's row to settle");
    await harness.turnEnded();

    const [task] = list();
    expect(task?.status).toBe("running");
    expect(harness.requestBodies).toHaveLength(0);
    expect(commandRows()).toEqual([
      "! printf started; sleep 1",
      `${GUTTER_HEAD}Running in the background (↓ to manage)`,
    ]);
    expect(conversationText(harness.session)).toContain(
      `<bash-stdout>Command did not complete within its 1s timeout and was moved to the background (ID: ${task?.id}). Output is being written to: `,
    );

    await until(() => harness.requestBodies.length === 1, "the completion's turn");
    await harness.turnEnded();
    const [completion] = harness.requestBodies;
    expect(occurrences(completion ?? "", "<bash-input>printf started; sleep 1</bash-input>")).toBe(
      1,
    );
    expect(completion).toContain(`<task-id>${task?.id}</task-id>`);
    expect(completion).toContain("<status>completed</status>");
    expect(completion).toContain(
      'Background command \\"printf started; sleep 1\\" completed (exit code 0)',
    );
  }, 10_000);

  it("moves to the background at its timeout when it opens with a sleep", async () => {
    const harness = shellHarness();
    process.env.BASH_DEFAULT_TIMEOUT_MS = "300";
    harness.ui.submit("!sleep 30");
    await until(commandSettled, "the command's row to settle");
    await harness.turnEnded();

    const [task] = list();
    expect(task?.status).toBe("running");
    expect(harness.requestBodies).toHaveLength(0);
  });

  it("finishing in the foreground starts the reply, which reads its output", async () => {
    const harness = shellHarness();
    harness.ui.submit("!printf finished-fixture");
    await until(() => harness.requestBodies.length === 1, "the reply's request");
    await harness.turnEnded();

    expect(harness.requestBodies[0]).toContain("<bash-stdout>finished-fixture</bash-stdout>");
    expect(occurrences(harness.requestBodies[0] ?? "", CAVEAT)).toBe(0);
    expect(commandRows()).toEqual(["! printf finished-fixture", `${GUTTER_HEAD}finished-fixture`]);
  });

  for (const command of ["true", "cd ."]) {
    it(`finishing with no output after \`${command}\` says the command completed with no output`, async () => {
      const harness = shellHarness();
      harness.ui.submit(`!${command}`);
      await until(() => harness.requestBodies.length === 1, "the reply's request");
      await harness.turnEnded();

      expect(commandRows()).toEqual([
        `! ${command}`,
        `${GUTTER_HEAD}(Bash completed with no output)`,
      ]);
    });
  }

  it("stopped with Escape, starts no reply and the next prompt reads what it printed", async () => {
    const harness = shellHarness();
    harness.ui.submit(`!${LONG_COMMAND}`);
    await harness.running();

    expect(harness.keys.handleKey(ESCAPE_KEY)).toBe(true);
    expect(runningRef.current).toBe(false);
    await until(commandSettled, "the command's row to settle");
    await until(() => conversationText(harness.session).includes(LONG_INPUT), "the record");
    await Bun.sleep(50);

    expect(harness.requestBodies).toHaveLength(0);
    expect(list()).toHaveLength(0);
    const held = conversationText(harness.session);
    expect(occurrences(held, CAVEAT)).toBe(1);
    expect(held).toContain("Interrupted by user");

    harness.ui.submit("why did it stop?");
    await until(() => harness.requestBodies.length === 1, "the next prompt's request");
    await harness.turnEnded();
    expect(occurrences(harness.requestBodies[0] ?? "", LONG_INPUT)).toBe(1);
  });
});
