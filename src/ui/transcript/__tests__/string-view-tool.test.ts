import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join, sep } from "node:path";
import chalk from "chalk";
import { removeTask, startShellTask } from "@/engine/background/tasks/background.ts";
import { taskArtifactDirectory } from "@/engine/background/tasks/output-files.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { INTERRUPTED_FEEDBACK } from "@/engine/queue/runtime/interruption-text.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { register, unregister } from "@/engine/tools/registry.ts";
import { wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { makeMcpRenderHooks } from "@/kernel/mcp/runtime/manager.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Color, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { formatToolLines, type ToolEntryData } from "@/ui/transcript/string-view-tool.ts";
import { payloadFromResult } from "@/ui/transcript/tool-render/payload.ts";

const originalColorLevel = chalk.level;
const FG_24BIT = /\x1b\[38;2;\d+;\d+;\d+m/;

beforeAll(() => {
  chalk.level = 3;
  registerAllBuiltins();
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

function entry(status: ToolEntryData["status"]): ToolEntryData {
  return {
    name: "Bash",
    args: { command: "printf hello" },
    status,
    payload: null,
  };
}

function plain(lines: string[]): string[] {
  return lines.map((line) => stripAnsi(line));
}

function workflowTask(overrides: Partial<WorkflowTaskLifecycle> = {}): WorkflowTaskLifecycle {
  return {
    id: "wf_1",
    type: "local_workflow",
    status: "running",
    parentToolCallId: "call_1",
    workflowRunId: "run_1",
    cwd: "/tmp",
    sessionId: "sess",
    workflowName: "demo",
    description: "demo workflow",
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: 1_000,
    abortController: new AbortController(),
    ...overrides,
  };
}

describe("formatToolLines", () => {
  it("renders the settled status glyph with a bold tool head", () => {
    const [head] = formatToolLines(entry("ok"), 80);

    expect(stripAnsi(head ?? "")).toBe(`${Glyph.bullet} Bash(printf hello)`);
    expect(head).toContain("\x1b[1m");
    expect(head).toMatch(FG_24BIT);
  });

  it("wraps text payloads under the tool gutter", () => {
    const lines = formatToolLines(
      {
        name: "Read",
        args: { file_path: "/workspace/file.ts" },
        status: "ok",
        payload: {
          kind: "preview",
          text: "alpha beta gamma delta epsilon zeta eta theta",
        },
      },
      22,
    );
    const payloadIndex = lines.findIndex((row) => stripAnsi(row).startsWith(GUTTER_HEAD));
    const body = lines.slice(payloadIndex);

    expect(payloadIndex).toBeGreaterThan(0);
    expect(body.length).toBeGreaterThan(1);
    expect(stripAnsi(body[0] ?? "").startsWith(GUTTER_HEAD)).toBe(true);
    for (const row of body.slice(1)) {
      expect(stripAnsi(row).startsWith(GUTTER_CONT)).toBe(true);
    }
    expect(body.every((row) => stringWidth(row) <= 22)).toBe(true);
  });

  it("uses distinct 24-bit glyph colors for running, ok, and error", () => {
    const colors = (["running", "ok", "error"] as const).map((status) => {
      const [head] = formatToolLines(entry(status), 80);
      return head?.match(FG_24BIT)?.[0];
    });

    expect(colors.every((color) => color !== undefined)).toBe(true);
    expect(new Set(colors).size).toBe(3);
  });

  it("is deterministic for identical data and width", () => {
    const data: ToolEntryData = {
      name: "Bash",
      args: { command: "printf hello" },
      status: "error",
      payload: { kind: "bash", stdout: "first\nsecond", stderr: "failure", exitCode: 1 },
    };

    expect(formatToolLines(data, 30)).toEqual(formatToolLines(data, 30));
  });
});

describe("hook-driven tool head labels", () => {
  it("labels Edit as Update and Create from render hooks", () => {
    const update = plain(
      formatToolLines(
        {
          name: "Edit",
          args: {
            file_path: "/workspace/file.ts",
            old_string: "old",
            new_string: "new",
          },
          status: "ok",
          payload: null,
        },
        80,
      ),
    );
    const create = plain(
      formatToolLines(
        {
          name: "Edit",
          args: {
            file_path: "/workspace/new.ts",
            old_string: "",
            new_string: "body",
          },
          status: "ok",
          payload: null,
        },
        80,
      ),
    );

    expect(update[0]).toContain(`${Glyph.bullet} Update(/workspace/file.ts)`);
    expect(create[0]).toContain(`${Glyph.bullet} Create(/workspace/new.ts)`);
    expect(update.join("\n")).not.toContain("Edit(");
    expect(create.join("\n")).not.toContain("Edit(");
  });

  it("keeps Workflow script args from hooks inside the head parens", () => {
    const script = 'agent("review", "scan the tree")';
    const lines = plain(
      formatToolLines(
        {
          name: "Workflow",
          args: { script },
          status: "running",
          payload: null,
        },
        120,
      ),
    );

    expect(lines[0]).toContain(`${Glyph.bullet} Workflow(`);
    expect(lines.join("\n")).toContain("agent(");
  });
});

describe("interrupt and workflow payloads", () => {
  it("renders interrupt feedback under the tool gutter", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "sleep 30" },
          status: "error",
          payload: { kind: "interrupt" },
        },
        80,
      ),
    );

    expect(lines.some((line) => line.includes(INTERRUPTED_FEEDBACK))).toBe(true);
    expect(lines[1]?.startsWith(GUTTER_HEAD)).toBe(true);
  });

  it("renders running and terminal workflow status payloads", () => {
    const running = plain(
      formatToolLines(
        {
          name: "Workflow",
          args: { script: "agent('a','b')" },
          status: "ok",
          payload: { kind: "workflow", task: workflowTask() },
        },
        100,
      ),
    );
    const done = plain(
      formatToolLines(
        {
          name: "Workflow",
          args: { script: "agent('a','b')" },
          status: "ok",
          payload: {
            kind: "workflow",
            task: workflowTask({
              status: "completed",
              endedAt: 5_000,
              agentCount: 2,
              workflowProgress: [
                {
                  type: "workflow_agent",
                  index: 0,
                  label: "one",
                  state: "done",
                  startedAt: 1_000,
                  lastProgressAt: 2_000,
                  tokens: 1200,
                },
              ],
            }),
          },
        },
        100,
      ),
    );

    expect(running.some((line) => line.includes("/workflows"))).toBe(true);
    expect(running.some((line) => line.includes("Running in background"))).toBe(true);
    expect(done.some((line) => line.includes("Done"))).toBe(true);
    expect(done.some((line) => line.includes("agent"))).toBe(true);
  });
});

