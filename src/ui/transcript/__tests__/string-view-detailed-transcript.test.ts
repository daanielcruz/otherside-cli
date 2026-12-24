import { afterEach, describe, expect, it } from "bun:test";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { AppState } from "@/store/app-store/types.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import {
  type StringComponent,
  StringContainer,
  type StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import {
  detailedTranscriptFooterText,
  StringViewDetailedTranscript,
} from "@/ui/transcript/string-view-detailed-transcript.ts";
import type { ToolEntryData } from "@/ui/transcript/string-view-tool.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";
import { transcriptInputAction } from "@/ui/transcript/string-view-transcript-input.ts";

const initialAppState: AppState = appStore.getState();
let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  appStore.setState(() => initialAppState);
  setPromptText("");
});

describe("StringViewDetailedTranscript", () => {
  it("hands its document to scrollback and keeps only the footer live", () => {
    const transcript = transcriptFixture(35);
    const reader = new StringViewDetailedTranscript(transcript);
    const { context, focus } = focusContext();
    reader.mount(context);
    cleanup = () => reader.unmount();

    dispatch({ type: "view/toggleTranscriptScreen" });
    expect(reader.isActive()).toBe(true);
    expect(focus.current()).toBe(reader);

    const document = plain(reader.snapshotScrollback(80));
    expect(document[0]).toMatch(/^─+ ctrl\+e to show 5 previous messages ─+$/);
    expect(document.join("\n")).not.toContain("entry-4\n");
    expect(document.join("\n")).toContain("entry-5");
    expect(document.join("\n")).toContain("entry-34");

    const live = plain(reader.render(80));
    expect(live).toHaveLength(4);
    expect(live[0]).toBe("");
    expect(live[1]).toBe("─".repeat(80));
    expect(live[2]).toBe(
      `  ${detailedTranscriptFooterText(false)}`.padEnd(80 - "verbose ".length) + "verbose ",
    );
    expect(live[3]).toBe("");

    expect(reader.handleKey(key("e", true))).toBe(true);
    expect(reader.takeScrollbackBatch(80).mode).toBe("reflow");
    const all = plain(reader.snapshotScrollback(80));
    expect(all[0]).toMatch(/^─+ ctrl\+e to hide 5 previous messages ─+$/);
    expect(all.join("\n")).toContain("entry-0");
    expect(plain(reader.render(80))[2]).toContain(detailedTranscriptFooterText(true));
  });

  it("holds the entries that existed when it opened", () => {
    const transcript = transcriptFixture(3);
    const reader = mountedReaderOver(transcript);
    reader.snapshotScrollback(80);

    transcript.append({ kind: "system", text: "arrived-later", isError: false });

    expect(reader.takeScrollbackBatch(80)).toEqual({ mode: "idle" });
    expect(plain(reader.render(80)).join("\n")).not.toContain("arrived-later");
  });

  it("keeps a running tool live and commits it once it settles", () => {
    const transcript = new StringViewTranscript();
    const running = toolEntry({ status: "running", elapsedMs: 1_000 });
    transcript.setEntries([{ kind: "system", text: "before-tool", isError: false }, running]);
    const reader = mountedReaderOver(transcript);

    expect(plain(reader.snapshotScrollback(80)).join("\n")).not.toContain("tool-probe");
    expect(plain(reader.render(80)).join("\n")).toContain("tool-probe");

    transcript.setEntries([
      { kind: "system", text: "before-tool", isError: false },
      toolEntry({ status: "ok" }),
    ]);
    const live = plain(reader.render(80));
    const batch = reader.takeScrollbackBatch(80);

    expect(live.join("\n")).not.toContain("tool-probe");
    expect(batch.mode).toBe("add");
    expect(plain(batch.mode === "add" ? batch.rows : []).join("\n")).toContain("tool-probe");
  });

  it("details whichever document its source hands it", () => {
    const agentEntries: SettledEntry[] = [
      { kind: "system", text: "agent-entry-0", isError: false },
      { kind: "system", text: "agent-entry-1", isError: false },
    ];
    const reader = new StringViewDetailedTranscript({
      currentEntries: () => agentEntries,
      isGrowing: () => true,
    });
    reader.mount(focusContext().context);
    cleanup = () => reader.unmount();
    dispatch({ type: "view/toggleTranscriptScreen" });

    const document = plain(reader.snapshotScrollback(80)).join("\n");
    expect(document).toContain("agent-entry-0");
    expect(document).toContain("agent-entry-1");
  });

  it.each([
    { growing: true, outcome: "keeps live the closing MCP calls of a growing conversation" },
    { growing: false, outcome: "archives the closing MCP calls of an ended conversation" },
  ])("$outcome", ({ growing }) => {
    const mcpCall = (id: string): SettledEntry => ({
      kind: "tool",
      data: {
        name: "mcp__probe__fetch",
        args: { id },
        status: "ok",
        payload: { kind: "preview", text: `${id} body` },
      },
    });
    const entries = [
      { kind: "system", text: "agent-entry-0", isError: false } as const,
      mcpCall("closing-0"),
      mcpCall("closing-1"),
    ];
    const reader = new StringViewDetailedTranscript({
      currentEntries: () => entries,
      isGrowing: () => growing,
    });
    reader.mount(focusContext().context);
    cleanup = () => reader.unmount();
    dispatch({ type: "view/toggleTranscriptScreen" });

    const live = plain(reader.render(80)).join("\n");
    const document = plain(reader.snapshotScrollback(80)).join("\n");
    expect(live.includes("closing-1 body")).toBe(growing);
    expect(document.includes("closing-1 body")).toBe(!growing);
  });

  it("shrinks the hints and the verbose label together on a narrow row", () => {
    const reader = mountedReader();

    expect(plain(reader.render(80))[2]).toBe(
      "  Showing detailed transcript · ctrl+o to toggle · ctrl+e to show all   verbose ",
    );
    expect(plain(reader.render(60))[2]).toBe(
      "  Showing detailed transcript · ctrl+o to toggle · c…verbose",
    );
  });

  it("takes every key while open so none reaches the prompt", () => {
    const reader = mountedReader();

    for (const name of ["j", "up", "space", "/", "a"]) {
      expect(reader.handleKey(key(name))).toBe(true);
    }
    expect(appStore.getState().view.transcriptScreen).toBe("detailed");
  });

  it("resets show-all on Ctrl+O and every dedicated exit", () => {
    const exits = [key("o", true), key("escape"), key("c", true), key("q")];
    for (const exit of exits) {
      appStore.setState(() => initialAppState);
      const transcript = transcriptFixture(35);
      const reader = new StringViewDetailedTranscript(transcript);
      const { context, focus } = focusContext();
      reader.mount(context);

      dispatch({ type: "view/toggleTranscriptScreen" });
      reader.handleKey(key("e", true));
      expect(appStore.getState().view.showAllTranscriptMessages).toBe(true);
      reader.handleKey(exit);

      expect(appStore.getState().view).toMatchObject({
        transcriptScreen: "prompt",
        showAllTranscriptMessages: false,
      });
      expect(focus.current()).toBeUndefined();
      reader.unmount();
    }
  });

  it("uses the literal footer text for both states", () => {
    expect(detailedTranscriptFooterText(false)).toBe(
      "Showing detailed transcript · ctrl+o to toggle · ctrl+e to show all",
    );
    expect(detailedTranscriptFooterText(true)).toBe(
      "Showing detailed transcript · ctrl+o to toggle · ctrl+e to collapse",
    );
  });
});

