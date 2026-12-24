import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { HeldItem } from "@/engine/folder-trust/held-content.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { FolderTrustSituation } from "@/ui/panels/folder-trust/content.ts";
import {
  createFolderTrustPanel,
  type FolderTrustAnswer,
} from "@/ui/panels/folder-trust/string-view.ts";

const FOLDER = "/work/projects/sample-app";
const SETTINGS = `${FOLDER}/.otherside/settings.json`;
const SHOWN_SETTINGS = join(".otherside", "settings.json");

const HELD: HeldItem[] = [
  { kind: "allow_rule", path: SETTINGS, rule: "Read(/etc/**)" },
  { kind: "allow_rule", path: SETTINGS, rule: "Bash(npm test:*)" },
  { kind: "allow_rule", path: SETTINGS, rule: "Bash(git status)" },
  { kind: "extra_folder", path: SETTINGS, folder: "../shared" },
  { kind: "extra_folder", path: SETTINGS, folder: "/opt/tools" },
  {
    kind: "hook",
    path: SETTINGS,
    event: "sessionStart",
    matcher: "",
    type: "command",
    command: "echo hi",
  },
  { kind: "plugin_enabled", path: SETTINGS, plugin: "sample@market" },
];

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
    sequence: name.length === 1 && !ctrl ? name : undefined,
    raw: undefined,
    isPasted: false,
  };
}

function openPanel(situation: FolderTrustSituation, items: readonly HeldItem[] = []) {
  const answers: FolderTrustAnswer[] = [];
  let closed = 0;
  const panel = createFolderTrustPanel(() => closed++, {
    folder: FOLDER,
    situation,
    items,
    onDone: (answer) => answers.push(answer),
  });
  panel.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => 40,
  });
  const shown = (width = 80) => panel.render(width).map((line) => stripAnsi(line).trimEnd());
  const press = (...keys: KeyEventData[]) => {
    for (const each of keys) panel.handleKey(each);
  };
  const selected = () =>
    shown()
      .find((line) => line.includes("❯"))
      ?.trim();
  return { panel, answers, shown, press, selected, closedCount: () => closed };
}

function waitForLastFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

