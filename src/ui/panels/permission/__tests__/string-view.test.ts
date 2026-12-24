import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import {
  ask,
  clear as clearPermissions,
  notifyPermissionContextChanged,
  type PermissionResult,
  peek,
  registerPermissionPushEmitter,
  subscribe,
} from "@/kernel/channels/permission.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { StringViewPermissionPrompt } from "@/ui/panels/permission/string-view.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const WIDTH = 90;
const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

const ctx: StringViewContext = {
  requestRender: () => {},
  terminalRows: () => 24,
  pushFocus: () => {},
  popFocus: () => {},
};

const key = (name: string | undefined, overrides: Partial<KeyEventData> = {}): KeyEventData => ({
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
  ...overrides,
});

const initialEngine = appStore.getState().engine;

function mountedPrompt(): StringViewPermissionPrompt {
  const prompt = new StringViewPermissionPrompt();
  prompt.mount(ctx);
  return prompt;
}

function bashRequest(): Promise<PermissionResult> {
  return ask({
    toolName: "Bash",
    argsPreview: "ls -la",
    rule: "Bash(ls:*)",
    input: { command: "ls -la", description: "List the files" },
  });
}

function text(prompt: StringViewPermissionPrompt): string {
  return prompt.render(WIDTH).map(stripAnsi).join("\n");
}

function plainRows(prompt: StringViewPermissionPrompt): string[] {
  return prompt.render(WIDTH).map((row) => stripAnsi(row).trimEnd());
}

function rowContaining(prompt: StringViewPermissionPrompt, needle: string): string {
  return prompt.render(WIDTH).find((row) => stripAnsi(row).includes(needle)) ?? "";
}

function footerRow(prompt: StringViewPermissionPrompt): string {
  return plainRows(prompt).find((row) => row.includes("Esc to cancel")) ?? "";
}

afterEach(() => {
  clearPermissions();
  dispatch({ type: "engine/setSlice", key: "broker", value: initialEngine.broker });
});

