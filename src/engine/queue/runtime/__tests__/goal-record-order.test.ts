import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { _resetGoalInterruptionsForTesting } from "@/engine/queue/runtime/goal-after-turn.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { _resetGoalsForTesting, setActiveGoal } from "@/engine/queue/state.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { runSessionTurn } from "@/engine/queue/turn/run-session.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { Session, type SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { scriptedProvider, turnHost } from "./turn-fixture.ts";

const SESSION_ID = "goal-record-order";
const UNMET = '{"ok":false,"reason":"work remains"}';
const MET = '{"ok":true,"reason":"done"}';

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "goal-record-order-"));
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

/** Runs one turn the way the terminal does: every event through its observer, in order. */
async function runObservedTurn(script: readonly string[]): Promise<Session> {
  providers.register(scriptedProvider(script).provider);
  const session = new Session(SESSION_ID, root);
  const host: TurnLoopHost = turnHost(SESSION_ID, { cwd: root });
  host.deps.session = session;
  const turnState = host.deps.broker.read();
  const { observer, flushAssistant } = makeTuiTurnObserver(
    makeTuiObserverDeps({ session, broker: host.deps.broker, turnState }),
  );
  await runSessionTurn(runTurn(host, "continue"), observer);
  await flushAssistant();
  return session;
}

type RecordStep = "reply" | "feedback" | "verdict";

function recordSteps(records: readonly SessionRecord[]): { step: RecordStep; text: string }[] {
  return records.flatMap((record): { step: RecordStep; text: string }[] => {
    if (record.type === "assistant_message") return [{ step: "reply", text: record.content }];
    if (record.type === "user_message" && record.isMeta === true && record.modelOnly === true)
      return [{ step: "feedback", text: record.content }];
    if (record.type === "attachment" && record.attachment.type === "goal_status")
      return [{ step: "verdict", text: String(record.attachment.met) }];
    return [];
  });
}

function textsOf(messages: readonly Message[]): string[] {
  return messages.flatMap((message) =>
    message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  );
}

describe("an unmet goal check's records", () => {
  test("land as the reply it judged, then its feedback, then the verdict", async () => {
    setActiveGoal(SESSION_ID, "all tests pass");
    const session = await runObservedTurn(["First pass.", UNMET, "Second pass.", MET]);

    expect(recordSteps(session.records)).toEqual([
      { step: "reply", text: "First pass." },
      { step: "feedback", text: "Stop hook feedback:\n[all tests pass]: work remains" },
      { step: "verdict", text: "false" },
      { step: "reply", text: "Second pass." },
      { step: "verdict", text: "true" },
    ]);
  });

  test("give a resumed conversation the feedback between the two replies", async () => {
    setActiveGoal(SESSION_ID, "all tests pass");
    const session = await runObservedTurn(["First pass.", UNMET, "Second pass.", MET]);

    const texts = textsOf(sessionRecordsToMessages([...session.records]));
    const first = texts.indexOf("First pass.");
    const feedback = texts.indexOf("Stop hook feedback:\n[all tests pass]: work remains");
    const second = texts.indexOf("Second pass.");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(feedback).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(feedback);
  });

  test("keep a long condition clipped in feedback written after a resume", async () => {
    const condition = `${"x".repeat(600)} done`;
    setActiveGoal(SESSION_ID, condition);
    const first = await runObservedTurn(["First pass.", UNMET, "Second pass.", MET]);
    const restored = sessionRecordsToMessages([...first.records]);

    setActiveGoal(SESSION_ID, condition);
    providers.register(scriptedProvider(["Third pass.", UNMET, "Fourth pass.", MET]).provider);
    const session = new Session(SESSION_ID, root);
    session.messages.push(...restored);
    const host: TurnLoopHost = turnHost(SESSION_ID, { cwd: root });
    host.deps.session = session;
    for await (const _event of runTurn(host, "continue")) {
      // The turn's messages are what is checked.
    }

    const feedback = textsOf(session.messages).filter((text) =>
      text.startsWith("Stop hook feedback"),
    );
    expect(feedback).toEqual([
      `Stop hook feedback:\n[${condition}]: work remains`,
      `Stop hook feedback:\n[${"x".repeat(500)}… [+105 chars]]: work remains`,
    ]);
  });
});
