import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  register as registerAgent,
  replaceSnapshot as restoreAgentSnapshot,
  type SubagentDef,
  snapshot as snapshotAgents,
} from "@/engine/agents/registry.ts";
import type { BackgroundTask } from "@/engine/background/tasks/background.ts";
import type { HeldItem } from "@/engine/folder-trust/held-content.ts";
import { askGroup, clear as clearAsk } from "@/kernel/channels/ask.ts";
import { ask as askPermission, clear as clearPermissions } from "@/kernel/channels/permission.ts";
import { addSessionHook, clearSessionHooks } from "@/kernel/hooks/session-registry.ts";
import type { McpServerInspection, McpToolInfo } from "@/kernel/mcp/index.ts";
import { saveRules } from "@/kernel/permissions/persist.ts";
import type { PermissionRule } from "@/kernel/permissions/types.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  createMemoryFixture,
  type MemoryFixture,
} from "@/kernel/storage/memory/__tests__/fixture.ts";
import type { OverlayName } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewAskPrompt } from "@/ui/ask/string-view.ts";
import { createAgentsPanel } from "@/ui/panels/agents/string-view.ts";
import { createBackgroundTasksPanel } from "@/ui/panels/background-tasks/string-view.ts";
import { createErrorPanel } from "@/ui/panels/error/string-view.ts";
import { createFolderTrustPanel } from "@/ui/panels/folder-trust/string-view.ts";
import { createHelpPanel } from "@/ui/panels/help/string-view.ts";
import { createHooksPanel } from "@/ui/panels/hooks/string-view.ts";
import { renderMcpAuth } from "@/ui/panels/mcp/auth-view.ts";
import { initialMcpAuthState } from "@/ui/panels/mcp/authentication.ts";
import type { McpServerRow } from "@/ui/panels/mcp/data.ts";
import { renderMcpServerDetail } from "@/ui/panels/mcp/server-detail.ts";
import { renderMcpToolDetail, renderMcpToolsList } from "@/ui/panels/mcp/tools.ts";
import { createMcpApprovalPanel } from "@/ui/panels/mcp-approval/string-view.ts";
import { createMemoryPanel } from "@/ui/panels/memory/string-view.ts";
import { StringViewPermissionPrompt } from "@/ui/panels/permission/string-view.ts";
import { createPermissionsPanel } from "@/ui/panels/permissions/string-view.ts";
import { createStringViewPanel, portedOverlayNames } from "@/ui/panels/string-view-registry.ts";
import { Glyph } from "@/ui/theme/theme.ts";

const WIDTH = 80;
const SHORT_ROWS = 18;

function makeCtx(rows = SHORT_ROWS): StringViewContext {
  return {
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => rows,
  };
}

function key(name: string, sequence = ""): KeyEventData {
  return {
    kind: "key",
    name,
    sequence,
    raw: sequence,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  clearAsk();
  clearPermissions();
});