describe("Bash payload fidelity", () => {
  it("keeps stdout and stderr as separate gutter rows", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "printf hello >&2; printf world" },
          status: "ok",
          payload: {
            kind: "bash",
            stdout: "world",
            stderr: "hello",
            exitCode: 0,
          },
        },
        80,
      ),
    );
    const body = lines.slice(1);

    expect(body).toHaveLength(2);
    expect(body[0]).toBe(`${GUTTER_HEAD}world`);
    expect(body[1]).toBe(`${GUTTER_CONT}hello`);
  });

  it("collapses a validation failure until the detailed view restores its issues", () => {
    const data: ToolEntryData = {
      name: "Bash",
      args: { command: "ls" },
      status: "error",
      payload: {
        kind: "preview",
        text: "Error: InputValidationError: Bash failed due to the following issue(s):\ncommand is required\ntimeout must be a number",
      },
    };

    const compact = plain(formatToolLines(data, 80));
    expect(compact.slice(1)).toEqual([`${GUTTER_HEAD}Invalid tool parameters`]);

    const detailed = plain(formatToolLines(data, 80, "detailed")).join("\n");
    expect(detailed).toContain("InputValidationError");
    expect(detailed).toContain("timeout must be a number");
  });

  it("opens a block for the shell cwd reset instead of continuing the output", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "cd /elsewhere && ls" },
          status: "ok",
          payload: {
            kind: "bash",
            stdout: "one\ntwo",
            stderr: "Shell cwd was reset to /workspace",
            exitCode: 0,
          },
        },
        80,
      ),
    );

    expect(lines.slice(1)).toEqual([
      `${GUTTER_HEAD}one`,
      `${GUTTER_CONT}two`,
      `${GUTTER_HEAD}Shell cwd was reset to /workspace`,
    ]);
  });

  it("surfaces empty-stream exit codes and no-output labels", () => {
    const noOutput = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "true" },
          status: "ok",
          payload: {
            kind: "bash",
            stdout: "(No output)",
            stderr: "",
            exitCode: 0,
          },
        },
        80,
      ),
    );
    const exitOnly = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "false" },
          status: "error",
          payload: {
            kind: "bash",
            stdout: "",
            stderr: "",
            exitCode: 1,
          },
        },
        80,
      ),
    );

    expect(noOutput.some((line) => line.includes("(No output)"))).toBe(true);
    expect(exitOnly.some((line) => line.includes("Error: Exit code 1"))).toBe(true);
  });

  it("folds Bash stdout past four rows in compact mode and expands in verbose/detailed", () => {
    const fourRows = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "seq 1 4" },
          status: "ok",
          payload: { kind: "bash", stdout: "1\n2\n3\n4\n", stderr: "", exitCode: 0 },
        },
        80,
        "compact",
      ),
    );
    expect(fourRows.slice(1)).toEqual([
      `${GUTTER_HEAD}1`,
      `${GUTTER_CONT}2`,
      `${GUTTER_CONT}3`,
      `${GUTTER_CONT}4`,
    ]);

    const data: ToolEntryData = {
      name: "Bash",
      args: { command: "seq 1 15" },
      status: "ok",
      payload: {
        kind: "bash",
        stdout: Array.from({ length: 15 }, (_, i) => String(i + 1)).join("\n"),
        stderr: "",
        exitCode: 0,
      },
    };
    const compact = plain(formatToolLines(data, 80, "compact"));
    expect(compact.slice(1)).toEqual([
      `${GUTTER_HEAD}1`,
      `${GUTTER_CONT}2`,
      `${GUTTER_CONT}3`,
      `${GUTTER_CONT}… +12 lines (ctrl+o to expand)`,
    ]);

    const detailed = plain(formatToolLines(data, 80, "detailed"));
    expect(detailed.slice(1)).toHaveLength(15);
    expect(detailed.at(-1)).toBe(`${GUTTER_CONT}15`);
    expect(detailed.join("\n")).not.toContain("(ctrl+o to expand)");
  });

  it("prefixes non-zero Bash errors with Exit code, caps at 10 rows in compact mode, and expands on Ctrl+O", () => {
    const data: ToolEntryData = {
      name: "Bash",
      args: { command: "failing" },
      status: "error",
      payload: {
        kind: "bash",
        stdout: "",
        stderr: Array.from({ length: 12 }, (_, i) => `err_${i + 1}`).join("\n"),
        exitCode: 1,
      },
    };
    const compact = plain(formatToolLines(data, 80, "compact"));
    expect(compact.slice(1)).toEqual([
      `${GUTTER_HEAD}Error: Exit code 1`,
      `${GUTTER_CONT}err_1`,
      `${GUTTER_CONT}err_2`,
      `${GUTTER_CONT}err_3`,
      `${GUTTER_CONT}err_4`,
      `${GUTTER_CONT}err_5`,
      `${GUTTER_CONT}err_6`,
      `${GUTTER_CONT}err_7`,
      `${GUTTER_CONT}err_8`,
      `${GUTTER_CONT}err_9`,
      `${GUTTER_CONT}… +3 lines (ctrl+o to expand)`,
    ]);

    const detailed = plain(formatToolLines(data, 80, "detailed"));
    expect(detailed.slice(1)).toHaveLength(13);
    expect(detailed[1]).toBe(`${GUTTER_HEAD}Error: Exit code 1`);
    expect(detailed.at(-1)).toBe(`${GUTTER_CONT}err_12`);
    expect(detailed.join("\n")).not.toContain("(ctrl+o to expand)");
  });

  it("shows Running… and the background hint while Bash is live", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "sleep 5" },
          status: "running",
          elapsedMs: 3_500,
          payload: null,
        },
        80,
      ),
    );

    expect(lines.some((line) => line.includes("Running… (3s)"))).toBe(true);
    expect(lines.some((line) => line.includes("ctrl+b"))).toBe(true);
  });

  it("indents multiline Bash commands beneath the tool name when expanded", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "git commit -m \"$(cat <<'EOF'\nsubject\n\nbody\nEOF\n)\"" },
          status: "ok",
          payload: { kind: "bash", stdout: "done", stderr: "", exitCode: 0 },
        },
        80,
        "verbose",
      ),
    );

    expect(lines[0]).toBe(`${Glyph.bullet} Bash(git commit -m "$(cat <<'EOF'`);
    expect(lines[1]).toBe("      subject");
    expect(lines[2]).toBe("      ");
    expect(lines[3]).toBe("      body");
    expect(lines[5]).toBe('      )")');
  });

  it("clips the compact Bash header to two lines with an ellipsis", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: "git commit -m \"$(cat <<'EOF'\nsubject\n\nbody\nEOF\n)\"" },
          status: "ok",
          payload: { kind: "bash", stdout: "done", stderr: "", exitCode: 0 },
        },
        80,
      ),
    );

    expect(lines[0]).toBe(`${Glyph.bullet} Bash(git commit -m "$(cat <<'EOF'`);
    expect(lines[1]).toBe("      subject…)");
    expect(lines.filter((line) => line.startsWith("      ")).length).toBe(1);
  });

  it("clips a long single-line compact Bash header at 160 characters", () => {
    const command = `echo ${"x".repeat(200)}`;
    const lines = plain(
      formatToolLines({ name: "Bash", args: { command }, status: "ok", payload: null }, 400),
    );
    const verbose = plain(
      formatToolLines(
        { name: "Bash", args: { command }, status: "ok", payload: null },
        400,
        "verbose",
      ),
    );

    expect(lines[0]).toBe(`${Glyph.bullet} Bash(${command.slice(0, 160)}…)`);
    expect(verbose[0]).toBe(`${Glyph.bullet} Bash(${command})`);
  });

  it("keeps a short compact Bash header whole", () => {
    const lines = plain(
      formatToolLines(
        { name: "Bash", args: { command: "printf hello" }, status: "ok", payload: null },
        80,
      ),
    );
    expect(lines[0]).toBe(`${Glyph.bullet} Bash(printf hello)`);
  });

  it("keeps a long single-token command inside the terminal width", () => {
    const command =
      "echo alpha-bravo-charlie-delta-echo-foxtrot-golf-hotel-india-juliett-kilo-lima-mike-november";

    // Neighbouring widths, so this cannot pass by landing on one lucky column count.
    for (const width of [86, 87, 88, 89]) {
      const lines = plain(
        formatToolLines({ name: "Bash", args: { command }, status: "ok", payload: null }, width),
      );

      // A row wider than the terminal is folded by the terminal itself, which drops
      // the overflow onto a row carrying none of the continuation indent.
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);

      expect(lines[0]).toStartWith(`${Glyph.bullet} Bash(`);
      expect(lines.at(-1)).toEndWith(")");
      for (const line of lines.slice(1)) expect(line).toStartWith("      ");

      // Peeling the head off the first row and the indent off the rest must give the
      // command back whole: no column may be dropped or duplicated by the wrap.
      const rejoined = lines
        .map((line, index) =>
          index === 0 ? line.slice(`${Glyph.bullet} Bash(`.length) : line.slice(6),
        )
        .join("");
      expect(rejoined).toBe(`${command})`);
    }
  });
});

