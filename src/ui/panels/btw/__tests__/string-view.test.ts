import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import chalk from "chalk";
import {
  clearBtwTurns,
  completeBtwTurn,
  listBtwTurns,
  startBtwTurn,
} from "@/store/btw-store/index.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import * as clipboard from "@/ui/input/paste/clipboard.ts";
import { type BtwPanelProps, createBtwPanel } from "@/ui/panels/btw/string-view.ts";
import { Color } from "@/ui/theme/theme.ts";

const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

function makeKey(overrides: Partial<KeyEventData>): KeyEventData {
  return {
    kind: "key",
    fn: false,
    name: undefined,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence: undefined,
    raw: undefined,
    isPasted: false,
    ...overrides,
  };
}

function makeCtx(terminalRows = 24): { ctx: StringViewContext; renders: () => number } {
  let renderCount = 0;
  const ctx: StringViewContext = {
    requestRender: () => {
      renderCount += 1;
    },
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => terminalRows,
  };
  return { ctx, renders: () => renderCount };
}

function seedAnswered(count: number): void {
  for (let i = 1; i <= count; i += 1) {
    const turn = startBtwTurn(`Question ${i}`);
    completeBtwTurn(turn.id, {
      response: `Answer ${i}`,
      synthetic: false,
      status: "answered",
    });
  }
}

function plainLines(panel: ReturnType<typeof createBtwPanel>, width = 100): string[] {
  return panel.render(width).map((line) => stripAnsi(line));
}

function hintRow(panel: ReturnType<typeof createBtwPanel>, width = 100): string {
  return (plainLines(panel, width).at(-1) ?? "").trim();
}

let restoreClipboard: (() => void) | null = null;
const savedRecordCommit = recordPanelCommitRef.current;

afterEach(() => {
  restoreClipboard?.();
  restoreClipboard = null;
  recordPanelCommitRef.current = savedRecordCommit;
  clearBtwTurns();
});

