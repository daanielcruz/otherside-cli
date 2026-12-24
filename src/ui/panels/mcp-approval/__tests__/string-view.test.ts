import { describe, expect, test } from "bun:test";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import {
  createMcpApprovalPanel,
  type McpApprovalChoice,
} from "@/ui/panels/mcp-approval/string-view.ts";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ESCAPE = {
  name: "escape",
  sequence: "\x1b",
  ctrl: false,
  meta: false,
  shift: false,
} as KeyEventData;

function open(servers: string[]): {
  press: (bytes: string) => void;
  pressKey: (key: KeyEventData) => void;
  screen: (width?: number) => string[];
  answers: McpApprovalChoice[];
  closed: () => number;
} {
  const answers: McpApprovalChoice[] = [];
  let closes = 0;
  const panel = createMcpApprovalPanel(
    () => {
      closes += 1;
    },
    { servers, onDone: (choice) => answers.push(choice) },
  );
  panel.mount?.({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
  return {
    press: (bytes) => {
      const [events] = decodeTerminalInput({ ...FRESH_INPUT_DECODE_STATE }, bytes);
      for (const event of events) if (event.kind === "key") panel.handleKey(event);
    },
    pressKey: (key) => panel.handleKey(key),
    screen: (width = 80) => panel.render(width).map((row) => stripAnsi(row).trimEnd()),
    answers,
    closed: () => closes,
  };
}

describe("one new server", () => {
  test("is named in the title, with the three choices and the cursor on leaving it off", () => {
    const { screen } = open(["alpha"]);
    const rows = screen();
    expect(rows).toContain("  New MCP server found in this project: alpha");
    expect(rows).toContain("    Use this MCP server");
    expect(rows).toContain("    Use this and all future MCP servers in this project");
    expect(rows).toContain(`  ❯ Continue without using this MCP server`);
    expect(rows.some((row) => row.includes("Enter to confirm · Esc to cancel"))).toBe(true);
  });

  test("Enter where the cursor starts leaves it off", () => {
    const { press, answers, closed } = open(["alpha"]);
    press("\r");
    expect(answers).toEqual([{ approved: [], rejected: ["alpha"], approveFuture: false }]);
    expect(closed()).toBe(1);
  });

  test("the first row uses it, the second uses it and every later one", () => {
    const first = open(["alpha"]);
    first.press(`${UP}${UP}\r`);
    expect(first.answers).toEqual([{ approved: ["alpha"], rejected: [], approveFuture: false }]);
    const second = open(["alpha"]);
    second.press(`${UP}\r`);
    expect(second.answers).toEqual([{ approved: ["alpha"], rejected: [], approveFuture: true }]);
  });

  test("Esc leaves it off", () => {
    const { pressKey, answers } = open(["alpha"]);
    pressKey(ESCAPE);
    expect(answers).toEqual([{ approved: [], rejected: ["alpha"], approveFuture: false }]);
  });
});

describe("several new servers", () => {
  test("are a checklist with every server ticked and an Enable row", () => {
    const { screen } = open(["gamma", "delta", "epsilon"]);
    const rows = screen();
    expect(rows).toContain("  3 new MCP servers found in this project");
    expect(rows).toContain("  Select any you wish to enable.");
    expect(rows).toContain("  ❯ [✔] gamma");
    expect(rows).toContain("    [✔] delta");
    expect(rows).toContain("       Enable selected");
    expect(rows.some((row) => row.includes("Space to select · Esc to reject all"))).toBe(true);
  });

  test("an unticked server is left off and the ticked ones are used", () => {
    const { press, answers } = open(["gamma", "delta", "epsilon"]);
    press(`${DOWN} ${DOWN}${DOWN}\r`);
    expect(answers).toEqual([
      { approved: ["gamma", "epsilon"], rejected: ["delta"], approveFuture: false },
    ]);
  });

  test("Enter on a server ticks it rather than sending", () => {
    const { press, answers, screen } = open(["gamma", "delta"]);
    press("\r");
    expect(answers).toEqual([]);
    expect(screen()).toContain("  ❯ [ ] gamma");
  });
});

describe("several new servers, Esc", () => {
  test("leaves every one of them off", () => {
    const { pressKey, answers } = open(["gamma", "delta"]);
    pressKey(ESCAPE);
    expect(answers).toEqual([{ approved: [], rejected: ["gamma", "delta"], approveFuture: false }]);
  });
});