describe("string-view transcript input ownership", () => {
  it("leaves Ctrl+E and q with the prompt outside detailed", () => {
    expect(transcriptInputAction(key("e", true), "prompt")).toBeNull();
    expect(transcriptInputAction(key("q"), "prompt")).toBeNull();
    expect(transcriptInputAction(key("o", true), "prompt")).toBe("toggle-screen");
  });

  it("routes transcript bindings only when prompt or reader owns focus", () => {
    const transcript = transcriptFixture(35);
    const prompt = new StringViewPrompt();
    const promptScreen = new StringContainer();
    const marker: StringComponent = { render: () => ["PROMPT SCREEN"] };
    promptScreen.addChild(marker);
    promptScreen.addChild(prompt);
    const reader = new StringViewDetailedTranscript(transcript);
    const root = new StringViewRoot(
      promptScreen,
      prompt,
      transcript,
      reader,
      new StringViewAgentDocument(),
      new StringViewOverlayHost(),
    );
    const { context, focus } = focusContext();
    root.mount(context);
    cleanup = () => root.unmount();

    const overlayKeys: string[] = [];
    const overlay = {
      handleKey: (input: KeyEventData) => {
        overlayKeys.push(`${input.ctrl ? "ctrl+" : ""}${input.name ?? ""}`);
      },
    };
    focus.push(overlay);
    expect(route(root, focus, key("o", true))).toBe(true);
    expect(appStore.getState().view.transcriptScreen).toBe("prompt");
    expect(overlayKeys).toEqual(["ctrl+o"]);

    focus.pop(overlay);
    expect(route(root, focus, key("e", true))).toBe(true);
    expect(appStore.getState().view.transcriptScreen).toBe("prompt");
    expect(route(root, focus, key("o", true))).toBe(true);
    expect(appStore.getState().view.transcriptScreen).toBe("detailed");
    expect(focus.current()).toBe(reader);
    // The reader takes the screen from the transcript, so the document it replaces is
    // erased rather than diffed — the one case that earns a destructive reset.
    expect(root.takeScrollbackBatch(80)).toEqual({ mode: "switch", rows: [] });
    expect(plain(root.render(80)).join("\n")).not.toContain("PROMPT SCREEN");

    focus.push(overlay);
    expect(route(root, focus, key("e", true))).toBe(true);
    expect(appStore.getState().view.showAllTranscriptMessages).toBe(false);
    expect(overlayKeys).toEqual(["ctrl+o", "ctrl+e"]);

    focus.pop(overlay);
    expect(route(root, focus, key("e", true))).toBe(true);
    expect(appStore.getState().view.showAllTranscriptMessages).toBe(true);
    expect(route(root, focus, key("q"))).toBe(true);
    expect(appStore.getState().view).toMatchObject({
      transcriptScreen: "prompt",
      showAllTranscriptMessages: false,
    });
    expect(focus.current()).toBe(prompt);
    // Handing the screen back is the same swap in reverse, so it erases too.
    expect(root.takeScrollbackBatch(80).mode).toBe("switch");
    expect(plain(root.render(80)).join("\n")).toContain("PROMPT SCREEN");
  });
});

