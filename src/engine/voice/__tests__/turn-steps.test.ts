import { describe, expect, it } from "bun:test";
import type { SessionRecord, UserMessageRecord } from "@/engine/session/index.ts";
import type { AssistantMessageRecord, ToolCallRecord } from "@/engine/session/record/schema.ts";
import type { WorkStep } from "@/engine/voice/conversation/contract.ts";
import { OpenRequests } from "@/engine/voice/open-requests.ts";

const TS = "2026-01-01T00:00:00.000Z";
const REQUEST = "List the files of this folder.";

const spoken: UserMessageRecord = {
  type: "user_message",
  ts: TS,
  content: REQUEST,
  fromVoice: true,
};
const call = (id: string, tool: string): ToolCallRecord => ({
  type: "tool_call",
  ts: TS,
  tool_name: tool,
  args: { command: "ls" },
  call_id: id,
});
const result = (id: string): SessionRecord => ({
  type: "tool_result",
  ts: TS,
  call_id: id,
  result: "placeholder output",
  is_error: false,
});
const said = (content: string): AssistantMessageRecord => ({
  type: "assistant_message",
  ts: TS,
  content,
});

function submittedRequest(before = 0) {
  const steps: WorkStep[] = [];
  const requests = new OpenRequests(before);
  void requests.hand({ id: "work", text: REQUEST }, (reply) => {
    if (reply.kind === "step") steps.push(reply.step);
  });
  requests.submitted("work");
  return { steps, requests, read: (records: SessionRecord[]) => requests.read(records, true) };
}

function kinds(steps: WorkStep[]): string[] {
  return steps.map((step) => {
    if (step.kind === "tool") return `tool ${step.name} ${step.done ? "done" : "asked"}`;
    if (step.kind === "message") return `message "${step.text}" [${step.tools.join(",")}]`;
    return step.kind;
  });
}

describe("the moves of a voice turn", () => {
  it("reports nothing before the request is in the session, and ignores what came before", () => {
    const earlier: SessionRecord[] = [
      { type: "user_message", ts: TS, content: "typed earlier" },
      said("answered earlier"),
    ];
    const { steps, requests, read } = submittedRequest(earlier.length);
    read(earlier);
    read([...earlier, said("another turn's words")]);
    expect(steps).toEqual([]);
    expect(requests.inTurn("work")).toBe(false);
  });

  it("only accepts the user's own nonempty spoken words in the main conversation", () => {
    const { steps, read } = submittedRequest();
    const records: SessionRecord[] = [
      { ...spoken, isMeta: true },
      { ...spoken, modelOnly: true },
      { ...spoken, isSidechain: true },
      { ...spoken, agentId: "agent-1" },
      { ...spoken, agentMessage: { from: { kind: "agent", id: "agent-1" }, to: { kind: "main" } } },
      { ...spoken, content: "  " },
      { ...spoken, fromVoice: false },
    ];
    read(records);
    expect(steps).toEqual([]);
    read([...records, spoken]);
    expect(kinds(steps)).toEqual(["accepted", "composing"]);
  });

  it("reports a message with the tools it asked for, each tool, and the next message", () => {
    const { steps, read } = submittedRequest();
    const records: SessionRecord[] = [spoken];
    read(records);
    expect(kinds(steps)).toEqual(["accepted", "composing"]);
    records.push(said("Looking."), call("call_1", "Bash"), call("call_2", "Read"));
    read(records);
    records.push(result("call_1"));
    read(records);
    records.push(result("call_2"), said("The folder is empty."));
    read(records);
    read(records);
    expect(kinds(steps)).toEqual([
      "accepted",
      "composing",
      'message "Looking." [Bash,Read]',
      "tool Bash asked",
      "tool Read asked",
      "tool Bash done",
      "tool Read done",
      "composing",
      'message "The folder is empty." []',
    ]);
  });

  it("preserves earlier message snapshots as more tools arrive in later batches", () => {
    const { steps, read } = submittedRequest();
    const records: SessionRecord[] = [spoken, said("Looking."), call("c1", "Bash")];
    read(records);
    records.push({ ...call("hidden", "Write"), modelOnly: true }, call("c2", "Read"));
    read(records);
    expect(kinds(steps).slice(2)).toEqual([
      'message "Looking." [Bash]',
      "tool Bash asked",
      'message "Looking." [Bash,Read]',
      "tool Read asked",
    ]);
  });

  it("names a tool asked for without words, and leaves an agent's own calls out", () => {
    const { steps, read } = submittedRequest();
    read([
      spoken,
      call("call_1", "Bash"),
      { ...call("call_nested", "Grep"), agentId: "agent-placeholder" },
      { ...said("an agent's words"), isSidechain: true },
    ]);
    expect(kinds(steps)).toEqual(["accepted", "composing", 'message "" [Bash]', "tool Bash asked"]);
    const tool = steps.find((step) => step.kind === "tool");
    expect(tool).toMatchObject({ id: "call_1", input: { command: "ls" } });
  });
});
