import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "@/commands/index.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { createApplySlashResult, createRecordPanelCommit } from "@/ui/app/dispatch/slash-result.ts";

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "panel-commit-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

describe("panel commit feedback", () => {
  it("routes a known panel command with feedback into the slash applier", () => {
    const applied: { kind: string; command: string; feedback: string; text: string }[] = [];
    const record = createRecordPanelCommit(async (result, text) => {
      applied.push({
        kind: result.kind,
        command: result.command?.name ?? "",
        feedback: result.feedback ?? "",
        text,
      });
    });

    record("model", "Set model to Opus 5");
    record("effort", "Set effort level to high");
    record("not-a-command", "ignored");
    record("model", "");

    expect(applied).toEqual([
      { kind: "toggle", command: "model", feedback: "Set model to Opus 5", text: "/model" },
      { kind: "toggle", command: "effort", feedback: "Set effort level to high", text: "/effort" },
    ]);
  });

  it("lands as the same muted line and persistence the slash path writes", async () => {
    const session = new Session("panel-commit-session", base);
    const panel = panelApplier(session, (work) => work());

    await panel.apply("model", "Set model to Opus 5");

    expect(panel.entries()).toHaveLength(1);
    expect(panel.entries()[0]).toMatchObject({
      kind: "compact_done",
      text: "Set model to Opus 5",
      muted: true,
    });
    // The local command persists to the session exactly like the slash path.
    expect(session.messages).toHaveLength(3);
    const joined = session.messages
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    expect(joined).toContain("<command-name>/model</command-name>");
    expect(joined).toContain("<local-command-stdout>Set model to Opus 5</local-command-stdout>");
  });

  it("draws a failed command's feedback as an error row", async () => {
    const session = new Session("panel-commit-failed", base);
    const panel = panelApplier(session, (work) => work());

    await panel.fail("voice", "Spoken conversation needs Anthropic signed in.");

    expect(panel.entries()).toEqual([
      {
        id: "slash_err_1",
        kind: "api_error",
        text: "Spoken conversation needs Anthropic signed in.",
      },
    ]);
  });

  it("joins the conversation after a running turn settles, never inside it", async () => {
    const session = new Session("panel-commit-held", base);
    const guard = new TurnGuard();
    const generation = guard.begin();
    if (generation === null) throw new Error("turn did not begin");
    const held: Promise<void>[] = [];
    const panel = panelApplier(session, (work) =>
      guard.afterTurn(() => {
        const run = work();
        held.push(run);
        return run;
      }),
    );
    session.messages.push({ role: "user", content: [{ type: "text", text: "delivered prompt" }] });

    await panel.apply("effort", "Set effort level to high");

    expect(panel.entries()).toHaveLength(1);
    expect(session.messages).toHaveLength(1);
    session.messages.push({ role: "assistant", content: [{ type: "text", text: "answer" }] });
    guard.settle(generation);
    await Promise.all(held);

    expect(session.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "user",
      "user",
    ]);
    expect(JSON.stringify(session.messages.at(-1)?.content)).toContain(
      "<local-command-stdout>Set effort level to high</local-command-stdout>",
    );
    expect(session.records.filter((r) => r.type === "user_message")).toHaveLength(3);
  });

  it("is dropped when the conversation is replaced before the turn settles", async () => {
    const session = new Session("panel-commit-replaced", base);
    const guard = new TurnGuard();
    const generation = guard.begin();
    if (generation === null) throw new Error("turn did not begin");
    const held: Promise<void>[] = [];
    const panel = panelApplier(session, (work) =>
      guard.afterTurn(() => {
        const run = work();
        held.push(run);
        return run;
      }),
    );

    await panel.apply("model", "Set model to Opus 5");
    guard.abort();
    session.id = "panel-commit-after-clear";
    guard.settle(generation);
    await Promise.all(held);

    expect(held).toHaveLength(1);
    expect(session.messages).toHaveLength(0);
    expect(session.records).toHaveLength(0);
  });
});

function panelApplier(
  session: Session,
  afterTurn: (work: () => Promise<void>) => Promise<void>,
): {
  apply: (name: string, feedback: string) => Promise<void>;
  fail: (name: string, feedback: string) => Promise<void>;
  entries: () => readonly TranscriptEntry[];
} {
  let entries: readonly TranscriptEntry[] = [];
  let ids = 0;
  const broker = {
    read: () => ({
      provider: "codex",
      model: "gpt-6.1-terra",
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    }),
  } as unknown as Broker;
  const applySlashResult = createApplySlashResult({
    runSkill: async () => {},
    runningRef: { current: false },
    applyPendingChange: () => {},
    nextTranscriptId: (prefix) => `${prefix}_${++ids}`,
    setTranscript: (value) => {
      entries = typeof value === "function" ? value(entries) : value;
    },
    agent: {} as unknown as Agent,
    runSubmittedTurnRef: { current: async () => {} },
    transcriptBatch: makeMacrotaskBatch(),
    session,
    broker,
    afterTurn,
  });
  return {
    apply: (name, feedback) => {
      const command = CATALOG.find((c) => c.name === name);
      if (command === undefined) throw new Error(`${name} command missing from catalog`);
      return applySlashResult({ kind: "toggle", command, feedback }, `/${name}`);
    },
    fail: (name, feedback) => {
      const command = CATALOG.find((c) => c.name === name);
      if (command === undefined) throw new Error(`${name} command missing from catalog`);
      return applySlashResult({ kind: "instant", command, feedback, failed: true }, `/${name}`);
    },
    entries: () => entries,
  };
}