describe("nested subagent rows", () => {
  it("keeps the head bullet/loader and gutter-prefixed nested tool lines", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Agent",
          args: { subagent_type: "general-purpose", description: "scan files" },
          status: "running",
          payload: null,
          elapsedMs: 2_400,
          nested: [
            {
              toolName: "Bash",
              args: { command: "echo one" },
              running: true,
            },
            {
              toolName: "Edit",
              args: {
                file_path: "/workspace/a.ts",
                old_string: "a",
                new_string: "b",
              },
              running: false,
            },
          ],
        },
        80,
      ),
    );

    expect(lines[0]?.startsWith(`${Glyph.bullet} `)).toBe(true);
    expect(lines[0]).toContain("scan files");
    expect(
      lines.some((line) => line.startsWith(GUTTER_HEAD) && line.includes("Bash(echo one)")),
    ).toBe(true);
    expect(
      lines.some(
        (line) => line.startsWith(GUTTER_CONT) && line.includes("Update(/workspace/a.ts)"),
      ),
    ).toBe(true);
    expect(lines.some((line) => line.includes("ctrl+b"))).toBe(true);
  });

  it("prefers argumentLabel for task-projected nested rows and hides silent tools", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Agent",
          args: { description: "work" },
          status: "running",
          payload: null,
          nested: [
            {
              toolName: "Bash",
              args: null,
              running: true,
              argumentLabel: "ls -la",
            },
            {
              toolName: "ToolSearch",
              args: { query: "select:WebFetch" },
              running: false,
            },
          ],
        },
        80,
      ),
    );

    expect(lines.some((line) => line.includes("Bash(ls -la)"))).toBe(true);
    expect(lines.some((line) => line.includes("ToolSearch"))).toBe(false);
    expect(lines.some((line) => line.trim().length === 0)).toBe(false);
  });

  it("truncates nested tool rows with an ellipsis at narrow widths", () => {
    const lines = plain(
      formatToolLines(
        {
          name: "Agent",
          args: { description: "x" },
          status: "running",
          payload: null,
          nested: [
            {
              toolName: "Bash",
              args: { command: "abcdefghijklmnopqrstuvwxyz" },
              running: true,
            },
          ],
        },
        20,
      ),
    );

    const nested = lines.find((line) => line.startsWith(GUTTER_HEAD));
    expect(nested).toContain("…");
    expect(nested).not.toContain("abcdefghijk");
  });
});

