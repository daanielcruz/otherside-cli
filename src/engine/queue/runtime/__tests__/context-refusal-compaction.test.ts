import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { _resetGoalInterruptionsForTesting } from "@/engine/queue/runtime/goal-after-turn.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { _resetGoalsForTesting, getActiveGoal, setActiveGoal } from "@/engine/queue/state.ts";
import { Session } from "@/engine/session/record/index.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

const SESSION_ID = "context-refusal";
const SUMMARY =
  "Summary: the session read several large files and is about to continue the same task.";

const contextRefusal = (): ProviderHttpError =>
  new ProviderHttpError({
    provider: "xai",
    status: 400,
    body: '{"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length was exceeded"}}',
  });

const savedDisableAutoCompact = process.env.OTHERSIDE_DISABLE_AUTO_COMPACT;
const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
let base: string;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** A host whose session, and so its compaction boundary, lives in this test's own directory. */
function host(): TurnLoopHost {
  const turn = turnHost(SESSION_ID);
  turn.deps.session = new Session(SESSION_ID, join(base, "workspace"));
  turn.deps.session.messages.push(
    { role: "user", content: [{ type: "text", text: "Read the initial files." }] },
    { role: "assistant", content: [{ type: "text", text: "The initial files are read." }] },
  );
  return turn;
}

function kinds(events: readonly AgentEvent[]): string[] {
  return events.map((event) => event.kind);
}

function compactModes(events: readonly AgentEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "compact_done" ? [event.mode] : []));
}

beforeEach(() => {
  registerAllProviders();
  setRuntimeKind("interactive");
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
  delete process.env.OTHERSIDE_DISABLE_AUTO_COMPACT;
  base = mkdtempSync(join(tmpdir(), "otherside-context-refusal-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  setRuntimeKind(null);
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
  registerAllProviders();
  restoreEnv("OTHERSIDE_DISABLE_AUTO_COMPACT", savedDisableAutoCompact);
  restoreEnv("OTHERSIDE_CONFIG_DIR", savedConfigDir);
  removeScratch(base);
});

describe("a request the server refuses for a full context", () => {
  test("compacts and sends again without showing the refusal", async () => {
    const fake = scriptedProvider([contextRefusal(), SUMMARY, "Continuing the task."]);
    providers.register(fake.provider);

    const events = await turnEvents(host());

    expect(fake.calls()).toBe(3);
    expect(compactModes(events)).toEqual(["summary"]);
    expect(kinds(events)).not.toContain("error");
    expect(events.at(-1)?.kind).not.toBe("error");
  });

  test("keeps the goal when the request goes through after compacting", async () => {
    setActiveGoal(SESSION_ID, "all tests pass");
    const fake = scriptedProvider([
      contextRefusal(),
      SUMMARY,
      "Continuing the task.",
      "this is not a verdict",
    ]);
    providers.register(fake.provider);

    await turnEvents(host());

    expect(getActiveGoal(SESSION_ID)?.condition).toBe("all tests pass");
  });

  test("shows the refusal when the request is refused again after compacting", async () => {
    const fake = scriptedProvider([contextRefusal(), SUMMARY, contextRefusal()]);
    providers.register(fake.provider);

    const events = await turnEvents(host());

    expect(fake.calls()).toBe(3);
    expect(compactModes(events)).toEqual(["summary"]);
    expect(kinds(events).filter((kind) => kind === "error")).toHaveLength(1);
  });

  test("shows the refusal at once when automatic compaction is off", async () => {
    process.env.OTHERSIDE_DISABLE_AUTO_COMPACT = "1";
    const fake = scriptedProvider([contextRefusal()]);
    providers.register(fake.provider);

    const events = await turnEvents(host());

    expect(fake.calls()).toBe(1);
    expect(kinds(events)).not.toContain("compact_start");
    expect(kinds(events)).toContain("error");
  });
});
