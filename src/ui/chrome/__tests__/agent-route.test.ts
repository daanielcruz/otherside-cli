import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { addUsage, clear, setRoute, startTask } from "@/engine/background/tasks/background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { addExtraSignIn, removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { agentSignInDetail } from "@/ui/chrome/agent-route.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { buildStatuslineInput, renderNativeStatusline } from "@/ui/chrome/status/line-input.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { StringViewStatusLine } from "@/ui/chrome/status/string-view-status-line.ts";
import { StringViewRunningAgents } from "@/ui/chrome/string-view-running-agents.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { createBackgroundTasksPanel } from "@/ui/panels/background-tasks/string-view.ts";
import { agentPaneRows } from "@/ui/panels/workflows/detail-panes.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";

const route = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const ts = "2026-01-01T00:00:00.000Z";
const context = { requestRender() {}, pushFocus() {}, popFocus() {} };
let root: string;
let previousConfig: string | undefined;

beforeAll(registerAllProviders);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-route-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  clear();
});
afterEach(() => {
  dispatch({ type: "view/setViewingAgent", id: null });
  clear();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function addAccount(): Promise<string> {
  return addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    label: "private label",
    addedAt: ts,
    install: { deviceId: "a".repeat(64) },
    credential: { apiKey: "fixture-only-key" },
  }));
}

function badge(number: number): string {
  return `[${providerSignInName(route.provider, number)}]`;
}

