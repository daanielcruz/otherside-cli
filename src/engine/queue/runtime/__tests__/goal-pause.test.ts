import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  _resetGoalInterruptionsForTesting,
  goalHeardFromUser,
} from "@/engine/queue/runtime/goal-after-turn.ts";
import { _resetGoalsForTesting, getActiveGoal, setActiveGoal } from "@/engine/queue/state.ts";
import { GetGoal, PauseGoal } from "@/engine/tools/builtins/goal-tools.ts";
import { deferredToolNames } from "@/engine/tools/index.ts";
import * as toolRegistry from "@/engine/tools/registry.ts";
import { goalToolsEnabled } from "@/kernel/config/goal-tools.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

const SESSION_ID = "goal-pause";
const CONDITION = "the release is published";
const UNMET = '{"ok":false,"reason":"not published yet"}';
const MET = '{"ok":true,"reason":"published"}';

let root = "";
let savedConfigDir: string | undefined;

function writeSettings(settings: Record<string, unknown>): void {
  const dir = join(root, "config");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
}

function ctx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "xai",
    model: "grok-4.6",
    sessionId: SESSION_ID,
    cwd: root,
    agentic: true,
    effort: null,
    permissionMode: "default",
    ...overrides,
  };
}

function pauseRound(reason: string): ProviderEvent[] {
  return [
    { kind: "tool_call_complete", id: "pause-1", name: "PauseGoal", input: { reason } },
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];
}

function noticeTexts(events: readonly AgentEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "turn_notice" ? [event.text] : []));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "goal-pause-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  registerAllProviders();
  setRuntimeKind("interactive");
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
});

afterEach(() => {
  setRuntimeKind(null);
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
  registerAllProviders();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

describe("the goal tools' gate", () => {
  test("is off by default, so neither tool is offered", () => {
    expect(goalToolsEnabled()).toBe(false);
    expect(deferredToolNames()).not.toContain("PauseGoal");
    expect(deferredToolNames()).not.toContain("GetGoal");
  });

  test("opens in an interactive session whose settings turn goal tools on", () => {
    writeSettings({ goalTools: true });
    expect(goalToolsEnabled()).toBe(true);
    expect(deferredToolNames()).toEqual(expect.arrayContaining(["PauseGoal", "GetGoal"]));
  });

  test("stays shut outside an interactive session", () => {
    writeSettings({ goalTools: true });
    setRuntimeKind("print");
    expect(goalToolsEnabled()).toBe(false);
  });

  test("refuses a pause while the tools are off", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const result = await PauseGoal.run(
      { id: "c1", name: "PauseGoal", input: { reason: "need a token" } },
      ctx(),
    );
    expect(result.is_error).toBe(true);
    expect(getActiveGoal(SESSION_ID)?.paused).toBeUndefined();
  });
});

describe("PauseGoal", () => {
  beforeEach(() => {
    writeSettings({ goalTools: true });
    toolRegistry.register(PauseGoal);
  });

  test("ends the turn on an unmet check without sending the model back", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const fake = scriptedProvider([
      pauseRound("I need the publish token from you."),
      "Paused: I need the publish token.",
      UNMET,
    ]);
    providers.register(fake.provider);
    const host = turnHost(SESSION_ID, { cwd: root });

    const events = await turnEvents(host);

    expect(fake.calls()).toBe(3);
    expect(events.some((event) => event.kind === "goal_continue")).toBe(false);
    expect(JSON.stringify(host.deps.session.messages)).not.toContain("Stop hook feedback");
    expect(noticeTexts(events)[0]).toBe(
      "Goal paused · send a message to continue, or run /goal clear\nThe model's reason: I need the publish token from you.",
    );
    expect(getActiveGoal(SESSION_ID)).toMatchObject({
      iterations: 1,
      lastReason: "not published yet",
      paused: { reason: "I need the publish token from you." },
    });
  });

  test("still ends a goal the check finds met", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const fake = scriptedProvider([pauseRound("Need approval."), "Done after all.", MET]);
    providers.register(fake.provider);

    const events = await turnEvents(turnHost(SESSION_ID, { cwd: root }));

    expect(events.some((event) => event.kind === "goal_verdict" && event.outcome === "met")).toBe(
      true,
    );
    expect(getActiveGoal(SESSION_ID)).toBeUndefined();
  });

  test("lasts until the user's next message", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const fake = scriptedProvider([pauseRound("Need approval."), "Waiting.", UNMET]);
    providers.register(fake.provider);
    await turnEvents(turnHost(SESSION_ID, { cwd: root }));
    expect(getActiveGoal(SESSION_ID)?.paused).toBeDefined();

    goalHeardFromUser(SESSION_ID);

    expect(getActiveGoal(SESSION_ID)?.paused).toBeUndefined();
  });

  test("refuses a reason with nothing visible in it", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const result = await PauseGoal.run(
      { id: "c1", name: "PauseGoal", input: { reason: " \u200b\u2060 " } },
      ctx(),
    );
    expect(result.is_error).toBe(true);
    expect(getActiveGoal(SESSION_ID)?.paused).toBeUndefined();
  });

  test("is refused in an agent", async () => {
    setActiveGoal(SESSION_ID, CONDITION);
    const result = await PauseGoal.run(
      { id: "c1", name: "PauseGoal", input: { reason: "blocked" } },
      ctx({ agentId: "agent-1" }),
    );
    expect(result.is_error).toBe(true);
  });
});

describe("GetGoal", () => {
  beforeEach(() => {
    writeSettings({ goalTools: true });
  });

  test("says when no goal is active", async () => {
    const result = await GetGoal.run({ id: "g1", name: "GetGoal", input: {} }, ctx());
    expect(result.content).toBe("No goal set with /goal is active.");
  });

  test("reads the goal, its pause and the evaluator's last reason", async () => {
    const goal = setActiveGoal(SESSION_ID, CONDITION);
    goal.lastReason = "not published yet";
    goal.paused = { reason: "Need approval.", shown: true };
    const result = await GetGoal.run({ id: "g1", name: "GetGoal", input: {} }, ctx());
    expect(result.content).toBe(
      `Session goal: ${CONDITION}\nIt is paused until the user's next message.\nThe evaluator's last reason it isn't met: not published yet`,
    );
  });
});
