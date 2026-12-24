import { afterEach, describe, expect, test } from "bun:test";
import {
  clear as clearBackgroundTasks,
  completeTask,
  get as getBackgroundTask,
  resetEmitThrottleForTests,
  startTask,
} from "@/engine/background/tasks/background.ts";
import {
  enrollWorkflowTask,
  resetWorkflowTasksForTests,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { promptStore } from "@/store/prompt/index.ts";
import {
  clearStopConfirm,
  setStopConfirmHoldForTests,
  stopConfirmStore,
} from "@/store/stop-confirm/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const initialAppState = appStore.getState();
const initialPromptState = promptStore.getState();

const mountedRoots: StringViewRoot[] = [];

function mountedRoot(prompt = new StringViewPrompt()): StringViewRoot {
  const transcript = new StringViewTranscript();
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  const root = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
  );
  root.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    currentFocus: () => prompt,
  });
  mountedRoots.push(root);
  return root;
}

function runningAgent(callId: string, parentTaskId?: string): ReturnType<typeof startTask> {
  return startTask({
    parentToolCallId: callId,
    ...(parentTaskId !== undefined ? { parentTaskId } : {}),
    agentName: "sample-agent",
    agentId: "general-purpose",
    description: "sample work",
    isBackgrounded: true,
  });
}

function runningShell(callId: string): ReturnType<typeof startTask> {
  return startTask({
    parentToolCallId: callId,
    agentName: "shell",
    kind: "shell",
    description: "sleep 600",
    isBackgrounded: true,
  });
}

function runningWorkflow(id: string): void {
  enrollWorkflowTask({
    id,
    type: "local_workflow",
    status: "running",
    parentToolCallId: `tool-${id}`,
    workflowRunId: `run-${id}`,
    cwd: "/tmp",
    sessionId: "session-1",
    workflowName: id,
    description: `${id} description`,
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: Date.now(),
    abortController: new AbortController(),
  } as WorkflowTaskLifecycle);
}

const X_KEY = { name: "x", sequence: "x" } as KeyEventData;
const CTRL_X_KEY = { name: "x", ctrl: true } as KeyEventData;
const CTRL_K_KEY = { name: "k", ctrl: true } as KeyEventData;

afterEach(() => {
  for (const root of mountedRoots) root.unmount();
  mountedRoots.length = 0;
  setStopConfirmHoldForTests(3_000);
  clearStopConfirm();
  appStore.setState(() => initialAppState);
  promptStore.setState(() => initialPromptState);
  clearBackgroundTasks();
  resetWorkflowTasksForTests();
  resetEmitThrottleForTests();
  emitQueue._resetForTests();
});

describe("stop-all chord", () => {
  test("reaches the fleet from the chat, with no row focused", () => {
    const agent = runningAgent("call-stop-all-from-chat");
    const shell = runningShell("call-stop-all-shell");
    const root = mountedRoot();

    expect(root.handleKey(CTRL_X_KEY)).toBe(true);
    expect(root.handleKey(CTRL_K_KEY)).toBe(true);

    expect(getBackgroundTask(agent.id)?.status).toBe("killed");
    // The hint promises agents; a background shell keeps running.
    expect(getBackgroundTask(shell.id)?.status).toBe("running");
  });

  test("a key that finishes neither half of the chord lets the prefix go", () => {
    const agent = runningAgent("call-stop-all-abandoned");
    const root = mountedRoot();

    root.handleKey(CTRL_X_KEY);
    root.handleKey({ name: "a", sequence: "a" } as KeyEventData);
    root.handleKey(CTRL_K_KEY);

    expect(getBackgroundTask(agent.id)?.status).toBe("running");
  });

  test("stops running agents outside the focused document tree", () => {
    const focusedRoot = runningAgent("call-stop-all-focused-root");
    const focusedChild = runningAgent("call-stop-all-focused-child", focusedRoot.id);
    const hiddenRoot = runningAgent("call-stop-all-hidden-root");
    dispatch({ type: "view/setViewingAgent", id: focusedChild.id });
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 2 });

    expect(root.handleKey(CTRL_X_KEY)).toBe(true);
    expect(root.handleKey(CTRL_K_KEY)).toBe(true);

    expect(getBackgroundTask(focusedRoot.id)?.status).toBe("killed");
    expect(getBackgroundTask(focusedChild.id)?.status).toBe("killed");
    expect(getBackgroundTask(hiddenRoot.id)?.status).toBe("killed");
  });
});

/**
 * The stop key is a two-stage gesture on an agent row: the first press stops
 * the run and arms the row, the second press closes it. Focus must follow the
 * rows: none left → back to the prompt; some left → the selection clamps onto them.
 */