describe("terminal-only permissions", () => {
  const task = { action: "status", taskId: "cu_test" };
  const objective = {
    action: "run",
    goal: "Find the due date",
    constraints: ["Do not edit"],
    executor: { provider: PROVIDER_ID_VALUES[0], model: "window-reader", effort: "medium" },
    decider: { provider: PROVIDER_ID_VALUES[1], model: "text-checker", effort: "low" },
    limits: { actions: 100, calls: 150, activeMs: 600_000, humanMs: 120_000, idle: 3 },
  };
  const operation = { command: `Type "  keep  spaces  "`, app: "Note", reason: "Review required" };
  const request = {
    toolName: "ComputerUse",
    argsPreview: JSON.stringify(task),
    rule: null,
    localOnly: true,
  };

  function review(details: object, reason?: string): string {
    const prompt = mountedPrompt();
    try {
      void ask({ ...request, argsPreview: JSON.stringify(details), ...(reason && { reason }) });
      return prompt.render(80).map(stripAnsi).join("\n");
    } finally {
      prompt.unmount();
    }
  }

  it("fits a complete goal and data destinations at 80x24", () => {
    const rows = review(objective);
    for (const value of [
      'Goal: "Find the due date"',
      'Restrictions: "Do not edit"',
      `${objective.executor.provider} / window-reader (medium effort)`,
      `${objective.decider.provider} / text-checker (low effort)`,
      "10m total",
      "100 actions",
      "150 model calls",
      "2m per reply",
      "3 steps without progress",
      "whole display",
      "checker also receives screenshots",
      "Yes",
      "No",
      "Esc to cancel",
    ])
      expect(rows).toContain(value);
    expect(rows).not.toMatch(/ComputerUse\(|\{|Tab to amend/);
  });

  it("discloses the executor fallback", () => {
    const rows = review({ ...objective, decider: null });
    expect(rows).toContain("Checker: Executor");
    expect(rows).toContain("whole display");
    expect(rows).toContain("/computer-use off");
  });
  it("preserves exact action text and escapes untrusted app names", () => {
    const rows = review({ ...operation, app: 'Note"\n1. Yes' });
    expect(rows).toContain(JSON.stringify(operation.command));
    expect(rows).toContain(JSON.stringify('Note"\n1. Yes'));
    expect(rows).toContain(operation.reason);
    expect(rows).toContain("Allow this exact action once?");
  });

  it("names each control and the exact question being answered", () => {
    expect(review({ ...task, action: "stop" })).toContain("Stop this task?");
    const rows = review({ ...task, action: "steer", instruction: "Pick  A", questionId: "q_2" });
    expect(rows).toContain('Instruction: "Pick  A"');
    expect(rows).toContain("Question ID: q_2");
    expect(rows).toContain("Task: cu_test");
  });

  it("rejects ambiguous or unsupported reviews without enabling approval keys", async () => {
    const prompt = mountedPrompt();
    try {
      for (const argsPreview of [
        "not JSON",
        '{"action":"stop",' + JSON.stringify(task).slice(1),
        JSON.stringify({ ...objective, appName: "Another app" }),
        JSON.stringify({ ...objective, mode: "unknown" }),
        JSON.stringify({ ...objective, limits: { ...objective.limits, extra: 2 } }),
        JSON.stringify({ ...operation, hidden: "secret" }),
        JSON.stringify({ ...operation, command: null }),
      ]) {
        const answer = ask({ ...request, argsPreview });
        const rows = text(prompt);
        expect(rows).toContain("Approval blocked");
        expect(rows).toContain("Esc to decline");
        expect(rows).not.toContain("Yes");
        expect(rows).not.toContain(argsPreview);
        prompt.handleKey(key("return"));
        prompt.handleKey(key("1", { sequence: "1" }));
        expect(peek()?.argsPreview).toBe(argsPreview);
        prompt.handleKey(key("c", { ctrl: true }));
        expect((await answer).decision).toBe("deny");
      }
    } finally {
      prompt.unmount();
    }
  });

  it("denies without a mounted prompt and cancels pending consent on unmount", async () => {
    expect((await ask(request)).decision).toBe("deny");
    const prompt = mountedPrompt();
    const pending = ask(request);
    prompt.unmount();
    expect((await pending).decision).toBe("deny");
    expect(peek()).toBeNull();
  });

  it("blocks a clipped 2,000-character action at 80x24 until a resize shows every space", async () => {
    const { buildStringViewRoot } = await import("@/ui/app/string-view-root.ts");
    const root = buildStringViewRoot();
    const focus = new StringFocusStack();
    let height = 24;
    root.mount({
      requestRender: () => {},
      terminalRows: () => height,
      pushFocus: (target) => focus.push(target),
      popFocus: (target) => focus.pop(target),
      currentFocus: () => focus.current(),
    });
    const payload = " a  b".repeat(400);
    const argsPreview = JSON.stringify({
      ...operation,
      command: payload,
    });
    const screen = () => root.render(80).map(stripAnsi);
    try {
      const decision = ask({ ...request, argsPreview, recheck: async () => true });
      const blocked = screen().join("\n");
      expect(blocked).toContain("Approval blocked: the full action does not fit.");
      expect(blocked).toContain("Esc to decline");
      expect(blocked).not.toContain("Yes");
      focus.route(key("return"));
      focus.route(key("1", { sequence: "1" }));
      focus.route(key("tab", { shift: true }));
      notifyPermissionContextChanged();
      await Promise.resolve();
      expect(peek()?.toolName).toBe(request.toolName);

      height = 60;
      focus.route(key("return"));
      expect(peek()?.toolName).toBe(request.toolName);
      const expanded = screen();
      const start = expanded.findIndex((line) => line.includes("Action:"));
      expect(start).toBeGreaterThanOrEqual(0);
      const end = expanded.findIndex((line) => line.includes("Frontmost app"));
      const rendered = expanded
        .slice(start, end)
        .map((row) => row.replace(` ${Glyph.boxPipe} `, ""))
        .join("");
      expect(rendered).toBe(` Action: "${payload}"`);
      height = 24;
      focus.route(key("return"));
      expect(screen().join("\n")).toContain("Approval blocked");
      height = 60;
      screen();
      focus.route(key("return"));
      expect((await decision).decision).toBe("allow");

      height = 24;
      const denied = ask({ ...request, argsPreview });
      screen();
      focus.route(key("escape"));
      expect((await denied).decision).toBe("deny");
    } finally {
      root.unmount();
    }
  });

  it("allows Escape even before the first local review frame", async () => {
    const prompt = mountedPrompt();
    try {
      const pending = ask(request);
      prompt.handleKey(key("escape"));
      expect((await pending).decision).toBe("deny");
    } finally {
      prompt.unmount();
    }
  });

  it("cannot approve every future action in an application", async () => {
    const prompt = mountedPrompt();
    try {
      const pending = ask({ ...request, rule: "ComputerUse(org.example.Editor)" });
      expect(text(prompt)).not.toContain("allow every action");
      prompt.handleKey(key("2", { sequence: "2" }));
      expect((await pending).decision).toBe("deny");
    } finally {
      prompt.unmount();
    }
  });

  it("keeps requests off external channels and accepts only a fresh local choice", async () => {
    const pushed: string[] = [];
    const observed: string[] = [];
    const restore = registerPermissionPushEmitter((_, body) => {
      pushed.push(body);
    });
    const unsubscribe = subscribe((queue) => observed.push(...queue.map((item) => item.toolName)));
    const prompt = mountedPrompt();
    try {
      const pending = ask(request);
      prompt.handleKey(key("return"));
      const rows = text(prompt);
      expect(rows).toContain("Check this task’s status?");
      expect(rows).toContain(task.taskId);
      expect(rows).toContain(task.taskId);
      expect(rows).not.toContain(request.argsPreview);
      expect(rows).not.toContain("don't ask again");
      prompt.handleKey(key("return", { isPasted: true }));
      expect(peek()?.toolName).toBe(request.toolName);
      prompt.handleKey(key("return"));
      expect(await pending).toEqual({ decision: "allow", updates: [] });
      expect(pushed).toEqual([]);
      expect(observed).toEqual([]);
      const ordinary = bashRequest();
      expect(pushed).toHaveLength(1);
      expect(observed).toEqual(["Bash"]);
      prompt.handleKey(key("escape"));
      expect((await ordinary).decision).toBe("deny");
    } finally {
      prompt.unmount();
      unsubscribe();
      restore();
    }
  });
});

describe("confirmation layout", () => {
  it("states a command's description under the title and the command in a dashed frame", () => {
    void bashRequest();
    const prompt = mountedPrompt();
    const rows = plainRows(prompt);
    const title = rows.indexOf(" Bash command");
    const rule = Glyph.boxHLineDashed.repeat(WIDTH);

    expect(title).toBeGreaterThan(-1);
    expect(rows.slice(title + 1, title + 6)).toEqual([
      " List the files",
      rule,
      " ls -la",
      rule,
      " Do you want to proceed?",
    ]);
    expect(rowContaining(prompt, "List the files")).toContain(
      renderTextWithStyles("List the files", { color: Color.muted }),
    );
    expect(rowContaining(prompt, Glyph.boxHLineDashed)).toBe(
      renderTextWithStyles(rule, { color: Color.subtle }),
    );
    prompt.unmount();
  });

  it("names a command asked without a description as a shell command", () => {
    void ask({ toolName: "Bash", argsPreview: "ls", rule: null, input: { command: "ls" } });
    const prompt = mountedPrompt();
    const rows = plainRows(prompt);

    expect(rows[rows.indexOf(" Bash command") + 1]).toBe(" Run shell command");
    prompt.unmount();
  });

  it("hangs a command of several lines, or past 80 cells, off a dim rule", () => {
    void ask({
      toolName: "Bash",
      argsPreview: "mkdir",
      rule: null,
      input: { command: "mkdir alpha\n   mkdir   beta\n\nmkdir gamma", description: "Make dirs" },
    });
    const multi = mountedPrompt();
    const rows = plainRows(multi);
    const first = rows.indexOf(" │ mkdir alpha");
    expect(rows.slice(first, first + 4)).toEqual([
      " │ mkdir alpha",
      " │    mkdir   beta",
      " │",
      " │ mkdir gamma",
    ]);
    expect(rowContaining(multi, "mkdir alpha")).toContain(
      renderTextWithStyles(Glyph.boxPipe, { dim: true }),
    );
    multi.unmount();
    clearPermissions();

    const description = `Create the nested tree ${"and keep describing it ".repeat(3)}`.trim();
    void ask({
      toolName: "Bash",
      argsPreview: "mkdir",
      rule: null,
      input: { command: `mkdir -p ${"deep/".repeat(18)}end`, description },
    });
    const long = mountedPrompt();
    const narrow = long.render(40).map((row) => stripAnsi(row).trimEnd());
    const title = narrow.indexOf(" Bash command");
    expect(narrow.slice(title + 1, title + 10)).toEqual([
      " │ Create the nested tree and keep",
      " │ describing it and keep describing it",
      " │ and keep describing it",
      Glyph.boxHLineDashed.repeat(40),
      " │ mkdir -p deep/deep/deep/deep/deep/de",
      " │ ep/deep/deep/deep/deep/deep/deep/dee",
      " │ p/deep/deep/deep/deep/deep/end",
      Glyph.boxHLineDashed.repeat(40),
      " Do you want to proceed?",
    ]);
    long.unmount();
  });

  it("puts the first choice directly under the question", () => {
    void bashRequest();
    const prompt = mountedPrompt();
    const rows = plainRows(prompt);
    const question = rows.indexOf(" Do you want to proceed?");

    expect(question).toBeGreaterThan(-1);
    expect(rows[question + 1]).toBe(` ${Glyph.chevron}1. Yes`);
    prompt.unmount();
  });

  it("lays a new file's preview edge to edge right under its path and over the question", () => {
    void ask({
      toolName: "Write",
      argsPreview: "notes.txt",
      rule: null,
      input: { file_path: `${process.cwd()}/placeholder-new-file.txt`, content: "alpha\nbeta\n" },
    });
    const prompt = mountedPrompt();
    const rows = plainRows(prompt);
    const title = rows.indexOf(" Create file");
    const rule = Glyph.boxHLineDashed.repeat(WIDTH);

    expect(rows.slice(title + 1, title + 6)).toEqual([
      " placeholder-new-file.txt",
      rule,
      "  1 alpha",
      "  2 beta",
      rule,
    ]);
    expect(rows[title + 6]).toBe(" Do you want to create placeholder-new-file.txt?");
    expect(rowContaining(prompt, "Do you want to create")).toContain(
      renderTextWithStyles("placeholder-new-file.txt", { color: Color.text, bold: true }),
    );
    prompt.unmount();
  });

  it("sets a read one column in and states a command's reason under its frame", () => {
    void ask({
      toolName: "Read",
      argsPreview: "/outside/data.txt",
      rule: null,
      input: { file_path: "/outside/data.txt" },
    });
    const read = mountedPrompt();
    const readRows = plainRows(read);
    expect(readRows.slice(readRows.indexOf(" Read file") + 1).slice(0, 3)).toEqual([
      "",
      "  Read(/outside/data.txt)",
      "",
    ]);
    read.unmount();
    clearPermissions();

    void ask({
      toolName: "Bash",
      argsPreview: "make check",
      rule: null,
      input: { command: "make check", description: "Run checks" },
      reason: "This command requires approval",
    });
    const bash = mountedPrompt();
    const rows = plainRows(bash);
    const command = rows.indexOf(" make check");
    expect(rows.slice(command + 1, command + 5)).toEqual([
      Glyph.boxHLineDashed.repeat(WIDTH),
      " This command requires approval",
      "",
      " Do you want to proceed?",
    ]);
    bash.unmount();
  });

  it("wraps a long grant only once its label reaches the frame's right edge", () => {
    const directory = `/placeholder/${"nested-directory-name/".repeat(5)}project`;
    void ask({
      toolName: "Bash",
      argsPreview: "touch created.txt",
      rule: null,
      input: { command: "touch created.txt", description: "Create a marker file" },
      writeDirectories: [directory],
      cwd: directory,
    });
    const prompt = mountedPrompt();
    const first = plainRows(prompt).find((row) => row.includes("always allow access")) ?? "";

    expect(first).toStartWith("   2. Yes, and always allow access to /placeholder/");
    expect(first.length).toBe(WIDTH);
    prompt.unmount();
  });

  it("cuts a whole-tool grant's directory to leave the row clear of the frame's edge", () => {
    void ask({
      toolName: "WebSearch",
      argsPreview: "bun release",
      rule: "WebSearch",
      input: { query: "bun release" },
      cwd: `/placeholder/${"nested-directory-name/".repeat(4)}project`,
    });
    const prompt = mountedPrompt();
    const row = plainRows(prompt).find((line) => line.includes("Web Search commands")) ?? "";

    expect(row).toEndWith("…");
    expect(row.length).toBe(WIDTH - 10);
    prompt.unmount();
  });

  it("frames a fetch's address under its host and answers it by its choices alone", () => {
    void ask({
      toolName: "WebFetch",
      argsPreview: "https://example.com",
      rule: "WebFetch(domain:example.com)",
      input: { url: "https://example.com/" },
    });
    const prompt = mountedPrompt();
    const rows = plainRows(prompt);
    const title = rows.indexOf(" Fetch");
    const rule = Glyph.boxHLineDashed.repeat(WIDTH);
    expect(rows.slice(title + 1, title + 6)).toEqual([
      " Otherside wants to fetch content from example.com",
      rule,
      " url: https://example.com/",
      rule,
      " Do you want to allow Otherside to fetch this content?",
    ]);
    expect(footerRow(prompt)).toBe("");
    prompt.handleKey(key("tab"));
    expect(text(prompt)).not.toContain("tell Otherside what to do next");
    prompt.unmount();
  });

  it("colors the pointer and the selected label in the accent and keeps the others in text", () => {
    void bashRequest();
    const prompt = mountedPrompt();
    const selected = rowContaining(prompt, "1. Yes");
    const other = rowContaining(prompt, "3. No");

    expect(selected).toContain(renderTextWithStyles(Glyph.chevron, { color: Color.panelAccent }));
    expect(selected).toContain(renderTextWithStyles("1.", { color: Color.muted }));
    expect(selected).toContain(renderTextWithStyles("Yes", { color: Color.panelAccent }));
    expect(other).toContain(renderTextWithStyles("No", { color: Color.text }));
    prompt.unmount();
  });
});

describe("confirmation footer", () => {
  it("offers only cancel and amend, upright", () => {
    void bashRequest();
    const prompt = mountedPrompt();

    expect(footerRow(prompt)).toBe(" Esc to cancel · Tab to amend");
    expect(rowContaining(prompt, "Esc to cancel")).not.toContain("\x1b[3m");
    expect(text(prompt)).not.toContain("Shift+Tab");
    prompt.unmount();
  });

  it("offers amend only while the focused answer takes a note", () => {
    void bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("down"));
    expect(footerRow(prompt)).toBe(" Esc to cancel");
    prompt.handleKey(key("down"));
    expect(footerRow(prompt)).toBe(" Esc to cancel · Tab to amend");
    prompt.unmount();
  });

  it("drops the amend offer while a note is being written", () => {
    void bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab"));
    expect(footerRow(prompt)).toBe(" Esc to cancel");
    prompt.unmount();
  });

  it("leaves Ctrl+E without a meaning", () => {
    void bashRequest();
    const prompt = mountedPrompt();
    const before = text(prompt);

    prompt.handleKey(key("e", { ctrl: true }));
    expect(text(prompt)).toBe(before);
    prompt.unmount();
  });
});

describe("confirmation amend", () => {
  it("puts the caret on the placeholder's first character and dims the rest", () => {
    void bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab"));
    const row = rowContaining(prompt, "1. Yes, ");
    expect(stripAnsi(row).trimEnd()).toBe(
      ` ${Glyph.chevron}1. Yes, and tell Otherside what to do next`,
    );
    expect(row).toContain(renderTextWithStyles("a", { inverse: true }));
    expect(row).toContain(
      renderTextWithStyles("nd tell Otherside what to do next", { color: Color.muted }),
    );
    prompt.unmount();
  });

  it("replaces the placeholder with the note and keeps the caret after it", () => {
    void bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab"));
    prompt.handleKey(key(undefined, { sequence: "go" }));
    const row = rowContaining(prompt, "1. Yes, ");
    expect(stripAnsi(row).trimEnd()).toBe(` ${Glyph.chevron}1. Yes, go`);
    expect(row).toContain(renderTextWithStyles(" ", { inverse: true }));
    prompt.unmount();
  });

  it("refuses the call on Esc while a note is being written", async () => {
    const result = bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab"));
    prompt.handleKey(key(undefined, { sequence: "go" }));
    prompt.handleKey(key("escape"));
    expect(await result).toEqual({ decision: "deny", updates: [] });
    prompt.unmount();
  });
});

describe("confirmation permission mode cycle", () => {
  it("cycles the session mode on shift+tab without advertising it", () => {
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: { ...readStringViewBrokerState(), permissionMode: "accept-edits" },
    });
    bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab", { shift: true }));

    expect(readStringViewBrokerState().permissionMode).toBe("yolo");
    expect(text(prompt)).not.toContain("Shift+Tab");
    prompt.unmount();
  });

  it("keeps shift+tab off the amend toggle that plain tab owns", () => {
    bashRequest();
    const prompt = mountedPrompt();

    prompt.handleKey(key("tab", { shift: true }));
    expect(text(prompt)).not.toContain("what to do next");

    prompt.handleKey(key("tab"));
    expect(text(prompt)).toContain("what to do next");
    prompt.unmount();
  });
});
