import { afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { transcriptActions } from "@/store/transcript/index.ts";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import { openStringView } from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { ERASE_SCREEN, ERASE_SCROLLBACK } from "@/terminal-runtime/terminal/control-sequences.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { SettledScrollbackArchive } from "@/ui/transcript/scrollback-archive.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

class Output extends EventEmitter {
  columns = 160;
  rows = 45;
  written = "";

  write(bytes: string): boolean {
    this.written += bytes;
    this.emit("write");
    return true;
  }

  resize(columns: number, rows: number): string {
    this.written = "";
    this.columns = columns;
    this.rows = rows;
    this.emit("resize");
    return this.written;
  }
}

const history = Array.from({ length: 100 }, (_, index) => ({
  id: `entry-${index}`,
  kind: "assistant" as const,
  text: `settled-${index}`,
}));

async function openConversation(header = (width: number) => "─".repeat(width)) {
  const output = new Output();
  const transcript = new StringViewTranscript();
  const panel = { isFullscreen: () => false, render: () => ["panel"] };
  const prompt = new StringViewPrompt();
  const root = new StringViewRoot(
    {
      render: (width) => ["", header(width), "> draft", "─".repeat(width), "status", ""],
      caret: () => ({ row: 2, column: 7 }),
    },
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    panel,
  );
  transcriptActions.replace(history);
  const controller = openStringView(root, {
    stdin: { isTTY: false } as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    prelude: () => ["banner"],
  });
  await Promise.resolve();
  expect(output.written).toContain("settled-99");
  return { controller, output, panel, transcript };
}

afterEach(() => {
  transcriptActions.replace([]);
});

test("a long conversation resizes from the rewrapped caret and commits only the next entry", async () => {
  const { controller, output, transcript } = await openConversation();
  const snapshot = spyOn(SettledScrollbackArchive.prototype, "snapshot");
  try {
    const narrow = output.resize(116, 36);
    // Height loss cut off everything below the pen. Only the top rule split above it.
    const terminal = new ModelTerminal(
      36,
      35,
      [...Array(31).fill(""), "settled-99", "", "─".repeat(116), "─".repeat(44), "> draft"],
      116,
    );
    terminal.feed(narrow);
    expect(terminal.visible().slice(-8)).toEqual([
      "settled-99",
      "",
      "",
      "─".repeat(116),
      "> draft",
      "─".repeat(116),
      "status",
      "",
    ]);
    expect(terminal.cursorRow()).toBe(32);
    expect(terminal.cursorColumn()).toBe(7);
    const unwrapped = new ModelTerminal(
      36,
      35,
      [...Array(32).fill(""), "settled-99", "", "─".repeat(116), "> draft"],
      116,
    );
    unwrapped.feed(narrow);
    expect(unwrapped.visible().slice(-7)).toEqual(
      terminal.visible().slice(-7).with(0, "settled-99"),
    );

    output.written = "";
    transcript.append({ kind: "assistant", text: "next entry" });
    const appended = once(output, "write");
    controller.repaint();
    await appended;
    terminal.feed(output.written);
    expect(terminal.visible().filter((line) => line.includes("next entry"))).toHaveLength(1);
    expect(terminal.visible()[32]).toBe("> draft");
    expect(terminal.cursorRow()).toBe(32);
    expect(terminal.cursorColumn()).toBe(7);
    const bytes = narrow + output.written;
    expect(bytes).not.toContain("banner");
    expect(bytes).not.toContain("settled-");
    expect(bytes).not.toContain(ERASE_SCREEN);
    expect(bytes).not.toContain(ERASE_SCROLLBACK);
    expect(snapshot).not.toHaveBeenCalled();
    expect(output.resize(160, 45)).toContain("next entry");
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally {
    snapshot.mockRestore();
    controller.close();
  }
});

test("only resize reuses an unchanged snapshot when the viewport grows back", async () => {
  const { controller, output } = await openConversation();
  const snapshot = spyOn(SettledScrollbackArchive.prototype, "snapshot");
  try {
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(output.resize(116, 36)).not.toContain(ERASE_SCROLLBACK);
      const wide = output.resize(160, 45);
      expect(wide.match(/settled-99/g)).toHaveLength(1);
      expect(wide).toContain(ERASE_SCROLLBACK);
    }
    expect(snapshot).not.toHaveBeenCalled();
    controller.redraw();
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally {
    snapshot.mockRestore();
    controller.close();
  }
});

test("a text row wrapping above the caret requires a complete rebuild", async () => {
  const { controller, output } = await openConversation((width) => "x".repeat(width));
  try {
    expect(output.resize(116, 36)).toContain("settled-99");
    expect(output.written).toContain("x".repeat(116));
  } finally {
    controller.close();
  }
});

for (const height of [24, 18]) {
  test(`widening to 160×${height} reveals compact command output hidden at 80 columns`, async () => {
    const { controller, output, transcript } = await openConversation();
    try {
      const entry = {
        kind: "bash_input",
        text: "demo",
        status: "ok",
        payload: { kind: "bash", stdout: "word ".repeat(67) + "END", stderr: "", exitCode: 0 },
      } as const;
      transcript.setEntries(Array.from({ length: 6 }, () => entry));
      const narrow = output.resize(80, 24);
      expect(narrow.match(/demo/g)).toHaveLength(6);
      expect(narrow).not.toContain("END");
      const wide = output.resize(160, height);
      expect(wide.match(/END/g)).toHaveLength(6);
      expect(wide).toContain(ERASE_SCROLLBACK);
    } finally {
      controller.close();
    }
  });
}

test("a drag cannot strand repeated dividers or spend a second spacer", async () => {
  const { controller, output } = await openConversation();
  try {
    expect(output.resize(116, 36)).not.toContain(ERASE_SCROLLBACK);
    expect(output.resize(96, 24)).toContain("settled-99");
    expect(output.resize(80, 24)).toContain("settled-99");
    expect(output.resize(100, 24)).toContain("settled-99");
    expect(output.resize(100, 18)).not.toContain(ERASE_SCROLLBACK);
    expect(output.resize(80, 4)).toContain("settled-99");
  } finally {
    controller.close();
  }
});

test("resize cannot consume a pending restamp, surface switch or explicit redraw", async () => {
  const { controller, output, panel, transcript } = await openConversation();
  try {
    output.resize(116, 36);
    transcript.setEntries([{ kind: "assistant", text: "replacement" }]);
    expect(output.resize(160, 45)).toContain("replacement");
    expect(output.written).toContain(ERASE_SCROLLBACK);
    transcriptActions.replace([...history]);
    controller.redraw();
    expect(output.resize(116, 36)).not.toContain(ERASE_SCROLLBACK);
    controller.redraw();
    expect(output.written).toContain(ERASE_SCROLLBACK);
    expect(output.written).toContain("settled-99");
    panel.isFullscreen = () => true;
    expect(output.resize(160, 45)).toContain("panel");
    expect(output.written).not.toContain("settled-");
    panel.isFullscreen = () => false;
    expect(output.resize(116, 36)).toContain("settled-99");
  } finally {
    controller.close();
  }
});