describe("two-stage stop on the focused agent row", () => {
  test("the first press stops the run, arms the row, and keeps focus on it", () => {
    const task = runningAgent("call-kill-focus-1");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);

    expect(getBackgroundTask(task.id)?.status).toBe("killed");
    expect(getBackgroundTask(task.id)?.stoppedByUser).toBe(true);
    expect(stopConfirmStore.getState()).toEqual({ taskId: task.id, justStopped: true });
    expect(appStore.getState().view.panelFocused).toBe(true);
  });

  test("the second press closes the row and returns focus to the prompt", () => {
    const task = runningAgent("call-kill-focus-2");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);
    expect(root.handleKey(X_KEY)).toBe(true);

    expect(getBackgroundTask(task.id)).toBeUndefined();
    expect(stopConfirmStore.getState().taskId).toBeNull();
    expect(appStore.getState().view.panelFocused).toBe(false);
  });

  test("a settled row arms without a stop and the second press closes it", () => {
    const task = runningAgent("call-kill-focus-3");
    runningAgent("call-kill-focus-3b");
    completeTask(task.id, { content: "done", isError: false });
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);
    expect(stopConfirmStore.getState()).toEqual({ taskId: task.id, justStopped: false });
    expect(root.handleKey(X_KEY)).toBe(true);

    expect(getBackgroundTask(task.id)).toBeUndefined();
    expect(appStore.getState().view.panelFocused).toBe(true);
  });

  test("closing an agent with a workflow still listed clamps the selection", () => {
    runningAgent("call-kill-focus-4");
    runningWorkflow("wf-kill-focus");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);
    expect(root.handleKey(X_KEY)).toBe(true);

    const view = appStore.getState().view;
    expect(view.panelFocused).toBe(true);
    expect(view.panelSelection).toBe(0);
  });

  test("x on main types instead of stopping the agent", () => {
    const agent = runningAgent("call-kill-focus-5");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 0 });

    expect(root.handleKey(X_KEY)).toBe(false);
    expect(appStore.getState().view.panelFocused).toBe(false);
    expect(getBackgroundTask(agent.id)?.status).toBe("running");
  });

  test("navigating to another row disarms the confirmation", () => {
    runningAgent("call-kill-focus-6");
    runningAgent("call-kill-focus-6b");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);
    expect(stopConfirmStore.getState().taskId).not.toBeNull();
    expect(root.handleKey({ name: "down" } as KeyEventData)).toBe(true);

    expect(stopConfirmStore.getState().taskId).toBeNull();
  });
});

/** Rows can also leave on their own — the reader must never stay on an empty strip. */
describe("reactive panel focus", () => {
  test("keeps the selected workflow when agent rows are inserted before it", () => {
    runningAgent("call-workflow-survivor-first");
    runningWorkflow("wf-survivor");
    mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 2 });

    resetEmitThrottleForTests();
    runningAgent("call-workflow-survivor-second");

    expect(appStore.getState().view.panelSelection).toBe(3);
  });

  test("the last agent finishing keeps its row and the panel focus until eviction", () => {
    const task = runningAgent("call-kill-focus-7");
    mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    // The start's emit leaves the throttle window open; reset so the
    // completion notifies its subscribers synchronously.
    resetEmitThrottleForTests();
    completeTask(task.id, { content: "done", isError: false });

    // The settled row stays on the strip — it is the door back to the run.
    expect(appStore.getState().view.panelFocused).toBe(true);

    resetEmitThrottleForTests();
    clearBackgroundTasks();
    expect(appStore.getState().view.panelFocused).toBe(false);
  });

  test("the hold expiring over the last stopped row keeps the settled row focused", async () => {
    setStopConfirmHoldForTests(10);
    runningAgent("call-kill-focus-8");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey(X_KEY)).toBe(true);
    expect(appStore.getState().view.panelFocused).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(stopConfirmStore.getState().taskId).toBeNull();
    expect(appStore.getState().view.panelFocused).toBe(true);
  });
});

function mountedChat() {
  const prompt = new StringViewPrompt();
  const root = mountedRoot(prompt);
  function press(bytes: string): void {
    const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, bytes);
    for (const event of events) {
      if (event.kind === "key" && !root.handleKey(event)) prompt.handleKey(event);
    }
  }
  return { prompt, press };
}

