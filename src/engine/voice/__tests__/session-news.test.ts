import { describe, expect, it } from "bun:test";
import type { SessionRecord } from "@/engine/session/index.ts";
import type { SessionNews } from "@/engine/voice/conversation/contract.ts";
import { SessionFollower } from "@/engine/voice/session-news.ts";

const TS = "2026-01-01T00:00:00.000Z";

const typed = (content: string): SessionRecord => ({ type: "user_message", ts: TS, content });
const spoken = (content: string): SessionRecord => ({
  type: "user_message",
  ts: TS,
  content,
  fromVoice: true,
});
const said = (content: string): SessionRecord => ({ type: "assistant_message", ts: TS, content });
const call = (id: string): SessionRecord => ({
  type: "tool_call",
  ts: TS,
  tool_name: "Bash",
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

const outcome = (taskId: string): SessionRecord => ({
  type: "attachment",
  ts: TS,
  attachment: {
    type: "queued_command",
    prompt: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>`,
    commandMode: "task-notification",
    isMeta: true,
  },
});

function follow(before: SessionRecord[] = []) {
  const records = [...before];
  const news: SessionNews[] = [];
  const follower = new SessionFollower(records.length, (item) => news.push(item));
  return { records, news, read: (running: boolean) => follower.read(records, running) };
}

function plain(news: SessionNews[]): string[] {
  return news.map((item) => {
    switch (item.kind) {
      case "message":
        return `typed "${item.text}"`;
      case "answer":
        return `answer${item.failed ? " failed" : ""} "${item.text}"`;
      case "activity":
        return item.running ? "running" : "idle";
      default: {
        const step = item.step;
        if (step.kind === "tool") return `tool ${step.name} ${step.done ? "done" : "asked"}`;
        if (step.kind === "message") return `says "${step.text}" [${step.tools.join(",")}]`;
        return step.kind;
      }
    }
  });
}

describe("what the session did while a conversation runs", () => {
  it("tells a typed message, the moves of its turn and its answer, running until the turn ends", () => {
    const { records, news, read } = follow([typed("earlier"), said("earlier answer")]);
    read(false);
    expect(news).toEqual([]);
    records.push(typed("  Fix the placeholder test.  "));
    read(true);
    records.push(said("Looking."), call("call_1"));
    read(true);
    records.push(result("call_1"), said("Fixed it."));
    read(true);
    expect(plain(news)).toEqual([
      "running",
      'typed "Fix the placeholder test."',
      "composing",
      'says "Looking." [Bash]',
      "tool Bash asked",
      "tool Bash done",
      "composing",
      'says "Fixed it." []',
    ]);
    read(false);
    expect(plain(news).slice(-2)).toEqual(['answer "Fixed it."', "idle"]);
    read(false);
    expect(plain(news).filter((item) => item === "idle")).toHaveLength(1);
  });

  it("tells only the start and end of a turn the voice handed over, whose replies carry the rest", () => {
    const { records, news, read } = follow();
    read(true);
    records.push(spoken("List the files."), said("Three files."));
    read(true);
    read(false);
    expect(plain(news)).toEqual(["running", "idle"]);
  });

  it("tells a message typed while the voice's work runs without taking that work's moves", () => {
    const { records, news, read } = follow();
    records.push(spoken("List the files."));
    read(true);
    records.push(typed("Only the source folder."), call("call_1"), result("call_1"));
    records.push(said("Two files."));
    read(true);
    read(false);
    expect(plain(news)).toEqual(["running", 'typed "Only the source folder."', "idle"]);
  });

  it("ends a turn that ran between two readings, and waits for one that has not begun", () => {
    const { records, news, read } = follow();
    records.push(typed("Say ok."));
    read(false);
    expect(plain(news)).toEqual(['typed "Say ok."', "composing"]);
    records.push(said("ok"));
    read(false);
    expect(plain(news).slice(2)).toEqual(["running", 'says "ok" []', 'answer "ok"', "idle"]);
  });

  it("answers a turn that failed with why, and leaves out what the session wrote for itself", () => {
    const { records, news, read } = follow();
    records.push(
      { type: "user_message", ts: TS, content: "Reminder for the model.", isMeta: true },
      { type: "user_message", ts: TS, content: "Only the model reads this.", modelOnly: true },
      typed("Run it."),
      { type: "api_error", ts: TS, content: "The provider is unavailable.", error: "unavailable" },
    );
    read(true);
    read(false);
    expect(plain(news)).toEqual([
      "running",
      'typed "Run it."',
      "composing",
      'answer failed "The work failed: The provider is unavailable."',
      "idle",
    ]);
  });

  it("keeps the last nonempty answer when a typed turn ends in an error", () => {
    const { records, news, read } = follow();
    records.push(typed("Run it."), said("Starting."), said("  Partly done.  "));
    read(true);
    records.push(
      { type: "api_error", ts: TS, content: "Unavailable.", error: "unavailable" },
      said("  "),
    );
    read(false);
    expect(news.slice(-2)).toEqual([
      { kind: "answer", text: "Partly done." },
      { kind: "activity", running: false },
    ]);
  });

  it("reports only the moves before a spoken request joins a typed turn in the same batch", () => {
    const { records, news, read } = follow();
    records.push(
      typed("Start."),
      said("Starting."),
      spoken("Continue."),
      call("c1"),
      said("Done."),
    );
    read(true);
    read(false);
    expect(plain(news)).toEqual([
      "running",
      'typed "Start."',
      "composing",
      'says "Starting." []',
      "idle",
    ]);
  });

  it("leaves out records of agents working under the session", () => {
    const { records, news, read } = follow();
    records.push(typed("Ask an agent."));
    read(true);
    records.push({ ...said("an agent's words"), isSidechain: true } as SessionRecord);
    records.push({ ...typed("an agent's prompt"), agentId: "agent_1" } as SessionRecord);
    read(true);
    read(false);
    expect(plain(news)).toEqual(["running", 'typed "Ask an agent."', "composing", "idle"]);
  });

  it("reports a non-spoken agent outcome turn even when its outcome and answer arrive before the first running poll", () => {
    const { records, news, read } = follow();
    records.push(outcome("task-placeholder-session-agent"), said("The background agent finished."));
    read(true);
    read(false);
    expect(plain(news)).toEqual([
      "running",
      'says "The background agent finished." []',
      'answer "The background agent finished."',
      "idle",
    ]);
  });
});