describe("BtwPanel hint row", () => {
  it("shows only Esc to close on a lone failed question", () => {
    const t = startBtwTurn("Will fail");
    completeBtwTurn(t.id, {
      response: null,
      synthetic: false,
      status: "error",
      error: "Quota exceeded",
    });

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);
    expect(hintRow(panel)).toBe("Esc to close");
    panel.unmount?.();
  });

  it("shows only Esc to close on a lone pending question", () => {
    startBtwTurn("Still thinking");

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);
    expect(hintRow(panel)).toBe("Esc to close");
    panel.unmount?.();
  });

  it("shows copy, fork, and close on a lone real answer without browse or clear hints", () => {
    seedAnswered(1);

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);
    expect(hintRow(panel)).toBe("c to copy · f to fork · Esc to close");
    panel.unmount?.();
  });

  it("shows switch, copy, fork, clear, and close when earlier history exists", () => {
    seedAnswered(2);

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);
    expect(hintRow(panel)).toBe(
      "Shift+←/→ or [/] to switch · c to copy · f to fork · x to clear history · Esc to close",
    );
    panel.unmount?.();
  });

  it("omits f to fork when browsing an earlier entry", () => {
    seedAnswered(2);

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);
    panel.handleKey(makeKey({ name: "left", shift: true }));

    expect(hintRow(panel)).toBe(
      "Shift+←/→ or [/] to switch · c to copy · x to clear history · Esc to close",
    );
    panel.unmount?.();
  });

  it("adds ↑/↓ to scroll on overflow for both failed and answered turns", () => {
    const longError = Array.from({ length: 20 }, (_, i) => `Error line ${i + 1}`).join("\n");
    const failed = startBtwTurn("Long failure");
    completeBtwTurn(failed.id, {
      response: null,
      synthetic: false,
      status: "error",
      error: longError,
    });

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx(16);
    panel.mount?.(ctx);
    expect(hintRow(panel)).toBe("↑/↓ to scroll · Esc to close");
    panel.unmount?.();

    clearBtwTurns();
    const longAnswer = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of answer`).join("\n\n");
    const answered = startBtwTurn("Long answer");
    completeBtwTurn(answered.id, {
      response: longAnswer,
      synthetic: false,
      status: "answered",
    });
    const panel2 = createBtwPanel(() => {});
    panel2.mount?.(ctx);
    expect(hintRow(panel2)).toBe("↑/↓ to scroll · c to copy · f to fork · Esc to close");
    panel2.unmount?.();
  });
});

describe("BtwPanel key table", () => {
  it("closes on Esc, Enter, Space, Ctrl+C, and Ctrl+D and aborts pending work", () => {
    const closeKeys: KeyEventData[] = [
      makeKey({ name: "escape", sequence: "\x1b" }),
      makeKey({ name: "return", sequence: "\r" }),
      makeKey({ name: "space", sequence: " " }),
      makeKey({ name: "c", ctrl: true, sequence: "\x03" }),
      makeKey({ name: "d", ctrl: true, sequence: "\x04" }),
    ];

    for (const key of closeKeys) {
      clearBtwTurns();
      startBtwTurn("Pending question");
      let closed = 0;
      let aborted = 0;
      const panel = createBtwPanel(
        () => {
          closed += 1;
        },
        {
          forkAnswer: () => null,
          abortPending: () => {
            aborted += 1;
          },
        },
      );
      const { ctx } = makeCtx();
      panel.mount?.(ctx);
      panel.handleKey(key);
      expect(closed).toBe(1);
      expect(aborted).toBe(1);
      panel.unmount?.();
    }
  });

  it("ignores plain Left and Right arrows when earlier history exists", () => {
    seedAnswered(3);
    let closed = 0;
    const panel = createBtwPanel(() => {
      closed += 1;
    });
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    panel.handleKey(makeKey({ name: "left" }));
    expect(closed).toBe(0);
    expect(plainLines(panel).join("\n")).toContain("Answer 3");

    panel.handleKey(makeKey({ name: "right" }));
    expect(closed).toBe(0);
    expect(plainLines(panel).join("\n")).toContain("Answer 3");
    panel.unmount?.();
  });

  it("browses earlier exchanges with Shift+Left/Right, [/], and wrapping Tab/Shift+Tab up to 5 back", () => {
    seedAnswered(8);
    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    // Starts on live Answer 8
    expect(plainLines(panel).join("\n")).toContain("Answer 8");

    // Shift+Left steps back up to 5 (Answer 3), clamping at 5 back
    for (let i = 0; i < 7; i += 1) {
      panel.handleKey(makeKey({ name: "left", shift: true }));
    }
    expect(plainLines(panel).join("\n")).toContain("Answer 3");

    // Shift+Right steps forward back to Answer 8
    for (let i = 0; i < 7; i += 1) {
      panel.handleKey(makeKey({ name: "right", shift: true }));
    }
    expect(plainLines(panel).join("\n")).toContain("Answer 8");

    // '[' steps older, ']' steps newer
    panel.handleKey(makeKey({ sequence: "[" }));
    expect(plainLines(panel).join("\n")).toContain("Answer 7");
    panel.handleKey(makeKey({ sequence: "]" }));
    expect(plainLines(panel).join("\n")).toContain("Answer 8");

    // Tab wraps across [8, 7, 6, 5, 4, 3] -> back to 8
    panel.handleKey(makeKey({ name: "tab", sequence: "\t" }));
    expect(plainLines(panel).join("\n")).toContain("Answer 7");
    for (let i = 0; i < 4; i += 1) {
      panel.handleKey(makeKey({ name: "tab", sequence: "\t" }));
    }
    expect(plainLines(panel).join("\n")).toContain("Answer 3");
    panel.handleKey(makeKey({ name: "tab", sequence: "\t" }));
    expect(plainLines(panel).join("\n")).toContain("Answer 8");

    // Shift+Tab wraps in reverse from Answer 8 -> Answer 3 -> Answer 4
    panel.handleKey(makeKey({ name: "tab", shift: true }));
    expect(plainLines(panel).join("\n")).toContain("Answer 3");
    panel.handleKey(makeKey({ name: "tab", shift: true }));
    expect(plainLines(panel).join("\n")).toContain("Answer 4");

    panel.unmount?.();
  });

  it("allows f to fork only on the live real answer, never while browsing an earlier entry", () => {
    seedAnswered(2);
    const forked: Array<{ question: string; response: string }> = [];
    const commits: Array<{ panel: string; feedback: string }> = [];
    let closed = 0;
    recordPanelCommitRef.current = (panelName, feedback) => {
      commits.push({ panel: panelName, feedback });
    };
    const props: BtwPanelProps = {
      forkAnswer: (question, response) => {
        forked.push({ question, response });
        return "Forked";
      },
      abortPending: () => {},
    };

    const panel = createBtwPanel(() => {
      closed += 1;
    }, props);
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    // Browsing earlier entry: 'f' must do nothing
    panel.handleKey(makeKey({ sequence: "[" }));
    panel.handleKey(makeKey({ sequence: "f" }));
    expect(forked).toEqual([]);
    expect(closed).toBe(0);

    // Return to live real answer: 'f' forks and closes
    panel.handleKey(makeKey({ sequence: "]" }));
    panel.handleKey(makeKey({ sequence: "f" }));
    expect(forked).toEqual([{ question: "Question 2", response: "Answer 2" }]);
    expect(commits).toEqual([{ panel: "btw", feedback: "Forked" }]);
    expect(closed).toBe(1);
    panel.unmount?.();
  });

  it("copies with c and shows green Copied to clipboard feedback for 2 seconds", async () => {
    const copiedTexts: string[] = [];
    const spy = spyOn(clipboard, "writeTextToClipboard").mockImplementation(async (text) => {
      copiedTexts.push(text);
      return true;
    });
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      scheduled.push({ fn, ms: ms ?? 0 });
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    restoreClipboard = () => {
      spy.mockRestore();
      timeoutSpy.mockRestore();
    };

    seedAnswered(2);
    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    // Copy works while browsing an earlier entry too
    panel.handleKey(makeKey({ sequence: "[" }));
    panel.handleKey(makeKey({ sequence: "c" }));
    await Promise.resolve();
    await Promise.resolve();

    expect(copiedTexts).toEqual(["Answer 1"]);
    const rawHint = panel.render(100).at(-1) ?? "";
    expect(rawHint).toContain(
      renderTextWithStyles("Copied to clipboard", { color: Color.success }),
    );
    expect(scheduled.some((entry) => entry.ms === 2_000)).toBe(true);

    // Firing the 2s timer restores the normal hint row
    scheduled.find((entry) => entry.ms === 2_000)?.fn();
    expect(hintRow(panel)).toBe(
      "Shift+←/→ or [/] to switch · c to copy · x to clear history · Esc to close",
    );

    panel.unmount?.();
  });

  it("clears earlier history with x only when earlier history exists", () => {
    seedAnswered(3);
    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    panel.handleKey(makeKey({ sequence: "x" }));
    expect(listBtwTurns()).toHaveLength(1);
    expect(listBtwTurns()[0]?.response).toBe("Answer 3");
    expect(hintRow(panel)).toBe("c to copy · f to fork · Esc to close");

    // Pressing x on a lone turn does nothing
    panel.handleKey(makeKey({ sequence: "x" }));
    expect(listBtwTurns()).toHaveLength(1);
    panel.unmount?.();
  });

  it("scrolls overflowing answers by 3 lines per Up/Down press", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Row ${i + 1}`).join("\n\n");
    const t = startBtwTurn("Scroll test");
    completeBtwTurn(t.id, { response: lines, synthetic: false, status: "answered" });

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx(16);
    panel.mount?.(ctx);

    const before = plainLines(panel).join("\n");
    expect(before).toContain("Row 1");

    panel.handleKey(makeKey({ name: "down" }));
    const afterDown = plainLines(panel).join("\n");
    expect(afterDown).not.toContain("Row 1\n");

    panel.handleKey(makeKey({ name: "up" }));
    const afterUp = plainLines(panel).join("\n");
    expect(afterUp).toContain("Row 1");
    panel.unmount?.();
  });
});

describe("BtwPanel Markdown rendering", () => {
  it("renders answered responses with the Markdown renderer", () => {
    const t = startBtwTurn("Format example");
    completeBtwTurn(t.id, {
      response: "Use **bold text** and `inlineCode`:\n\n- first item\n- second item",
      synthetic: false,
      status: "answered",
    });

    const panel = createBtwPanel(() => {});
    const { ctx } = makeCtx();
    panel.mount?.(ctx);

    const raw = panel.render(100).join("\n");
    const plain = plainLines(panel).join("\n");
    expect(plain).toContain("Use bold text and inlineCode:");
    expect(plain).not.toContain("**bold text**");
    expect(plain).toContain("- first item");
    expect(raw).not.toBe(plain);
    panel.unmount?.();
  });
});