describe("typing with an agent row focused", () => {
  test("an insertable key releases the rows and falls through to the prompt", () => {
    const task = runningAgent("call-doc-typing-1");
    dispatch({ type: "view/setViewingAgent", id: task.id });
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey({ name: "h", sequence: "h" } as KeyEventData)).toBe(false);
    expect(appStore.getState().view.panelFocused).toBe(false);
    expect(appStore.getState().view.viewingAgentId).toBe(task.id);
  });

  for (const status of ["running", "completed"] as const) {
    test(`x types into the selected ${status} agent's open document`, () => {
      const agent = runningAgent(`call-viewed-${status}`);
      const { prompt, press } = mountedChat();
      press("\x1b[B\x1b[B\r");
      if (status === "completed") completeTask(agent.id, { content: "done", isError: false });

      press("x");

      expect(prompt.getText()).toBe("x");
      expect(appStore.getState().view.viewingAgentId).toBe(agent.id);
      expect(appStore.getState().view.panelFocused).toBe(false);
      expect(getBackgroundTask(agent.id)?.status).toBe(status);
      expect(stopConfirmStore.getState().taskId).toBeNull();
    });

    test(`returning from a ${status} agent delivers the first key to main exactly once`, () => {
      const agent = runningAgent(`call-return-${status}`);
      const { prompt, press } = mountedChat();

      press("\x1b[B\x1b[B\r");
      expect(appStore.getState().view.viewingAgentId).toBe(agent.id);
      if (status === "completed") completeTask(agent.id, { content: "done", isError: false });
      press("\x1b[A\r");
      expect(appStore.getState().view).toMatchObject({
        viewingAgentId: null,
        panelSelection: 0,
        panelFocused: true,
      });
      press("d");
      expect(prompt.getText()).toBe("d");
      expect(appStore.getState().view.panelFocused).toBe(false);
    });
  }

  for (const { input, text } of [
    { input: "X", text: "X" },
    { input: "\x1b[200~x\x1b[201~", text: "x" },
    { input: "\x1b[200~x paste\x1b[201~", text: "x paste" },
  ]) {
    test(`shifted or pasted text '${text}' does not stop the selected agent`, () => {
      const agent = runningAgent("call-doc-text");
      const { prompt, press } = mountedChat();
      press("\x1b[B\x1b[B");
      expect(appStore.getState().view.panelSelection).toBe(1);

      press(input);
      expect(prompt.getText()).toBe(text);
      expect(appStore.getState().view.panelFocused).toBe(false);
      expect(getBackgroundTask(agent.id)?.status).toBe("running");
      expect(stopConfirmStore.getState().taskId).toBeNull();
    });
  }

  test("x stops a different selected agent without leaving the open document", () => {
    const viewed = runningAgent("call-viewed");
    const selected = runningAgent("call-child", viewed.id);
    const { prompt, press } = mountedChat();
    press("\x1b[B\x1b[B\r\x1b[B");
    expect(appStore.getState().view.panelSelection).toBe(2);

    press("x");
    expect(prompt.getText()).toBe("");
    expect(appStore.getState().view.viewingAgentId).toBe(viewed.id);
    expect(getBackgroundTask(viewed.id)?.status).toBe("running");
    expect(getBackgroundTask(selected.id)?.status).toBe("killed");
    expect(stopConfirmStore.getState().taskId).toBe(selected.id);
  });

  test("escape blurs the rows first and only then closes the document", () => {
    const task = runningAgent("call-doc-esc-1");
    dispatch({ type: "view/setViewingAgent", id: task.id });
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey({ name: "escape" } as KeyEventData)).toBe(true);
    expect(appStore.getState().view.panelFocused).toBe(false);
    expect(appStore.getState().view.viewingAgentId).toBe(task.id);
  });
});

describe("agent row actions", () => {
  for (const letter of ["f", "k"]) {
    test(`${letter} types into main without opening or stopping the selected agent`, () => {
      const task = runningAgent(`call-strip-${letter}`);
      runningAgent(`call-strip-${letter}-sibling`);
      const { prompt, press } = mountedChat();
      press("\x1b[B\x1b[B");

      press(letter);

      expect(prompt.getText()).toBe(letter);
      expect(appStore.getState().view.viewingAgentId).toBeNull();
      expect(appStore.getState().view.panelFocused).toBe(false);
      expect(getBackgroundTask(task.id)?.status).toBe("running");
      expect(stopConfirmStore.getState().taskId).toBeNull();
    });
  }

  test("Enter opens the selected agent's document and keeps the cursor on the rows", () => {
    const task = runningAgent("call-strip-enter-open");
    const root = mountedRoot();
    dispatch({ type: "view/setPanelFocused", focused: true });
    dispatch({ type: "view/setPanelSelection", value: 1 });

    expect(root.handleKey({ name: "return" } as KeyEventData)).toBe(true);

    expect(appStore.getState().view.viewingAgentId).toBe(task.id);
    expect(appStore.getState().view.panelFocused).toBe(true);
    expect(getBackgroundTask(task.id)?.status).toBe("running");
  });
});
