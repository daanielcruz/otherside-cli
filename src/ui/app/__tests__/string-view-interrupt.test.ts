import { afterEach, describe, expect, test } from "bun:test";
import {
  answerParkedTask,
  clear as clearBackgroundTasks,
  get as getBackgroundTask,
  setTaskParked,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import {
  getPromptText,
  promptStore,
  setPromptMenuOpen,
  setPromptText,
} from "@/store/prompt/index.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { runningRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const initialAppState = appStore.getState();
const mountedRoots: StringViewRoot[] = [];

const ESCAPE = { name: "escape" } as KeyEventData;
const CTRL_C = { name: "c", ctrl: true } as KeyEventData;

function mountedRoot(cancelTurn: () => boolean, cancelLoop?: () => boolean): StringViewRoot {
  const transcript = new StringViewTranscript();
  const prompt = new StringViewPrompt();
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  const root = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
    cancelTurn,
    undefined,
    cancelLoop,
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

afterEach(() => {
  for (const root of mountedRoots) root.unmount();
  mountedRoots.length = 0;
  runningRef.current = false;
  setPromptText("");
  setPromptMenuOpen(false);
  appStore.setState(() => initialAppState);
  clearBackgroundTasks();
  emitQueue._resetForTests();
  transcriptActions.clear();
});

/**
 * A turn keeps `runningRef` raised while it unwinds, so the flag outlives the
 * guard the cancel path actually checks. The key must follow what happened, not
 * what the flag says: consuming a press that aborted nothing reads as a dead
 * keyboard and is why a stuck turn gets hammered with Escape.
 */
describe("interrupting a turn only claims the key when it aborts one", () => {
  test("escape is consumed when a turn was aborted", () => {
    let calls = 0;
    const root = mountedRoot(() => {
      calls += 1;
      return true;
    });
    runningRef.current = true;

    expect(root.handleKey(ESCAPE)).toBe(true);
    expect(calls).toBe(1);
  });

  test("Escape stops the main turn without clearing a draft, then falls through during teardown", () => {
    let attempts = 0;
    const root = mountedRoot(() => ++attempts === 1);
    runningRef.current = true;
    setPromptText("DRAFT_573");

    expect(root.handleKey(ESCAPE)).toBe(true);
    expect(getPromptText()).toBe("DRAFT_573");
    expect(promptStore.getState().notice).toBeNull();
    expect(root.handleKey(ESCAPE)).toBe(false);
    expect(attempts).toBe(2);
  });

  test("Ctrl+C leaves a draft to its editor before it stops the main turn", () => {
    let attempts = 0;
    const root = mountedRoot(() => {
      attempts += 1;
      return true;
    });
    runningRef.current = true;
    setPromptText("DRAFT_573");

    expect(root.handleKey(CTRL_C)).toBe(false);
    expect(attempts).toBe(0);
    setPromptText("");
    expect(root.handleKey(CTRL_C)).toBe(true);
    expect(attempts).toBe(1);
  });

  for (const key of [ESCAPE, CTRL_C]) {
    const name = key === ESCAPE ? "Escape" : "Ctrl+C";
    test(`${name} leaves the draft to its editor when no main turn owns it`, () => {
      const unexpected = (): never => {
        throw new Error("unexpected interruption");
      };
      const root = mountedRoot(unexpected, unexpected);
      setPromptText("draft");
      expect(root.handleKey(key)).toBe(false);
      runningRef.current = true;
      setPromptMenuOpen(true);
      expect(root.handleKey(key)).toBe(false);
      setPromptMenuOpen(false);
      dispatch({ type: "view/setViewingAgent", id: "worker" });
      expect(root.handleKey(key)).toBe(false);
    });
  }

  test("escape falls through when there was no turn left to abort", () => {
    let calls = 0;
    const root = mountedRoot(() => {
      calls += 1;
      return false;
    });
    runningRef.current = true;

    expect(root.handleKey(ESCAPE)).toBe(false);
    expect(calls).toBe(1);
  });

  test("ctrl+c follows the same rule", () => {
    const root = mountedRoot(() => false);
    runningRef.current = true;

    expect(root.handleKey(CTRL_C)).toBe(false);
  });

  test("no interrupt is attempted while nothing is running", () => {
    let calls = 0;
    const root = mountedRoot(() => {
      calls += 1;
      return true;
    });

    root.handleKey(ESCAPE);
    expect(calls).toBe(0);
  });
});

describe("Ctrl+C at an idle prompt", () => {
  function backgroundAgent(description: string): string {
    return startTask({
      parentToolCallId: `call-${description}`,
      agentName: "worker",
      description,
      isBackgrounded: true,
    }).id;
  }

  function answeredAgent(description: string): string {
    const id = backgroundAgent(description);
    setTaskParked(id, true);
    answerParkedTask(id, "Started.");
    return id;
  }

  function stoppedNotices(): number {
    return getTranscriptEntries().filter((entry) => entry.text.includes("everyAgentStopped"))
      .length;
  }

  test("stops every background agent, those that answered included", () => {
    const working = backgroundAgent("Reads the code");
    const answered = answeredAgent("Serves the preview");

    mountedRoot(() => false).handleKey(CTRL_C);

    expect(getBackgroundTask(working)?.status).toBe("killed");
    expect(getBackgroundTask(answered)?.status).toBe("killed");
    expect(stoppedNotices()).toBe(1);
  });

  test("says in the conversation that all background agents stopped, on a stop-coloured bullet", () => {
    backgroundAgent("Reads the code");
    mountedRoot(() => false).handleKey(CTRL_C);
    const notice = getTranscriptEntries().find((entry) => entry.kind === "task_notice");
    if (notice === undefined) throw new Error("no notice");
    const [row] = entryLines({ kind: "task_notice", text: notice.text, isError: false }, 80);
    expect(stripAnsi(row ?? "").trimEnd()).toBe(`${Glyph.bullet} All background agents stopped`);
    expect(row).toContain(renderTextWithStyles(`${Glyph.bullet} `, { color: Color.error }));
  });

  test("leaves the press to the exit ladder", () => {
    backgroundAgent("Reads the code");
    expect(mountedRoot(() => false).handleKey(CTRL_C)).toBe(false);
  });

  test("adds nothing when no agent is alive", () => {
    mountedRoot(() => false).handleKey(CTRL_C);
    expect(stoppedNotices()).toBe(0);
  });

  test("Escape leaves the background agents running", () => {
    const working = backgroundAgent("Reads the code");
    mountedRoot(() => false).handleKey(ESCAPE);
    expect(getBackgroundTask(working)?.status).toBe("running");
  });

  test("stops only the turn while one runs", () => {
    const working = backgroundAgent("Reads the code");
    runningRef.current = true;
    mountedRoot(() => true).handleKey(CTRL_C);
    expect(getBackgroundTask(working)?.status).toBe("running");
  });
});
