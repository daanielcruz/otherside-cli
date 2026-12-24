import { describe, expect, it } from "bun:test";
import type { BackgroundTask } from "@/engine/background/tasks/background.ts";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createBackgroundTasksPanel } from "@/ui/panels/background-tasks/string-view.ts";

const ctx: StringViewContext = {
  requestRender: () => {},
  pushFocus: () => {},
  popFocus: () => {},
  terminalRows: () => 40,
};

function shellTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "shell_detail_test",
    kind: "shell",
    parentToolCallId: "call_shell_detail",
    agentName: "shell",
    command:
      'while true; do if [ -f /tmp/placeholder-flag ] && [ "$(cat /tmp/placeholder-flag)" = "1" ]; then echo DONE; break; fi; sleep 300; done',
    startedAt: Date.now() - 60_000,
    status: "running",
    isBackgrounded: true,
    runGeneration: 0,
    runToken: "run_token_test",
    lifecycleMode: "task",
    terminalNotification: "toolResult",
    actions: [],
    assistantText: "",
    shellOutput: "",
    ...overrides,
  } as BackgroundTask;
}

function agentTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: `agent_${String(overrides.description ?? "task")}`,
    kind: "agent",
    parentToolCallId: "call_agent_test",
    agentName: "Generalist",
    startedAt: Date.now() - 30_000,
    status: "running",
    isBackgrounded: true,
    runGeneration: 0,
    runToken: "run_token_test",
    lifecycleMode: "task",
    terminalNotification: "toolResult",
    actions: [],
    assistantText: "",
    shellOutput: "",
    ...overrides,
  } as BackgroundTask;
}

function detailRows(task: BackgroundTask, width: number): string[] {
  const panel = createBackgroundTasksPanel(() => {}, { tasks: [task] });
  panel.mount?.(ctx);
  const rows = panel.render(width);
  panel.unmount?.();
  return rows;
}

function listRows(tasks: BackgroundTask[], width = 100, downs = 0): string[] {
  const panel = createBackgroundTasksPanel(() => {}, { tasks });
  panel.mount?.(ctx);
  for (let i = 0; i < downs; i++) {
    panel.handleKey?.({ name: "down" } as Parameters<NonNullable<typeof panel.handleKey>>[0]);
  }
  const rows = panel.render(width);
  panel.unmount?.();
  return rows.map(stripAnsi);
}

describe("Computer Use progress", () => {
  function windowTask(overrides: Partial<BackgroundTask> = {}) {
    return agentTask({
      id: "cu_fixture",
      kind: "computer-use",
      agentName: "Computer Use",
      description:
        "org.example.Editor · window-reader · waiting_user · 1 actions · /computer-use stop",
      ...overrides,
    });
  }

  it("shows the app, plain phase, model, time and action count in both views", () => {
    const task = windowTask();
    const list = listRows([task, shellTask()], 100, 1).join("\n");
    const detail = detailRows(task, 80).map(stripAnsi).join("\n");
    for (const view of [list, detail]) {
      expect(view).toContain("org.example.Editor");
      expect(view).toContain("window-reader");
      expect(view).toContain("Waiting for your approval");
      expect(view).toMatch(/\d+s/);
      expect(view.match(/x to stop/g)).toHaveLength(1);
      expect(view).not.toMatch(/waiting_user|\/computer-use stop/);
    }
    expect(list).toContain("1 action ·");
    expect(detail).toMatch(/Actions:\s+1/);
  });

  it("shows a new task before its first action and uses plain phase names", () => {
    for (const [phase, expected] of [
      ["authorized", "Authorized"],
      ["preflight", "Preparing"],
      ["observing", "Reading the window"],
      ["deciding", "Planning the next action"],
      ["waiting_context", "Waiting for your reply"],
      ["acting", "Performing an action"],
      ["verifying", "Checking the result"],
    ] as const) {
      const task = windowTask({ description: `org.example.Editor · window-reader · ${phase}` });
      const detail = detailRows(task, 60).map(stripAnsi).join("\n");
      expect(detail).toContain(expected);
      if (phase === "authorized") expect(detail).toMatch(/Actions:\s+0/);
    }
  });

  it("freezes elapsed time and removes the stop shortcut when finished", () => {
    const task = windowTask({ status: "killed", startedAt: 100, endedAt: 61_100 });
    const detail = detailRows(task, 60).map(stripAnsi).join("\n");
    expect(detail).toContain("Stopped");
    expect(detail).toContain("1m 1s");
    expect(detail).not.toMatch(/x to stop|Waiting for your approval/);
  });
});