describe("the running tool bullet", () => {
  function head(status: ToolEntryData["status"], overrides: Partial<ToolEntryData> = {}): string {
    const lines = formatToolLines(
      { name: "Bash", args: { command: "sleep 30" }, status, payload: null, ...overrides },
      80,
    );
    return lines[0] ?? "";
  }

  function expectGlyph(
    line: string,
    glyph: string,
    color: NonNullable<(typeof Color)[keyof typeof Color]>,
    dim: boolean,
  ): void {
    expect(line).toContain(renderTextWithStyles(`${glyph} `, { color, dim }));
  }

  it("alternates the live bullet every 600 ms", () => {
    expect(stripAnsi(head("running", { elapsedMs: 0 }))).toStartWith(`${Glyph.bullet} Bash`);
    expect(stripAnsi(head("running", { elapsedMs: 599 }))).toStartWith(`${Glyph.bullet} Bash`);
    expect(stripAnsi(head("running", { elapsedMs: 600 }))).toStartWith("  Bash");
    expect(stripAnsi(head("running", { elapsedMs: 1_199 }))).toStartWith("  Bash");
    expect(stripAnsi(head("running", { elapsedMs: 1_200 }))).toStartWith(`${Glyph.bullet} Bash`);
  });

  it("uses muted dim glyphs for unresolved tools and terminal colours for results", () => {
    expectGlyph(head("queued", { elapsedMs: 0 }), Glyph.bullet, Color.muted, true);
    expectGlyph(head("running", { elapsedMs: 0 }), Glyph.bullet, Color.muted, true);
    expectGlyph(head("ok", { elapsedMs: 600 }), Glyph.bullet, Color.success, false);
    expectGlyph(head("error", { elapsedMs: 600 }), Glyph.bullet, Color.error, false);
  });

  it("keeps a steady bullet for completed, errored, backgrounded, and non-live tools", () => {
    expect(stripAnsi(head("ok", { elapsedMs: 600 }))).toStartWith(`${Glyph.bullet} Bash`);
    expect(stripAnsi(head("error", { elapsedMs: 600 }))).toStartWith(`${Glyph.bullet} Bash`);
    expect(stripAnsi(head("running"))).toStartWith(`${Glyph.bullet} Bash`);
    expect(stripAnsi(head("running", { elapsedMs: 600, isBackgrounded: true }))).toStartWith(
      `${Glyph.bullet} Bash`,
    );
    expectGlyph(
      head("running", { elapsedMs: 600, isBackgrounded: true }),
      Glyph.bullet,
      Color.muted,
      true,
    );
  });
});