function mountedReader(): StringViewDetailedTranscript {
  return mountedReaderOver(transcriptFixture(35));
}

function mountedReaderOver(transcript: StringViewTranscript): StringViewDetailedTranscript {
  const reader = new StringViewDetailedTranscript(transcript);
  reader.mount(focusContext().context);
  cleanup = () => reader.unmount();
  dispatch({ type: "view/toggleTranscriptScreen" });
  return reader;
}

function toolEntry(data: Partial<ToolEntryData>): SettledEntry {
  return {
    kind: "tool",
    data: {
      name: "Bash",
      args: { command: "echo tool-probe" },
      status: "ok",
      payload: null,
      ...data,
    },
  };
}

function transcriptFixture(count: number): StringViewTranscript {
  const transcript = new StringViewTranscript();
  transcript.setEntries(
    Array.from({ length: count }, (_, index) => ({
      kind: "system" as const,
      text: `entry-${index}`,
      isError: false,
    })),
  );
  return transcript;
}

function focusContext(): { context: StringViewContext; focus: StringFocusStack } {
  const focus = new StringFocusStack();
  return {
    focus,
    context: {
      requestRender: () => {},
      pushFocus: (target) => focus.push(target),
      popFocus: (target) => focus.pop(target),
      currentFocus: () => focus.current(),
    },
  };
}

function route(root: StringComponent, focus: StringFocusStack, input: KeyEventData): boolean {
  return root.handleKey?.(input) === true || focus.route(input);
}

function key(name: string, ctrl = false): KeyEventData {
  return {
    kind: "key",
    fn: false,
    name,
    ctrl,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence: ctrl ? undefined : name,
    raw: undefined,
    isPasted: false,
  };
}

function plain(lines: readonly string[]): string[] {
  return lines.map(stripAnsi);
}