describe("background list layout", () => {
  const shell = () => shellTask({ id: "shell_1", command: 'sleep 60 && echo "shell done"' });
  const agentA = () =>
    agentTask({ id: "agent_a", description: "Sleep 60s agent A", startedAt: Date.now() - 40_000 });
  const agentB = () =>
    agentTask({ id: "agent_b", description: "Sleep 60s agent B", startedAt: Date.now() - 20_000 });

  it("renders the title, per-type counts, and typed sections", () => {
    const flat = listRows([shell(), agentA(), agentB()]);
    const joined = flat.join("\n");
    expect(joined).toContain("Background");
    expect(joined).not.toContain("Background tasks");
    expect(joined).toContain("1 active shell · 2 active agents");
    expect(joined).toContain("Shells (1)");
    expect(joined).toContain("Local agents (2)");
  });

  it("lists monitors in their own section, named by what they watch for", () => {
    const monitor = shellTask({
      id: "monitor_1",
      command: "tail -f app.log | grep --line-buffered ERROR",
      description: "errors in app.log",
      monitor: {},
    });
    const flat = listRows([shell(), monitor]);
    const joined = flat.join("\n");
    expect(joined).toContain("1 active shell · 1 active monitor");
    expect(joined).toContain("Monitors (1)");
    expect(joined).toContain("errors in app.log (running)");
    expect(joined).not.toContain("tail -f app.log");
  });

  it("lists shells before agents and newer agents first", () => {
    const flat = listRows([agentA(), agentB(), shell()]);
    const shellAt = flat.findIndex((row) => row.includes("shell done"));
    const bAt = flat.findIndex((row) => row.includes("agent B"));
    const aAt = flat.findIndex((row) => row.includes("agent A"));
    expect(shellAt).toBeGreaterThan(-1);
    expect(shellAt).toBeLessThan(bAt);
    expect(bAt).toBeLessThan(aAt);
  });

  it("keeps rows lean: raw command plus status, no elapsed or tokens", () => {
    const flat = listRows([shell(), agentA(), agentB()]);
    const shellRow = flat.find((row) => row.includes("shell done"));
    expect(shellRow).toContain('sleep 60 && echo "shell done" (running)');
    expect(flat.join("\n")).not.toContain("tokens");
    expect(flat.join("\n")).not.toContain("· shell");
  });

  it("omits section headers when only one kind is present", () => {
    const joined = listRows([agentA(), agentB()]).join("\n");
    expect(joined).toContain("2 active agents");
    expect(joined).not.toContain("Local agents (2)");
    expect(joined).not.toContain("Shells");
  });

  it("shows stop-all only with an agent selected, and closes on Esc alone", () => {
    const shellSelected = listRows([shell(), agentA(), agentB()]).join("\n");
    expect(shellSelected).not.toContain("stop all");
    expect(shellSelected).toContain("Esc to close");
    expect(shellSelected).not.toContain("←/Esc");
    const agentSelected = listRows([shell(), agentA(), agentB()], 100, 1).join("\n");
    expect(agentSelected).toContain("ctrl+x ctrl+k to stop all agents");
  });

  it("uses singular forms for single tasks", () => {
    const joined = listRows([shell(), agentA()]).join("\n");
    expect(joined).toContain("1 active shell · 1 active agent");
  });
});

describe("the command echoed above the panel", () => {
  const panelText = (props: Record<string, unknown>): string => {
    const panel = createBackgroundTasksPanel(() => {}, props);
    panel.mount?.(ctx);
    const text = panel.render(100).map(stripAnsi).join("\n");
    panel.unmount?.();
    return text;
  };
  const tasks = () => [shellTask({ id: "shell_1" }), shellTask({ id: "shell_2" })];

  it("echoes /tasks when the command opened it, on the list and on a task's detail", () => {
    expect(panelText({ tasks: tasks() })).toContain("❯ /tasks");
    expect(panelText({ tasks: [shellTask()] })).toContain("❯ /tasks");
  });

  it("echoes nothing when the status-row pill opened it", () => {
    const list = panelText({ tasks: tasks(), fromPill: true });
    const detail = panelText({ tasks: [shellTask()], fromPill: true });

    expect(list).toContain("Background");
    expect(list).not.toContain("/tasks");
    expect(detail).toContain("Shell details");
    expect(detail).not.toContain("/tasks");
  });
});

