import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import {
  createMemoryFixture,
  type MemoryFixture,
} from "@/kernel/storage/memory/__tests__/fixture.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createMemoryPanel, openedFeedback } from "@/ui/panels/memory/string-view.ts";

const key = (name: string): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
});

let fixture: MemoryFixture;
let priorCwd: string;
let priorEditor: string | undefined;
let priorRecorder: typeof recordPanelCommitRef.current;
let recorded: [string, string][];
let closed: number;

beforeEach(() => {
  fixture = createMemoryFixture();
  priorCwd = getTrackedCwd();
  setTrackedCwd(fixture.project);
  priorEditor = process.env.EDITOR;
  process.env.EDITOR = process.platform === "win32" ? "cmd.exe /d /c exit 0" : "true";
  priorRecorder = recordPanelCommitRef.current;
  recorded = [];
  closed = 0;
  recordPanelCommitRef.current = (command, feedback) => recorded.push([command, feedback]);
});

afterEach(() => {
  recordPanelCommitRef.current = priorRecorder;
  if (priorEditor === undefined) delete process.env.EDITOR;
  else process.env.EDITOR = priorEditor;
  setTrackedCwd(priorCwd);
  fixture.cleanup();
});

function open() {
  return createMemoryPanel(() => {
    closed += 1;
  });
}

describe("/memory", () => {
  it("lists the loaded instruction files under the auto-memory switch", () => {
    fixture.write("workspace/AGENTS.md", "agents");
    const lines = open().render(100).map(stripAnsi);
    expect(lines.some((line) => line.includes("Memory"))).toBe(true);
    expect(lines.some((line) => /Auto-memory\s+false/.test(line))).toBe(true);
    const listed = lines.map((line) => line.trim());
    expect(listed).toContain("❯ AGENTS.md");
    expect(listed.some((line) => line.startsWith("User instructions"))).toBe(true);
    expect(listed).toContain("Project instructions    Saved in ./OTHERSIDE.md");
  });

  it("creates the chosen file when missing, opens it and says so", () => {
    // Rows: user instructions, then project instructions, both still to be created.
    const panel = open();
    panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    const created = join(fixture.project, "OTHERSIDE.md");
    expect(readFileSync(created, "utf8")).toBe("");
    expect(closed).toBe(1);
    expect(recorded).toEqual([["memory", openedFeedback(created, true)]]);
  });

  it("says it cancelled when closed without a choice", () => {
    open().handleKey(key("escape"));
    expect(recorded).toEqual([["memory", "Cancelled memory editing"]]);
    expect(closed).toBe(1);
  });
});