describe("folder trust question at start", () => {
  it("draws the folder, the safety check and the two answers at 80 columns", () => {
    const { shown } = openPanel("start");

    expect(shown(80)).toEqual([
      "",
      "─".repeat(80),
      " Accessing workspace:",
      "",
      " /work/projects/sample-app",
      "",
      " Quick safety check: Is this a project you created or one you trust? (Like your",
      " own code, a well-known open source project, or work from your team). If not,",
      " take a moment to review what's in this folder first.",
      "",
      " Otherside'll be able to read, edit, and execute files here.",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " Enter to confirm · Esc to cancel",
      "",
    ]);
  });

  it("rewraps to 120 columns", () => {
    const { shown } = openPanel("start");

    expect(shown(120).slice(1, 8)).toEqual([
      "─".repeat(120),
      " Accessing workspace:",
      "",
      " /work/projects/sample-app",
      "",
      " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source",
      " project, or work from your team). If not, take a moment to review what's in this folder first.",
    ]);
  });

  it("lists the allow rules and extra folders the folder would apply, narrow and absolute first", () => {
    const { shown } = openPanel("start", HELD);

    expect(shown(100).slice(10, 16)).toEqual([
      " Otherside'll be able to read, edit, and execute files here.",
      "",
      ` ⚠ This folder pre-approves 3 tool permissions in ${SHOWN_SETTINGS}:`,
      "   Bash(npm test:*), Bash(git status), and Read(/etc/**)",
      ` ⚠ This folder adds 2 directories to the workspace in ${SHOWN_SETTINGS}:`,
      "   /opt/tools and ../shared",
    ]);
    expect(shown(100)[16]).toBe(
      " These will apply without asking. Only proceed if you trust this configuration.",
    );
  });

  it("ignores digits, letters, space and tab, and moves with arrows, j/k and ctrl+n/ctrl+p, wrapping", () => {
    const { press, selected, answers } = openPanel("start");

    press(key("1"), key("2"), key("y"), key("n"), key("space"), key("tab"));
    expect(selected()).toBe("❯ No, exit");
    expect(answers).toEqual([]);

    press(key("up"));
    expect(selected()).toBe("❯ Yes, I trust this folder");
    press(key("down"));
    expect(selected()).toBe("❯ No, exit");
    press(key("j"));
    expect(selected()).toBe("❯ Yes, I trust this folder");
    press(key("k"));
    expect(selected()).toBe("❯ No, exit");
    press(key("n", true));
    expect(selected()).toBe("❯ Yes, I trust this folder");
    press(key("p", true));
    expect(selected()).toBe("❯ No, exit");
  });

  it("answers trust from the Yes row and closes", () => {
    const { press, answers, closedCount } = openPanel("start");

    press(key("down"), key("return"));

    expect(answers).toEqual(["trust"]);
    expect(closedCount()).toBe(1);
  });

  it("refuses from the No row, staying on screen as the session's last frame", async () => {
    const { press, answers, closedCount } = openPanel("start");

    press(key("return"));
    await waitForLastFrame();

    expect(answers).toEqual(["refuse"]);
    expect(closedCount()).toBe(0);
  });

  it("cancels on Esc", async () => {
    const { press, answers } = openPanel("start");

    press(key("escape"));
    await waitForLastFrame();

    expect(answers).toEqual(["cancel"]);
  });

  for (const chord of ["c", "d"] as const) {
    it(`asks for ctrl+${chord} again, then leaves naming it`, async () => {
      const { press, shown, answers } = openPanel("start");
      const hint = ` Press Ctrl-${chord.toUpperCase()} again to exit`;

      press(key(chord, true));
      expect(shown().at(-2)).toBe(hint);
      expect(answers).toEqual([]);

      press(key(chord, true));
      await waitForLastFrame();
      expect(answers).toEqual(["quit"]);
      expect(shown().at(-2)).toBe(hint);
    });
  }
});

describe("folder trust question on /cd", () => {
  it("draws the move inside an inset frame, warning of rules, folders and hooks on their own lines", () => {
    const { shown } = openPanel("move", HELD);

    expect(shown(100)).toEqual([
      "",
      `  ${"─".repeat(96)}`,
      "   Moving to a new directory:",
      "",
      "   /work/projects/sample-app",
      "",
      "   This session hasn't worked here before. Is this a directory you created or one you trust?",
      "",
      "   Otherside'll be able to read, edit, and execute files here.",
      "",
      `   ⚠ This directory pre-approves 3 tool permissions in ${SHOWN_SETTINGS}: Bash(npm`,
      "   test:*), Bash(git status), and Read(/etc/**)",
      `   ⚠ This directory grants access to 2 additional directories in ${SHOWN_SETTINGS}:`,
      "   /opt/tools and ../shared",
      `   ⚠ This directory configures hooks that run commands, declared in ${SHOWN_SETTINGS}`,
      "   These will apply to this session as soon as you move. Only proceed if you trust this",
      "   configuration.",
      "",
      "   ❯ No, stay put",
      "     Yes, move here",
      "",
      "   Enter to confirm · Esc to cancel",
    ]);
  });

  it("closes on any answer, and leaves the exit keys to the session", () => {
    const stay = openPanel("move");
    stay.press(key("c", true), key("c", true), key("escape"));
    expect(stay.answers).toEqual(["cancel"]);
    expect(stay.closedCount()).toBe(1);

    const move = openPanel("move");
    move.press(key("k"), key("return"));
    expect(move.answers).toEqual(["trust"]);
    expect(move.closedCount()).toBe(1);
  });

  it("answers cancel when it is closed from outside", () => {
    const { panel, answers } = openPanel("move");

    panel.unmount?.();

    expect(answers).toEqual(["cancel"]);
  });
});