// Every emitted row must fit the panel width. An overlong row breaks physically
// in the terminal and desynchronizes the writer's row accounting — the ghost
// "Runtime:" duplicate and the label-less command tail came from exactly this.
describe("shell detail row width", () => {
  it("wraps the command inside the panel width at a narrow terminal", () => {
    const rows = detailRows(shellTask(), 60);
    const flat = rows.map(stripAnsi);
    expect(flat.some((row) => row.includes("Command:"))).toBe(true);
    expect(flat.join("\n")).toContain("sleep 300");
    for (const row of flat) {
      expect(stringWidth(row)).toBeLessThanOrEqual(60);
    }
  });

  it("clips shell output lines by cells, not characters", () => {
    const wide = "日本語の広い文字が続く行".repeat(12);
    const rows = detailRows(shellTask({ shellOutput: `${wide}\nplain tail line` }), 60);
    const flat = rows.map(stripAnsi);
    expect(flat.join("\n")).toContain("plain tail line");
    for (const row of flat) {
      expect(stringWidth(row)).toBeLessThanOrEqual(60);
    }
  });
});

describe("task detail label column", () => {
  const settled = (overrides: Partial<BackgroundTask> = {}) =>
    shellTask({
      command: "sleep 300",
      startedAt: 1_000,
      endedAt: 47_000,
      status: "completed",
      exitCode: 0,
      ...overrides,
    });

  /** The detail rows from its title down, past the echoed command and rule. */
  const fromTitle = (task: BackgroundTask, title: string, width = 100): string[] => {
    const rows = detailRows(task, width).map(stripAnsi);
    return rows.slice(rows.indexOf(`  ${title}`));
  };

  it("aligns every value one gap past the longest label", () => {
    expect(fromTitle(settled(), "Shell details").slice(0, 10)).toEqual([
      "  Shell details",
      "  ",
      "  Status:   completed (exit code: 0)",
      "  Runtime:  46s",
      "  Command:  sleep 300",
      "  ",
      "  Output:",
      "  No output available",
      "",
      "  ← to go back · Esc/Enter/Space to close",
    ]);
  });

  it("keeps the label column when the command is absent", () => {
    const task = settled({ command: "", description: "" });
    expect(fromTitle(task, "Shell details").slice(0, 6)).toEqual([
      "  Shell details",
      "  ",
      "  Status:   completed (exit code: 0)",
      "  Runtime:  46s",
      "  ",
      "  Output:",
    ]);
  });

  it("uses the same label column for MCP tool details", () => {
    const task = settled({ kind: "mcp", agentName: "docs", description: "search_docs" });
    expect(fromTitle(task, "MCP tool details").slice(0, 7)).toEqual([
      "  MCP tool details",
      "  ",
      "  Status:   completed (exit code: 0)",
      "  Runtime:  46s",
      "  Tool:     search_docs",
      "  ",
      "  Output:",
    ]);
  });

  it("wraps a long command under the value column", () => {
    const rows = fromTitle(
      settled({ command: `echo ${"word ".repeat(30)}end` }),
      "Shell details",
      40,
    );
    const start = rows.findIndex((row) => row.startsWith("  Command:  echo"));
    const outputAt = rows.indexOf("  Output:");
    expect(outputAt - start).toBeGreaterThan(2);
    for (const row of rows.slice(start + 1, outputAt - 1)) {
      expect(row).toMatch(/^ {12}\S/);
    }
  });
});