describe("panel height invariants on short terminals (80x18)", () => {
  it("/permissions windows 40 rules inside 18 rows with header and cursor visible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perm-height-"));
    const prevConfig = process.env.OTHERSIDE_CONFIG_DIR;
    const prevCwd = process.cwd();
    process.env.OTHERSIDE_CONFIG_DIR = dir;
    process.chdir(dir);
    writeFileSync(join(dir, "settings.json"), "{}", "utf8");
    const rules: PermissionRule[] = Array.from({ length: 40 }, (_, i) => ({
      source: "userSettings",
      ruleBehavior: "allow",
      ruleValue: { toolName: "Bash", ruleContent: `echo rule-${String(i + 1).padStart(2, "0")}` },
    }));
    await saveRules(rules, dir);
    cleanups.push(() => {
      if (prevConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = prevConfig;
      process.chdir(prevCwd);
      removeScratch(dir);
    });

    const panel = createPermissionsPanel(() => {});
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());
    await flushMicrotasks();

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Permissions");
    expect(top.some((l) => l.includes(Glyph.chevron) && l.includes("rule-01"))).toBe(true);

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("Permissions");
    expect(bottom.some((l) => l.includes(Glyph.chevron) && l.includes("rule-40"))).toBe(true);
  });

  it("/hooks windows many session hooks inside 18 rows and follows cursor to end", () => {
    const sessionId = "height-test-hooks-session";
    for (let i = 1; i <= 25; i++) {
      addSessionHook(sessionId, "preToolUse", {
        entry: {
          type: "command",
          matcher: `Tool${String(i).padStart(2, "0")}`,
          command: `echo hook-${String(i).padStart(2, "0")}`,
        },
        via: "fixture",
      });
    }
    cleanups.push(() => clearSessionHooks(sessionId));

    const panel = createHooksPanel(() => {}, { sessionId });
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Hooks");
    expect(top.some((l) => l.includes(Glyph.chevron) && l.includes("Tool01"))).toBe(true);

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("Hooks");
    expect(bottom.some((l) => l.includes(Glyph.chevron))).toBe(true);
  });

  it("/memory windows many instruction files inside 18 rows with cursor visible", () => {
    const fixture: MemoryFixture = createMemoryFixture();
    const prevCwd = getTrackedCwd();
    for (let i = 1; i <= 20; i++) {
      fixture.write(`workspace/sub-${String(i).padStart(2, "0")}/OTHERSIDE.md`, `note ${i}`);
    }
    setTrackedCwd(fixture.project);
    cleanups.push(() => {
      setTrackedCwd(prevCwd);
      fixture.cleanup();
    });

    const panel = createMemoryPanel(() => {});
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Memory");
    expect(top.some((l) => l.includes(Glyph.chevron))).toBe(true);

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("Memory");
    expect(bottom.some((l) => l.includes(Glyph.chevron))).toBe(true);
  });

  it("/mcp-approval windows 30 servers inside 18 rows and keeps cursor visible", () => {
    const servers = Array.from({ length: 30 }, (_, i) => `srv-${String(i + 1).padStart(2, "0")}`);
    const panel = createMcpApprovalPanel(() => {}, { servers, onDone: () => {} });
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("30 new MCP servers");
    expect(top.some((l) => l.includes(Glyph.chevron) && l.includes("srv-01"))).toBe(true);

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.some((l) => l.includes(Glyph.chevron) && l.includes("Enable selected"))).toBe(
      true,
    );
  });

  it("/help fits 18 rows and scrolls cleanly to the bottom", () => {
    const panel = createHelpPanel(() => {});
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Slash commands");
    expect(top.some((l) => l.includes("↓") && l.includes("more below"))).toBe(true);

    panel.handleKey(key("pagedown"));
    const mid = panel.render(WIDTH).map(stripAnsi);
    expect(mid.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(mid.some((l) => l.includes("↑") && l.includes("more above"))).toBe(true);

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("Type `/` to filter");
  });

  it("/error keeps expanded rawDetail inside 18 rows and scrolls with PgDn/End", () => {
    const rawDetail = Array.from({ length: 60 }, (_, i) => `trace-line-${i + 1}`).join("\n");
    const panel = createErrorPanel(() => {}, {
      meta: {
        source: "transport",
        errorClass: "other",
        modal: true,
        retryable: false,
        title: "Transport Error",
        summary: "Request failed.",
        rawDetail,
        actions: [
          { id: "retry", label: "Retry" },
          { id: "cancel", label: "Dismiss" },
        ],
      },
      onAction: () => {},
    });
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    panel.handleKey(key("d", "d"));
    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Transport Error");
    expect(top.join("\n")).toContain("trace-line-1");

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("trace-line-60");
  });

  it("/agents detail stays inside 18 rows and scrolls long system prompts", () => {
    const saved = snapshotAgents();
    const agent: SubagentDef = {
      id: "height-test-agent",
      name: "height-test-agent",
      description: "Agent used to verify detail height budgeting.",
      body: Array.from({ length: 25 }, (_, i) => `Instruction paragraph ${i + 1}.`).join("\n"),
      tools: null,
      disallowedTools: null,
      model: {},
      background: false,
      scope: "user",
    };
    registerAgent(agent);
    cleanups.push(() => restoreAgentSnapshot(saved));

    const panel = createAgentsPanel(() => {});
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    // Open the first agent's detail (our user-scoped agent sits at cursor 0).
    panel.handleKey(key("return"));
    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Agent");
    expect(top.join("\n")).toContain("height-test-agent");

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.some((l) => l.includes("↑") && l.includes("more above"))).toBe(true);
  });

  it("/tasks detail stays inside 18 rows and scrolls long shell output", () => {
    const shellOutput = Array.from({ length: 50 }, (_, i) => `output-row-${i + 1}`).join("\n");
    const task: BackgroundTask = {
      id: "shell_height_test",
      kind: "shell",
      parentToolCallId: "call_height_test",
      agentName: "shell",
      command: "echo hello",
      startedAt: Date.now() - 10_000,
      status: "running",
      isBackgrounded: true,
      runGeneration: 0,
      runToken: "token",
      lifecycleMode: "linked",
      terminalNotification: "main",
      actions: [],
      assistantText: "",
      shellOutput,
      inputTokens: 0,
      outputTokens: 0,
      notified: false,
    };

    const panel = createBackgroundTasksPanel(() => {}, { tasks: [task] });
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const top = panel.render(WIDTH).map(stripAnsi);
    expect(top.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(top.join("\n")).toContain("Shell details");

    panel.handleKey(key("end"));
    const bottom = panel.render(WIDTH).map(stripAnsi);
    expect(bottom.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(bottom.join("\n")).toContain("output-row-50");
  });

  it("/mcp tools, server detail, tool detail, and auth stay inside 18 rows", () => {
    const tools: McpToolInfo[] = Array.from({ length: 40 }, (_, i) => ({
      name: `tool-${String(i + 1).padStart(2, "0")}`,
      description: Array.from({ length: 20 }, (_, j) => `Detail sentence ${j + 1}.`).join(" "),
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 12 }, (_, k) => [
            `param_${k + 1}`,
            { type: "string", description: `Parameter ${k + 1} explanation` },
          ]),
        ),
      },
    }));
    const inspection: McpServerInspection = {
      status: "connected",
      statusText: "connected",
      tools,
      error: null,
    };
    const server: McpServerRow = {
      name: "fixture-server",
      config: { type: "stdio", command: "node", args: ["server.js"] },
      enabled: true,
      inspection,
    };

    for (const [toolIndex, expected] of [
      [0, "tool-01"],
      [20, "tool-21"],
      [39, "tool-40"],
    ] as const) {
      const list = renderMcpToolsList({
        server,
        toolIndex,
        terminalRows: SHORT_ROWS,
        width: WIDTH,
      }).map(stripAnsi);
      expect(list.length).toBeLessThanOrEqual(SHORT_ROWS);
      expect(list.some((l) => l.includes(Glyph.chevron) && l.includes(expected))).toBe(true);
    }

    const detail = renderMcpServerDetail({
      server,
      width: WIDTH,
      terminalRows: SHORT_ROWS,
      busy: null,
      error: "Detailed failure message ".repeat(20),
      menuIndex: 1,
    }).map(stripAnsi);
    expect(detail.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(detail.join("\n")).toContain("Fixture-server MCP Server");
    expect(detail.some((l) => l.includes(Glyph.chevron))).toBe(true);

    const toolDetail = renderMcpToolDetail({
      server,
      tool: tools[0]!,
      terminalRows: SHORT_ROWS,
      width: WIDTH,
      scrollOffset: 4,
    }).map(stripAnsi);
    expect(toolDetail.length).toBeLessThanOrEqual(SHORT_ROWS);

    const auth = renderMcpAuth(
      {
        ...initialMcpAuthState("fixture-server"),
        url: `https://auth.example.com/authorize?${"param=value&".repeat(30)}`,
      },
      WIDTH,
      0,
      { terminalRows: SHORT_ROWS },
    ).map(stripAnsi);
    expect(auth.length).toBeLessThanOrEqual(SHORT_ROWS);
  });

  it("StringViewAskPrompt fits tall option lists and review tabs inside 18 rows", () => {
    const prompt = new StringViewAskPrompt();
    prompt.mount(makeCtx(SHORT_ROWS));
    cleanups.push(() => prompt.unmount());

    const options = Array.from({ length: 20 }, (_, i) => ({
      label: `Choice ${String(i + 1).padStart(2, "0")}`,
      description: `Description for choice ${i + 1}`,
      preview: `Preview line 1\nPreview line 2\nPreview line 3\nPreview line 4\nPreview line 5`,
    }));
    void askGroup([
      { header: "Pick", question: "Select one of many options?", options, multiSelect: false },
      {
        header: "Second",
        question: "Second question?",
        options: [{ label: "Alpha", description: "" }],
        multiSelect: false,
      },
    ]);

    const initial = prompt.render(WIDTH).map(stripAnsi);
    expect(initial.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(initial.join("\n")).toContain("Select one of many options?");
    expect(initial.some((l) => l.includes(Glyph.chevron) && l.includes("Choice 01"))).toBe(true);

    for (let i = 0; i < 15; i++) prompt.handleKey(key("down"));
    const scrolled = prompt.render(WIDTH).map(stripAnsi);
    expect(scrolled.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(scrolled.some((l) => l.includes(Glyph.chevron) && l.includes("Choice 16"))).toBe(true);

    // Jump to Review tab and verify Submit/Cancel remain visible.
    prompt.handleKey(key("right"));
    prompt.handleKey(key("right"));
    const review = prompt.render(WIDTH).map(stripAnsi);
    expect(review.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(review.join("\n")).toContain("Submit answers");
  });

  it("FolderTrustPanel fits 18 rows with many held items and keeps options visible", () => {
    const held: HeldItem[] = Array.from({ length: 12 }, (_, i) => ({
      kind: "allow_rule",
      path: "/workspace/sample/.otherside/settings.json",
      rule: `Bash(cmd-${i + 1}:*)`,
    }));
    const panel = createFolderTrustPanel(() => {}, {
      folder: "/workspace/sample",
      situation: "start",
      items: held,
      onDone: () => {},
    });
    panel.mount?.(makeCtx(SHORT_ROWS));
    cleanups.push(() => panel.unmount?.());

    const lines = panel.render(WIDTH).map(stripAnsi);
    expect(lines.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(lines.join("\n")).toContain("Accessing workspace:");
    expect(lines.join("\n")).toContain("No, exit");
    expect(lines.join("\n")).toContain("Yes, I trust this folder");
  });

  it("StringViewPermissionPrompt trims tall previews on 18-row terminals while keeping choices visible", () => {
    const prompt = new StringViewPermissionPrompt();
    prompt.mount(makeCtx(SHORT_ROWS));
    cleanups.push(() => prompt.unmount());

    const longCommand = Array.from({ length: 25 }, (_, i) => `echo line-${i + 1}`).join("\n");
    void askPermission({
      toolName: "Bash",
      argsPreview: longCommand,
      rule: "Bash(echo:*)",
      input: { command: longCommand, description: "Run a multi-line script" },
    });

    const lines = prompt.render(WIDTH).map(stripAnsi);
    expect(lines.length).toBeLessThanOrEqual(SHORT_ROWS);
    expect(lines.join("\n")).toContain("Bash command");
    expect(lines.join("\n")).toContain("Do you want to proceed?");
    expect(lines.some((l) => l.includes(Glyph.chevron) && l.includes("Yes"))).toBe(true);
  });
});

describe("REGISTRY short-terminal height contract (80x18)", () => {
  const PROPS_FOR: Partial<Record<OverlayName, unknown>> = {
    error: {
      meta: {
        source: "transport",
        errorClass: "other",
        modal: true,
        retryable: false,
        title: "Error",
        summary: "Fixture error",
        rawDetail: "",
        actions: [{ id: "cancel", label: "Dismiss" }],
      },
      onAction: () => {},
    },
    folderTrust: {
      folder: "/workspace/sample",
      situation: "start",
      items: [],
      onDone: () => {},
    },
    mcpApproval: {
      servers: ["alpha", "beta", "gamma"],
      onDone: () => {},
    },
    conversationFallback: {
      sessionProvider: "anthropic",
      candidates: ["openai"],
      onDone: () => {},
    },
    exit: {
      items: [{ kind: "shell", label: "sleep 60" }],
      onDone: () => {},
    },
  };

  for (const name of portedOverlayNames()) {
    // `/logout` mutates stored credentials on mount; test it with a disposable config dir.
    it(`keeps overlay "${name}" within ${SHORT_ROWS} rows on an 80x${SHORT_ROWS} terminal`, () => {
      const dir = mkdtempSync(join(tmpdir(), `panel-contract-${name}-`));
      const prevConfig = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = dir;
      cleanups.push(() => {
        if (prevConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = prevConfig;
        removeScratch(dir);
      });

      const panel = createStringViewPanel(name, () => {}, PROPS_FOR[name] as never);
      panel.mount?.(makeCtx(SHORT_ROWS));
      try {
        const lines = panel.render(WIDTH);
        expect(lines.length).toBeLessThanOrEqual(SHORT_ROWS);
      } finally {
        panel.unmount?.();
      }
    });
  }
});
