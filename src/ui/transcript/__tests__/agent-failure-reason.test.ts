import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clear as clearBackgroundTasks,
  completeTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { buildProvider } from "@/engine/contract/build.ts";
import {
  _resetWithheldRefusalsForTests,
  WITHHELD_REFUSAL_TEXT,
  withholdRefusal,
} from "@/engine/contract/defaults/withheld-refusals.ts";
import { config as anthropicConfig } from "@/engine/providers/anthropic/config.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle, RequestContext } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";

const REASON = "Agent definition is unavailable, so the agent cannot start.";

const broker: BrokerHandle = {
  read: () => ({
    provider: "zai",
    model: "glm-5.3",
    effort: "high",
    fastMode: false,
    permissionMode: "yolo",
    multiProvider: false,
  }),
  dispatch: () => {},
};

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agent-failure-reason-"));
});

afterEach(() => {
  clearBackgroundTasks();
  _resetWithheldRefusalsForTests();
  removeScratch(base);
});

async function failAgent(session: Session, reason: string): Promise<readonly TranscriptEntry[]> {
  let transcript: readonly TranscriptEntry[] = [];
  const setTranscript = (value: TranscriptWrite): void => {
    transcript = typeof value === "function" ? value(transcript) : value;
  };
  const { observer } = makeTuiTurnObserver(
    makeTuiObserverDeps(
      { session, broker, turnState: broker.read() },
      { setTranscript, getTranscriptEntries: () => transcript },
    ),
  );
  await observer.tool_dispatch_start?.({
    kind: "tool_dispatch_start",
    id: "c1",
    name: "Agent",
    input: { description: "Probe the endpoint", prompt: "probe", subagent_type: "generalist" },
  });
  const task = startTask({ parentToolCallId: "c1", agentName: "generalist" });
  completeTask(task.id, { content: reason, isError: true });
  await observer.tool_dispatch_complete?.({
    kind: "tool_dispatch_complete",
    id: "c1",
    name: "Agent",
    content: reason,
    isError: true,
  });
  return transcript;
}

function rowText(transcript: readonly TranscriptEntry[]): string {
  return renderSettledEntries(120, mapTranscriptEntries(transcript), "compact")
    .map(stripAnsi)
    .join("\n");
}

describe("an agent that fails", () => {
  it("shows a refused agent's reason to the user and only a plain failure to the model", async () => {
    const refusal = "Synthetic safety notice that only the user reads.";
    withholdRefusal([refusal]);
    const session = new Session("agent-refusal-reason", base);
    const transcript = await failAgent(session, refusal);

    expect(rowText(transcript)).toContain(refusal);
    const capture = buildProvider({
      ...anthropicConfig,
      translateRequest: (_ctx, messages) => messages,
    });
    const sent = JSON.stringify(
      capture.translateRequest(
        { provider: "anthropic", model: "fixture" } as RequestContext,
        sessionRecordsToMessages(session.records),
        [],
      ),
    );
    expect(sent).not.toContain("Synthetic safety notice");
    expect(sent).toContain(WITHHELD_REFUSAL_TEXT);
  });

  it("shows a refused tool call's reason without its wrapper tag", async () => {
    const wrapped = "<tool_use_error>InputValidationError: placeholder reason</tool_use_error>";
    const row = rowText(await failAgent(new Session("agent-failure-tag", base), wrapped));
    expect(row).toContain("InputValidationError: placeholder reason");
    expect(row).not.toContain("tool_use_error");
  });

  it("keeps its failure reason in the row and in the saved result", async () => {
    const session = new Session("agent-failure-reason", base);
    let transcript: readonly TranscriptEntry[] = [];
    const setTranscript = (value: TranscriptWrite): void => {
      transcript = typeof value === "function" ? value(transcript) : value;
    };
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session, broker, turnState: broker.read() },
        { setTranscript, getTranscriptEntries: () => transcript },
      ),
    );
    const input = {
      description: "Probe the endpoint",
      prompt: "probe",
      subagent_type: "generalist",
    };
    await observer.tool_dispatch_start?.({
      kind: "tool_dispatch_start",
      id: "c1",
      name: "Agent",
      input,
    });
    const task = startTask({ parentToolCallId: "c1", agentName: "generalist" });
    completeTask(task.id, { content: REASON, isError: true });
    await observer.tool_dispatch_complete?.({
      kind: "tool_dispatch_complete",
      id: "c1",
      name: "Agent",
      content: REASON,
      isError: true,
    });

    const saved = session.records.find((record) => record.type === "tool_result");
    if (saved?.type !== "tool_result") throw new Error("the agent's result was not saved");
    expect(saved.result).toBe(REASON);
    expect(JSON.parse(String(saved.toolUseResult))).toMatchObject({
      status: "failed",
      reason: REASON,
    });
    const rows = renderSettledEntries(120, mapTranscriptEntries(transcript), "compact").map(
      stripAnsi,
    );
    expect(rows.join("\n")).toContain(REASON);
  });
});