/**
 * A server writes its own argument names and can hand over a whole script, so the
 * MCP header is the one whose length nothing upstream bounds. It spends the columns
 * left beside the tool name and stops there — the conversation above a call must
 * stay readable however large the payload was.
 */
describe("MCP tool header", () => {
  const WIRE_NAME = wireToolName("plugin:sample:sample", "run_script");

  beforeAll(() => {
    register({
      schema: { name: WIRE_NAME, description: "sample", inputSchema: { type: "object" } },
      run: async (call) => ({ tool_use_id: call.id, content: "", isError: false }),
      render: makeMcpRenderHooks("plugin:sample:sample", {
        name: "run_script",
        title: "Run Script",
        description: "sample",
      }),
    });
  });

  afterAll(() => {
    unregister(WIRE_NAME);
  });

  function mcpEntry(args: Record<string, unknown>): ToolEntryData {
    return { name: WIRE_NAME, args, status: "ok", payload: null };
  }

  it("holds a long argument to one row and marks the clip before the closing bracket", () => {
    const script = `async () => { ${"const value = 1; ".repeat(200)} }`;
    const lines = plain(formatToolLines(mcpEntry({ script }), 100));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`${Glyph.bullet} plugin:sample:sample - Run Script (MCP)(script:`);
    expect(lines[0]).toEndWith("…)");
    expect(stringWidth(lines[0] ?? "")).toBe(100);
  });

  it("clips against the columns left beside the name, so a narrower frame shows less", () => {
    const script = `async () => { ${"const value = 1; ".repeat(200)} }`;
    const wide = plain(formatToolLines(mcpEntry({ script }), 120));
    const narrow = plain(formatToolLines(mcpEntry({ script }), 60));

    expect(wide).toHaveLength(1);
    expect(narrow).toHaveLength(1);
    expect(stringWidth(narrow[0] ?? "")).toBeLessThan(stringWidth(wide[0] ?? ""));
    expect(stringWidth(wide[0] ?? "")).toBeLessThanOrEqual(120);
    expect(stringWidth(narrow[0] ?? "")).toBeLessThanOrEqual(60);
  });

  it("leaves a short argument whole, brackets included", () => {
    const lines = plain(formatToolLines(mcpEntry({ url: "https://example.test" }), 100));

    expect(lines).toEqual([
      `${Glyph.bullet} plugin:sample:sample - Run Script (MCP)(url: "https://example.test")`,
    ]);
  });

  it("never splits a wide glyph across the clip boundary", () => {
    const lines = plain(formatToolLines(mcpEntry({ label: "廣".repeat(200) }), 80));

    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0] ?? "")).toBeLessThanOrEqual(80);
  });

  it("still wraps a non-MCP header, so the clip is scoped to MCP", () => {
    const description = "y".repeat(400);
    const lines = plain(
      formatToolLines(
        {
          name: "Agent",
          args: { subagent_type: "explore", description },
          status: "ok",
          payload: null,
        },
        80,
      ),
    );

    expect(lines.length).toBeGreaterThan(1);
  });
});

