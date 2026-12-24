import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import * as gitStatus from "@/engine/queue/runtime/git-status.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import * as skills from "@/engine/skills/registry.ts";
import { Workflow } from "@/engine/tools/builtins/workflow.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { clearAssembledTurn, getAssembledTurn } from "@/engine/translator/assembled.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import { type ScriptedCall, scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "workflow-turn-"));
  registerAllBuiltins();
  emitQueue._resetForTests();
});

afterEach(() => {
  registerAllBuiltins();
  emitQueue._resetForTests();
  clearAssembledTurn("workflow-test");
  clearAssembledTurn("other-session");
  removeScratch(cwd);
});

function fixture(script: ScriptedCall[]) {
  const host = turnHost("workflow-test", { cwd });
  host.deps.config.memoryRecall = false;
  const declared: boolean[] = [];
  const { provider } = scriptedProvider(script);
  providers.register({
    ...provider,
    translateRequest(ctx) {
      const turn = getAssembledTurn(ctx.sessionId);
      if (!turn) throw new Error("Missing tool declarations");
      declared.push(turn.tools.some((tool) => tool.name === "Workflow"));
      return {};
    },
  });
  const git = spyOn(gitStatus, "sessionGitStatus").mockResolvedValue(null);
  const launch = spyOn(Workflow, "run").mockImplementation(async (call) => ({
    tool_use_id: call.id,
    content: "ultra",
  }));
  return {
    host,
    declared,
    launch,
    [Symbol.dispose]() {
      launch.mockRestore();
      git.mockRestore();
    },
  };
}

const COMMAND = { workflowRequested: true } as const;

function workflowCall(id: string, name = "Workflow"): ProviderEvent[] {
  return [
    { kind: "tool_call_complete", id, name, input: { name: "fixture" } },
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];
}

describe("turn-local workflow access", () => {
  it("carries a command's request through tool and output continuations but not another turn or session", async () => {
    using run = fixture([
      workflowCall("first"),
      [
        { kind: "text_delta", text: "ultra" },
        { kind: "message_stop", stop_reason: "length" },
      ],
      "done",
      workflowCall("repeat", "RunWorkflow"),
      "done",
      "done",
    ]);
    run.host.deps.config.enableWorkflows = false;
    await Array.fromAsync(runTurn(run.host, [{ type: "text", text: "expanded" }], COMMAND));
    expect(run.declared).toEqual([true, true, true]);
    expect(run.host.deps.config.enableWorkflows).toBe(false);
    expect(run.host.deps.broker.read().ultracode).toBe(false);
    const next = await turnEvents(run.host, "next task");
    expect(next).toContainEqual(
      expect.objectContaining({ kind: "tool_dispatch_complete", id: "repeat", isError: true }),
    );
    expect(run.launch).toHaveBeenCalledTimes(1);
    const other = turnHost("other-session", { cwd });
    other.deps.config.memoryRecall = false;
    await turnEvents(other, "new session");
    expect(run.declared).toEqual([true, true, true, false, false, false]);
  });

  it("honors a resolved command for one turn, not the same words typed again", async () => {
    using run = fixture([workflowCall("command"), "done", "ordinary", "text only"]);
    const command = "/ultraplan inspect a local sample";
    await Array.fromAsync(runTurn(run.host, [{ type: "text", text: command }], COMMAND));
    await turnEvents(run.host, "next task");
    await turnEvents(run.host, command);
    expect(run.declared).toEqual([true, true, false, false]);
    expect(run.launch).toHaveBeenCalledTimes(1);
    expect(run.host.deps.config.enableWorkflows).toBeUndefined();
    expect(run.host.deps.broker.read().ultracode).toBe(false);
  });

  it("reads no word of the conversation as a request", async () => {
    using run = fixture([workflowCall("blocked"), "ultra", "done"]);
    const queued = [{ text: "ultracode", blocks: [] }];
    const host = { ...run.host, pendingUserInputDrainer: async () => queued.splice(0) };
    host.injections.push("ultracode");
    await turnEvents(host, "ultra: fix it");
    expect(queued).toHaveLength(0);
    await turnEvents(host, "ultracode");
    expect(run.declared).toEqual([false, false, false]);
    expect(run.launch).not.toHaveBeenCalled();
  });

  it("expires before a notification starts a new reply inside the loop", async () => {
    using run = fixture(["done", "acknowledged"]);
    for await (const event of runTurn(run.host, [{ type: "text", text: "start" }], COMMAND)) {
      if (event.kind !== "text_delta" || event.text !== "done") continue;
      emitQueue.emitForCompletion({
        class: "deferred_output",
        ownerId: undefined,
        isSubagentOwned: false,
        payload: {
          kind: "task_notification_xml",
          text: "<task-notification>ultra</task-notification>",
          summary: "ultra",
        },
        replayKey: "test:workflow-completion",
      });
    }
    expect(run.declared).toEqual([true, false]);
  });

  it("lists a tool-dependent skill only while the tool is declared", async () => {
    using run = fixture(["done", "next"]);
    const previous = skills.snapshot();
    const guide = "workflow-authoring-fixture";
    const listing = () => JSON.stringify(getAssembledTurn(run.host.deps.session.id)?.harness);
    try {
      skills.register({
        name: guide,
        aliases: [],
        description: "Fixture guide",
        whenToUse: "",
        argumentHint: null,
        userInvocable: false,
        modelInvocable: true,
        context: "inline",
        body: "",
        builtin: true,
        source: "builtin",
        authorModelLock: false,
        requiresTool: "Workflow",
      });
      await Array.fromAsync(runTurn(run.host, [{ type: "text", text: "start" }], COMMAND));
      expect(listing()).toContain(guide);
      await turnEvents(run.host, "next");
      expect(listing()).not.toContain(guide);
    } finally {
      skills.replaceSnapshot(previous);
    }
  });

  it("declares the tool on every turn while the saved preference is on", async () => {
    using run = fixture(["done", "done"]);
    await turnEvents(run.host, "ordinary task");
    run.host.deps.config.enableWorkflows = true;
    await turnEvents(run.host, "ordinary task");
    expect(run.declared).toEqual([false, true]);
  });
});