describe("the agent run owns the route", () => {
  it("looks up a durable id after renumbering and never reuses a removed position", async () => {
    const removed = await addAccount();
    const survivor = await addAccount();
    const task = startTask({
      parentToolCallId: "renumber",
      agentName: "review",
      route,
      signInId: survivor,
    });
    dispatch({ type: "view/setViewingAgent", id: task.id });
    const status = new StringViewStatusLine();
    const line = () => stripAnsi(status.render(100)[0]!).trimStart();
    expect(line()).toStartWith(`${badge(3)} Opus 5.5`);
    await removeExtraSignIn(route.provider, removed);
    expect(line()).toStartWith(`${badge(2)} Opus 5.5`);
    setRoute(task.id, { ...route, signInId: removed });
    expect(line()).toStartWith("[Anthropic · Removed sign-in] Opus 5.5");
    setRoute(task.id, { ...route, signInId: null });
    expect(line()).toStartWith("[Anthropic] Opus 5.5");
  });

  it("keeps task names and token counts on narrow rows without route labels", async () => {
    const first = startTask({
      parentToolCallId: "first",
      agentName: "a very long agent name that should yield",
      isBackgrounded: true,
      route,
      signInId: await addAccount(),
    });
    const second = startTask({
      parentToolCallId: "second",
      agentName: "second",
      isBackgrounded: true,
      route: { provider: "codex", model: route.model },
      signInId: null,
    });
    const panel = createBackgroundTasksPanel(() => {}, { tasks: [first, second] });
    const strip = new StringViewRunningAgents();
    addUsage(first.id, { inputTokens: 1000, outputTokens: 200 });
    for (const width of [36, 48, 80]) {
      const footer = strip.render(width).map(stripAnsi);
      for (const rows of [footer, panel.render(width).map(stripAnsi)]) {
        const text = rows.join("\n");
        expect(text).toContain("a very");
        expect(text).toContain("second");
        expect(text).not.toMatch(/Anthropic|Codex|Opus|private label/);
        for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      }
      expect(footer.join("\n")).toContain("1.2k tokens");
    }
    const status = new StringViewStatusLine();
    dispatch({ type: "view/setViewingAgent", id: first.id });
    expect(stripAnsi(status.render(36)[0]!).trimStart()).toStartWith(`${badge(2)} Opus 5.5`);
    dispatch({ type: "view/setViewingAgent", id: second.id });
    expect(stripAnsi(status.render(36)[0]!).trimStart()).toStartWith("[Codex] ");
    const detail = createBackgroundTasksPanel(() => {}, { tasks: [first] });
    detail.mount?.(context);
    try {
      const rows = detail.render(60).map(stripAnsi);
      const title = rows.findIndex((row) => row.includes(first.agentName));
      expect(title).toBeGreaterThanOrEqual(0);
      expect(rows[title + 1]).toContain("1.2k tokens");
      expect(rows.join("\n")).not.toMatch(/Anthropic|Opus|private label/);
    } finally {
      detail.unmount?.();
    }
  });

  it("leaves a pending route blank and follows a fallback only in the existing fields", async () => {
    const task = startTask({
      parentToolCallId: "open",
      agentName: "inspect",
      isBackgrounded: true,
    });
    dispatch({ type: "view/setViewingAgent", id: task.id });
    const prompt = new StringViewPrompt();
    const status = new StringViewStatusLine();
    prompt.mount(context);
    try {
      expect(stripAnsi(status.render(100)[0]!)).not.toContain("[");
      expect(stripAnsi(prompt.render(60)[0]!)).toEndWith("─ inspect ─");
      setRoute(task.id, { ...route, signInId: await addAccount() }, "high");
      const line = stripAnsi(status.render(100)[0]!);
      expect(line.trimStart()).toStartWith(`${badge(2)} Opus 5.5 · `);
      expect(line.match(/\[/g)).toHaveLength(1);
      expect(stripAnsi(prompt.render(24)[0]!)).toBe("─".repeat(24));
      expect(stripAnsi(prompt.render(60)[0]!)).toEndWith("─ inspect - Opus 5.5 High ─");
      expect(stripAnsi(prompt.render(60)[1]!)).toContain("Message @inspect…");
      setRoute(task.id, { provider: "zai", model: "glm-5.3-flash", signInId: null }, "max");
      expect(stripAnsi(status.render(100)[0]!).trimStart()).toStartWith("[Z.AI] GLM-5.3-Flash");
      expect(stripAnsi(prompt.render(60)[0]!)).toEndWith("─ inspect - GLM-5.3-Flash Max ─");
    } finally {
      prompt.unmount();
    }
  });

  it("keeps the status command's session id while overriding the leader's account", async () => {
    const sessionId = "agent-route-fixture";
    const leader = await addAccount();
    const child = await addAccount();
    const input = {
      state: { ...readStringViewBrokerState(), ...route },
      sessionId,
      cwd: "/repo",
      version: "test",
    };
    openSessionSignIns(sessionId, { anthropic: leader });
    try {
      expect(buildStatuslineInput(input).sign_in?.number).toBe(2);
      const status = buildStatuslineInput({
        ...input,
        agentSignIn: agentSignInDetail({ ...route, signInId: child }),
      });
      expect(status.session_id).toBe(sessionId);
      expect(status.sign_in?.number).toBe(3);
      expect(renderNativeStatusline(status)).toStartWith(badge(3));
      expect(renderNativeStatusline(status)).not.toContain("private label");
      for (const signInId of [null, undefined]) {
        const agentSignIn = agentSignInDetail({ ...route, signInId });
        expect(buildStatuslineInput({ ...input, agentSignIn })).not.toHaveProperty("sign_in");
      }
    } finally {
      closeSessionSignIns(sessionId);
    }
  });

  it("replays the agent identity but shows only its model on the chip and tool heading", async () => {
    const id = await addAccount();
    const records = sessionRecordsToTranscript(
      [
        {
          type: "tool_call",
          call_id: "resume",
          ts,
          tool_name: "Agent",
          args: { description: "Check fixture" },
          provider: "codex",
          model: route.model,
        },
        {
          type: "tool_result",
          call_id: "resume",
          ts,
          result: JSON.stringify({ status: "completed" }),
          is_error: false,
          agentRoute: route,
          agentSignInId: id,
        },
      ],
      { includeProducerMetadata: true },
    );
    expect(records.find((row) => row.id === "r_resume")).toMatchObject({
      agentRoute: route,
      agentSignInId: id,
    });
    const entries = mapTranscriptEntries(records);
    for (const width of [42, 80]) {
      const compact = renderSettledEntries(width, entries, "compact")
        .map(stripAnsi)
        .filter(Boolean);
      const detailed = renderSettledEntries(width, entries, "detailed")
        .map(stripAnsi)
        .filter(Boolean);
      expect(compact).toHaveLength(1);
      expect(compact[0]).toEndWith('Agent "Check fixture" Opus 5.5 completed');
      expect(detailed[0]).toEndWith("Agent(Check fixture) Opus 5.5");
      expect([...compact, ...detailed].join("\n")).not.toMatch(
        /Anthropic|Codex|private label|fixture-only-key|x1/,
      );
    }
    const narrow = renderSettledEntries(30, entries, "detailed").map(stripAnsi).filter(Boolean);
    expect(narrow[0]?.trimEnd()).toEndWith("Agent(Check fixture) Opus");
    expect(narrow[1]?.trim()).toBe("5.5");
  });

  it("uses the chip's own model route unless the run supplies a newer one", () => {
    const tool = {
      name: "Agent",
      args: { description: "Review" },
      status: "ok",
      payload: null,
      completionChip: {
        kind: "completed",
        taskKind: "agent",
        id: "review",
        description: "Review",
        modelRoute: route,
        producedRoute: { provider: "codex", model: "leader" },
      },
    } as const;
    const fallback = { ...tool, agentRoute: { provider: "zai", model: "glm-5.3-flash" } } as const;
    for (const mode of ["compact", "detailed"] as const) {
      const initial = formatToolLines(tool, 80, mode).map(stripAnsi).join("\n");
      const resolved = formatToolLines(fallback, 80, mode).map(stripAnsi).join("\n");
      expect(initial).toContain("Opus 5.5");
      expect(resolved).toContain("GLM-5.3-Flash");
      expect(resolved).not.toContain("Opus 5.5");
      expect(initial + resolved).not.toMatch(/leader|Anthropic|Codex|Z\.AI/);
    }
  });

  it("does not infer a missing historical route from the issuing model", () => {
    const entries = mapTranscriptEntries([
      {
        kind: "tool",
        id: "r_missing",
        title: "Agent",
        text: JSON.stringify({ status: "completed" }),
        agentModel: route.model,
        producedRoute: route,
      },
      {
        kind: "tool",
        id: "r_unknown",
        title: "Agent",
        text: JSON.stringify({ status: "completed" }),
        producedRoute: route,
      },
    ]);
    for (const mode of ["compact", "detailed"] as const) {
      const text = renderSettledEntries(80, entries, mode).map(stripAnsi).join("\n");
      expect(text.split(route.model)).toHaveLength(2);
      expect(text).not.toMatch(/Anthropic|Opus 5.5/);
    }
  });

  it("keeps workflow names plain and shows the effective model only in metadata", () => {
    const agent = {
      type: "workflow_agent",
      label: "Review",
      index: 0,
      state: "start",
      startedAt: 1,
      lastProgressAt: Date.now(),
      model: "initial-model",
    } as const;
    const pane = {
      agents: [
        { ...agent, route, signInId: "x1" },
        { ...agent, index: 1, label: "Legacy" },
      ],
      cursor: 0,
      focused: true,
      workflowActive: true,
    };
    const compact = agentPaneRows({ ...pane, withMeta: false }).map(stripAnsi);
    expect(compact[0]).toEndWith(" Review");
    expect(compact.join("\n")).not.toMatch(/Anthropic|Opus|initial-model/);
    const full = agentPaneRows({ ...pane, withMeta: true }).map(stripAnsi);
    expect(full[0]).toEndWith("Opus 5.5");
    expect(full[0]).not.toMatch(/Anthropic|initial-model/);
    expect(full[1]).toEndWith("initial-model");
  });
});