describe("file tool headers", () => {
  it("name a file inside the working directory by its relative path, on one row", () => {
    for (const name of ["Write", "Edit", "Read"]) {
      const lines = formatToolLines(
        {
          name,
          args: { file_path: `${process.cwd()}/<dir>/<file>.txt`, content: "", old_string: "" },
          status: "queued",
          payload: null,
        },
        100,
      );

      expect(plain(lines)[0]).toEndWith(`(${join("<dir>", "<file>.txt")})`);
      expect(lines).toHaveLength(1);
    }
  });

  it("renders a newly created Write file with numbered lines capped at 10 in compact mode and full in Ctrl+O", () => {
    const filePath = `${process.cwd()}/fresh.txt`;
    const content =
      Array.from({ length: 15 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`).join("\n") + "\n";
    const payload = payloadFromResult({
      name: "Write",
      args: { file_path: filePath, content },
      content: JSON.stringify({
        status: "ok",
        file_path: filePath,
        created: true,
        bytes_written: content.length,
        numLines: 16,
        diff: "--- fresh.txt\n+++ fresh.txt\n@@ -0,0 +1,15 @@\n+w01\n",
      }),
    });
    const data: ToolEntryData = {
      name: "Write",
      args: { file_path: filePath, content },
      status: "ok",
      payload,
    };

    const compact = plain(formatToolLines(data, 120, "compact"));
    expect(compact[1]).toBe(`${GUTTER_HEAD}Wrote 15 lines to fresh.txt`);
    expect(compact[2]).toBe(`${GUTTER_CONT}  1 w01`);
    expect(compact[11]).toBe(`${GUTTER_CONT} 10 w10`);
    expect(compact[12]).toBe(`${GUTTER_CONT}… +5 lines (ctrl+o to expand)`);
    expect(compact).toHaveLength(13);

    const detailed = plain(formatToolLines(data, 200, "detailed"));
    expect(detailed[1]).toBe(`${GUTTER_HEAD}Wrote 15 lines to ${filePath}`);
    expect(detailed[16]).toBe(`${GUTTER_CONT} 15 w15`);
    expect(detailed.join("\n")).not.toContain("(ctrl+o to expand)");
    expect(detailed).toHaveLength(17);
  });

  it.each([
    [{ offset: 101, limit: 8 }, " · lines 101-108"],
    [{ offset: 101 }, " · from line 101"],
    [{ limit: 8 }, " · lines 1-8"],
    [{ offset: 101, limit: 1 }, " · lines 101-101"],
    [{ pages: "2-4", offset: 101, limit: 8 }, " · pages 2-4"],
    [{}, ""],
  ])("shows the requested Read range in every presentation: %j", (range, suffix) => {
    const filePath = `${process.cwd()}/sample.ts`;
    for (const presentation of ["compact", "detailed"] as const) {
      const rows = plain(
        formatToolLines(
          {
            name: "Read",
            args: { file_path: filePath, ...range },
            status: "ok",
            payload: { kind: "preview", text: "Read 8 lines" },
          },
          Math.max(120, stringWidth(filePath) + 60),
          presentation,
        ),
      );
      const displayPath = presentation === "compact" ? "sample.ts" : filePath;
      expect(rows[0]).toBe(`${Glyph.bullet} Read(${displayPath}${suffix})`);
      expect(rows[1]).toBe(`${GUTTER_HEAD}Read 8 lines`);
      expect(rows).toHaveLength(2);
    }
  });

  it("middle-truncates long file paths while preserving Read line ranges in compact mode and Ctrl+O", () => {
    const deepRel = "src/deeply/nested/directory/structure/for/testing/path/shortening/sample.txt";
    const deepAbs = join(process.cwd(), deepRel);
    const compact = plain(
      formatToolLines(
        {
          name: "Read",
          args: { file_path: deepAbs, offset: 2, limit: 3 },
          status: "ok",
          payload: null,
        },
        60,
        "compact",
      ),
    );
    expect(compact).toHaveLength(1);
    expect(compact[0]).toStartWith(`${Glyph.bullet} Read(${join("src", "deeply")}${sep}`);
    expect(compact[0]).toEndWith(`${join("…", "sample.txt")} · lines 2-4)`);
    expect(stringWidth(compact[0] ?? "")).toBeLessThanOrEqual(60);

    const detailed = plain(
      formatToolLines(
        {
          name: "Read",
          args: { file_path: deepAbs, offset: 2, limit: 3 },
          status: "ok",
          payload: null,
        },
        Math.max(200, stringWidth(deepAbs) + 40),
        "detailed",
      ),
    );
    expect(detailed.join("")).toContain(`Read(${deepAbs} · lines 2-4)`);
  });

  it("formats Bash sed -i edits as Update(displayPath) in compact and full path in Ctrl+O", () => {
    const targetAbs = `${process.cwd()}/src/sample.ts`;
    const sedCompact = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: `sed -i '' 's/a/b/g' ${targetAbs}` },
          status: "ok",
          payload: null,
        },
        100,
        "compact",
      ),
    );
    expect(sedCompact[0]).toBe(`${Glyph.bullet} Update(${join("src", "sample.ts")})`);

    const sedDetailed = plain(
      formatToolLines(
        {
          name: "Bash",
          args: { command: `sed -i '' 's/a/b/g' ${targetAbs}` },
          status: "ok",
          payload: null,
        },
        200,
        "detailed",
      ),
    );
    expect(sedDetailed[0]).toBe(`${Glyph.bullet} Update(${targetAbs})`);
  });

  describe("Read task logs", () => {
    function readEntry(path: string): ToolEntryData {
      return { name: "Read", args: { file_path: path }, status: "ok", payload: null };
    }

    function expectLogHeader(id: string, label: string): void {
      const row = readEntry(join(taskArtifactDirectory(), `${id}.log`));
      for (const mode of ["compact", "verbose", "detailed"] as const) {
        expect(plain(formatToolLines(row, 100, mode))[0]).toBe(`${Glyph.bullet} ${label} ${id}`);
      }
    }

    it.each([
      ["a1b2c3d4", "Read agent output"],
      ["b12345678", "Read Bash output"],
      ["m12345678", "Read task output"],
      ["unknown", "Read task output"],
    ])("labels %s by prefix when the task is absent", expectLogHeader);

    it("keeps a matching filename outside the task directory as a file read", () => {
      const row = readEntry(join(process.cwd(), "b12345678.log"));
      const [header] = plain(formatToolLines(row, 100, "compact"));
      expect(header).toBe(`${Glyph.bullet} Read(b12345678.log)`);
    });

    it("prefers the registered kind over the prefix", () => {
      const task = startShellTask({
        shellId: "a12345678",
        command: "pwd",
        parentToolCallId: "shell-call",
      });
      try {
        expectLogHeader(task.id, "Read Bash output");
      } finally {
        removeTask(task.id);
      }
    });
  });

  it("shows a nonzero WebFetch offset only in the detailed header", () => {
    const row = {
      name: "WebFetch",
      args: { url: "https://example.test/page", offset: 49999 },
      status: "ok" as const,
      payload: null,
    };
    expect(plain(formatToolLines(row, 140, "compact"))[0]).toBe(
      `${Glyph.bullet} Fetch(https://example.test/page)`,
    );
    expect(plain(formatToolLines(row, 140, "detailed"))[0]).toBe(
      `${Glyph.bullet} Fetch(url: "https://example.test/page", offset: 49999)`,
    );
    expect(
      plain(formatToolLines({ ...row, args: { ...row.args, offset: 0 } }, 140, "detailed"))[0],
    ).toBe(`${Glyph.bullet} Fetch(url: "https://example.test/page")`);
  });

  it("expands WebFetch and WebSearch headers in Ctrl+O and strips leading slash on Skill", () => {
    const fetchCompact = plain(
      formatToolLines(
        {
          name: "WebFetch",
          args: { url: "https://example.test/page" },
          status: "ok",
          payload: null,
        },
        120,
        "compact",
      ),
    );
    const fetchDetailed = plain(
      formatToolLines(
        {
          name: "WebFetch",
          args: { url: "https://example.test/page" },
          status: "ok",
          payload: null,
        },
        120,
        "detailed",
      ),
    );
    expect(fetchCompact[0]).toBe(`${Glyph.bullet} Fetch(https://example.test/page)`);
    expect(fetchDetailed[0]).toBe(`${Glyph.bullet} Fetch(url: "https://example.test/page")`);

    const searchDetailed = plain(
      formatToolLines(
        {
          name: "WebSearch",
          args: {
            query: "bun test",
            allowed_domains: ["bun.sh"],
            blocked_domains: ["example.com"],
          },
          status: "ok",
          payload: null,
        },
        140,
        "detailed",
      ),
    );
    expect(searchDetailed[0]).toBe(
      `${Glyph.bullet} Web Search("bun test", only allowing domains: bun.sh, blocking domains: example.com)`,
    );

    const skillRow = plain(
      formatToolLines(
        {
          name: "Skill",
          args: { skill: "/loop" },
          status: "ok",
          payload: null,
        },
        80,
        "compact",
      ),
    );
    expect(skillRow[0]).toBe(`${Glyph.bullet} Skill(loop)`);
  });
});

it("shows the Computer Use goal, receipt and reason instead of a field count", () => {
  const args = { action: "run", goal: "Find orders" };
  const content = JSON.stringify({
    state: "blocked",
    taskId: "cu_1",
    reason: "Screen access denied",
  });
  expect(payloadFromResult({ name: "ComputerUse", args, content })).toEqual({
    kind: "preview",
    text: "Find orders · Task cu_1 · blocked · Screen access denied",
  });
});

it("shows the safety review and counters for a screen task status", () => {
  const content = JSON.stringify({
    state: "running",
    notice: "Checking this action…",
    checked: 2,
    approved: 1,
    declined: 0,
    blocked: 0,
  });
  expect(payloadFromResult({ name: "ComputerUse", args: { action: "status" }, content })).toEqual({
    kind: "preview",
    text: "Computer Use · running · Checking this action… · 2 checked · 0 blocked · 1 approved · 0 declined",
  });
});