// One emitted row is one physical terminal row: a newline, carriage return, or
// tab inside a row moves the terminal cursor in ways no row count tracks, so
// every repaint after it lands on the wrong rows.
describe("single-row control characters", () => {
  const terminalSafe = (rows: string[], width: number) => {
    for (const row of rows.map(stripAnsi)) {
      expect(row).not.toMatch(/[\n\r\t]/);
      expect(stringWidth(row)).toBeLessThanOrEqual(width);
    }
  };

  const multilineShells = () => [
    shellTask({ id: "shell_a", command: "sh -c '\n  first step\n  second step\n'" }),
    shellTask({ id: "shell_b", command: "python3 - <<'EOF'\r\nimport json\r\n\tprint(1)\r\nEOF" }),
  ];

  it("keeps multiline commands on one list row while navigating", () => {
    for (const downs of [0, 1]) {
      const rows = listRows(multilineShells(), 80, downs);
      terminalSafe(rows, 80);
      expect(rows.some((row) => row.includes("sh -c ' first step second step '"))).toBe(true);
      expect(rows.filter((row) => row.includes("(running)"))).toHaveLength(2);
    }
  });

  it("keeps shell detail command and output rows terminal-safe", () => {
    const task = shellTask({
      command: "python3 - <<'EOF'\r\n\tprint(1)\r\nEOF",
      shellOutput: "col\tvalue\r\nprogress 10%\rprogress 100%\n",
    });
    terminalSafe(detailRows(task, 60), 60);
  });

  it("keeps agent detail title and progress arguments terminal-safe", () => {
    const task = agentTask({
      description: "audit\nthe build",
      prompt: "step one\n\tstep two",
      actions: [
        { id: "a1", toolName: "Bash", argsLabel: "ls\n-la\t/tmp", running: true, ts: 1 },
      ] as BackgroundTask["actions"],
    });
    terminalSafe(detailRows(task, 60), 60);
  });
});

describe("background list shared select keys", () => {
  const key = (name: string | undefined, overrides: Record<string, unknown> = {}) =>
    ({ name, ctrl: false, meta: false, ...overrides }) as Parameters<
      NonNullable<ReturnType<typeof createBackgroundTasksPanel>["handleKey"]>
    >[0];

  const tasks = () => [
    shellTask({ id: "shell_1", command: "sleep 60" }),
    agentTask({ id: "agent_a", description: "agent A", startedAt: Date.now() - 40_000 }),
    agentTask({ id: "agent_b", description: "agent B", startedAt: Date.now() - 20_000 }),
  ];

  const openPanel = (): ReturnType<typeof createBackgroundTasksPanel> => {
    const panel = createBackgroundTasksPanel(() => {}, { tasks: tasks() });
    panel.mount?.(ctx);
    return panel;
  };

  /** The task row the cursor points at; the command bar carries the same chevron. */
  const selectedRow = (panel: ReturnType<typeof createBackgroundTasksPanel>): string => {
    const row = panel
      .render(100)
      .map(stripAnsi)
      .find((line) => line.trimStart().startsWith("❯") && line.includes("(running)"));
    return (row ?? "").replace("❯", "").trim();
  };

  it("steps with j/k and ctrl+n/ctrl+p", () => {
    const panel = openPanel();
    expect(selectedRow(panel)).toContain("sleep 60");

    panel.handleKey?.(key("j", { sequence: "j" }));
    expect(selectedRow(panel)).toContain("agent B");

    panel.handleKey?.(key("k", { sequence: "k" }));
    expect(selectedRow(panel)).toContain("sleep 60");

    panel.handleKey?.(key("n", { ctrl: true }));
    panel.handleKey?.(key("n", { ctrl: true }));
    expect(selectedRow(panel)).toContain("agent A");

    panel.handleKey?.(key("p", { ctrl: true }));
    expect(selectedRow(panel)).toContain("agent B");
    panel.unmount?.();
  });

  it("reaches the ends with home/end", () => {
    const panel = openPanel();
    panel.handleKey?.(key("end"));
    expect(selectedRow(panel)).toContain("agent A");

    panel.handleKey?.(key("home"));
    expect(selectedRow(panel)).toContain("sleep 60");
    panel.unmount?.();
  });

  it("opens the nth task's detail on its digit", () => {
    const panel = openPanel();
    panel.handleKey?.(key("number", { sequence: "2" }));
    const rows = panel.render(100).map(stripAnsi).join("\n");
    expect(rows).toContain("agent B");
    expect(rows).not.toContain("active shell");
    panel.unmount?.();
  });
});
