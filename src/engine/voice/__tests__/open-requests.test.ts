import { describe, expect, it } from "bun:test";
import type { SessionRecord } from "@/engine/session/index.ts";
import type { WorkReply } from "@/engine/voice/conversation/contract.ts";
import { OpenRequests } from "@/engine/voice/open-requests.ts";
import { WORK_CANCELLED } from "@/engine/voice/spoken-work.ts";

const TS = "2026-01-01T00:00:00.000Z";

const spoken = (content: string, queueId?: string): SessionRecord => ({
  type: "user_message",
  ts: TS,
  content,
  fromVoice: true,
  ...(queueId ? { queueId } : {}),
});
const typed = (content: string): SessionRecord => ({ type: "user_message", ts: TS, content });
const note = (content: string): SessionRecord => ({
  type: "user_message",
  ts: TS,
  content,
  isMeta: true,
  modelOnly: true,
});
const says = (content: string): SessionRecord => ({ type: "assistant_message", ts: TS, content });
const failure = (content: string): SessionRecord => ({
  type: "api_error",
  ts: TS,
  content,
  error: "overloaded",
});
const call = (id: string, tool: string, args: unknown = {}): SessionRecord => ({
  type: "tool_call",
  ts: TS,
  tool_name: tool,
  args,
  call_id: id,
});
const result = (id: string, content: string): SessionRecord => ({
  type: "tool_result",
  ts: TS,
  call_id: id,
  result: content,
  is_error: false,
});
/** The session's `Agent` call and its launch receipt. */
const startsAgent = (callId: string): SessionRecord[] => [
  call(callId, "Agent", { prompt: "placeholder brief", run_in_background: true }),
  result(callId, "Async agent launched successfully."),
];
/** The session's follow-up to a running background agent. */
const messagesAgent = (callId: string, taskId: string): SessionRecord[] => [
  call(callId, "SendMessage", { to: taskId, message: "placeholder follow-up" }),
  result(callId, JSON.stringify({ delivered: true, to: taskId, resumed: false })),
];

function board() {
  const records: SessionRecord[] = [];
  const requests = new OpenRequests(0);
  const replies = new Map<string, WorkReply[]>();
  const settled = new Set<string>();
  const hand = (id: string, text: string): void => {
    replies.set(id, []);
    void requests
      .hand({ id, text }, (reply) => replies.get(id)?.push(reply))
      .then(() => settled.add(id));
    requests.submitted(id);
  };
  const write = (...added: SessionRecord[]): void => {
    records.push(...added);
  };
  const read = (running: boolean): void => requests.read(records, running);
  return { records, requests, replies, settled, hand, write, read };
}

function plain(replies: readonly WorkReply[] = []): string[] {
  return replies.map((reply) => {
    switch (reply.kind) {
      case "progress":
        return `progress "${reply.text}"`;
      case "final":
        return `final${reply.failed ? " failed" : ""} "${reply.text}"`;
      case "silent":
        return `silent ${reply.reason}`;
      case "joinedOthersWork":
        return "joined-others-work";
      default: {
        const step = reply.step;
        if (step.kind === "tool") return `tool ${step.name} ${step.done ? "done" : "asked"}`;
        if (step.kind === "message") return `says "${step.text}"`;
        return step.kind;
      }
    }
  });
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("a spoken request is the session turn its words open", () => {
  it("closes with nothing to add when its turn says nothing and starts nothing", async () => {
    const { hand, write, read, replies, settled } = board();
    hand("work-1", "Thanks.");
    write(spoken("Thanks."), note("placeholder note"));
    read(true);
    read(false);
    await flush();
    expect(plain(replies.get("work-1"))).toEqual([
      "accepted",
      "composing",
      "silent nothing to add",
    ]);
    expect(settled.has("work-1")).toBe(true);
  });

  it("closes with the answer when its turn only answers", () => {
    const { hand, write, read, replies } = board();
    hand("work-1", "What did you say?");
    write(spoken("What did you say?"), says("I said the tests pass."));
    read(true);
    read(false);
    expect(plain(replies.get("work-1"))).toEqual([
      "accepted",
      "composing",
      'says "I said the tests pass."',
      'final "I said the tests pass."',
    ]);
  });

  it("closes as failed when its turn fails with no answer", () => {
    const { hand, write, read, replies } = board();
    hand("work-1", "Check it.");
    write(spoken("Check it."), failure("The provider is overloaded."));
    read(true);
    read(false);
    expect(plain(replies.get("work-1")).at(-1)).toBe(
      'final failed "The work failed: The provider is overloaded."',
    );
  });

  it("uses a later answer instead of an earlier error and leaves the additional request silent", () => {
    const { hand, write, read, replies } = board();
    hand("first", "Check it.");
    hand("second", "And retry.");
    write(spoken("Check it."), failure("Unavailable."), spoken("And retry."));
    read(true);
    write(says("  Done.  "));
    read(false);
    expect(replies.get("first")?.at(-1)).toEqual({ kind: "final", text: "Done." });
    expect(plain(replies.get("second"))).toEqual([
      "accepted",
      "composing",
      "silent nothing to add",
    ]);
  });

  it("does not answer the first joining request with words from before it joined", () => {
    const { hand, write, requests, records, replies } = board();
    hand("work", "Check it too.");
    write(typed("Start."), says("Starting."), spoken("Check it too."));
    requests.turnEnded(records);
    expect(plain(replies.get("work"))).toEqual(["accepted", "composing", "silent nothing to add"]);
  });

  it("keeps a turn failure when the first spoken request joins after the error", () => {
    const { hand, write, requests, records, replies } = board();
    hand("work", "Check it too.");
    write(typed("Start."), failure("Unavailable."), spoken("Check it too."));
    requests.turnEnded(records);
    expect(plain(replies.get("work"))).toEqual([
      "accepted",
      "composing",
      'final failed "The work failed: Unavailable."',
    ]);
  });

  it("knows its own turn by the next spoken message, written before the session is seen working", () => {
    const { hand, write, read, requests, replies, records } = board();
    hand("work-1", "Hello there.");
    write(spoken("Hello there."), says("Hello."));
    read(false);
    expect(plain(replies.get("work-1"))).toEqual(["accepted", "composing", 'says "Hello."']);
    requests.turnEnded(records);
    expect(plain(replies.get("work-1")).at(-1)).toBe('final "Hello."');
  });
  it("closes at turn end with its final words even when the turn launches a background agent or messages one", async () => {
    const { hand, write, read, replies, settled } = board();
    hand("work-1", "Investigate the module.");
    write(
      spoken("Investigate the module."),
      ...startsAgent("call-agent-1"),
      ...messagesAgent("call-msg-1", "task-1"),
      says("Launched the agent in the background."),
    );
    read(true);
    read(false);
    await flush();

    expect(settled.has("work-1")).toBe(true);
    expect(plain(replies.get("work-1")).at(-1)).toBe(
      'final "Launched the agent in the background."',
    );
  });

  it("closes as silent or failed when a turn launches a background agent without text", async () => {
    const silent = board();
    silent.hand("work-s", "Start quietly.");
    silent.write(spoken("Start quietly."), ...startsAgent("call-s"));
    silent.read(true);
    silent.read(false);
    await flush();
    expect(silent.settled.has("work-s")).toBe(true);
    expect(plain(silent.replies.get("work-s")).at(-1)).toBe("silent nothing to add");

    const failed = board();
    failed.hand("work-f", "Start and fail.");
    failed.write(spoken("Start and fail."), ...startsAgent("call-f"), failure("Service busy."));
    failed.read(true);
    failed.read(false);
    await flush();
    expect(failed.settled.has("work-f")).toBe(true);
    expect(plain(failed.replies.get("work-f")).at(-1)).toBe(
      'final failed "The work failed: Service busy."',
    );
  });

  it("closes as cancelled when the voice withdraws it while its turn runs", () => {
    const { hand, write, read, requests, replies } = board();
    hand("work-1", "Run the audit.");
    write(spoken("Run the audit."), ...startsAgent("call-agent-1"));
    read(true);
    expect(requests.inTurn("work-1")).toBe(true);
    requests.withdraw("work-1");
    read(false);
    expect(plain(replies.get("work-1")).at(-1)).toBe(`final failed "${WORK_CANCELLED}"`);
  });

  it("closes unanswered when the call ends", async () => {
    const { hand, write, read, replies, requests, settled } = board();
    hand("work-1", "Rewrite the docs.");
    write(spoken("Rewrite the docs."), says("Rewriting them."));
    read(true);
    const before = replies.get("work-1")?.length;
    requests.outlive("work-1");
    read(false);
    await flush();
    expect(replies.get("work-1")?.length).toBe(before);
    expect(settled.has("work-1")).toBe(true);
  });

  it("answers the first spoken request that joined a typed turn, reports post-join tools, and closes a second joined request silent", async () => {
    const { write, read, requests, replies, settled } = board();
    const queue = (id: string, text: string, queueId: string): void => {
      replies.set(id, []);
      void requests
        .hand({ id, text }, (reply) => replies.get(id)?.push(reply))
        .then(() => settled.add(id));
      requests.queued(id, queueId);
    };

    write(typed("Run sleep and report."), call("c0", "Bash"), result("c0", "slept"));
    read(true);

    queue("work-1", "Which folder are we in?", "q-1");
    queue("work-2", "And which files?", "q-2");
    write(spoken("Which folder are we in?", "q-1"), spoken("And which files?", "q-2"));
    read(true);
    expect(requests.inTurn("work-1")).toBe(true);
    expect(requests.inTurn("work-2")).toBe(true);

    write(call("c1", "Bash"), result("c1", "ok"), says("In sample folder with two files."));
    read(true);
    read(false);
    await flush();

    expect(plain(replies.get("work-1"))).toEqual([
      "accepted",
      "composing",
      'says ""',
      "tool Bash asked",
      "tool Bash done",
      "composing",
      'says "In sample folder with two files."',
      'final "In sample folder with two files."',
    ]);
    expect(plain(replies.get("work-2"))).toEqual([
      "accepted",
      "composing",
      "silent nothing to add",
    ]);
    expect(settled.has("work-1")).toBe(true);
    expect(settled.has("work-2")).toBe(true);
  });

  it("gives the turn's final words to its own spoken request and closes a joined request silent", async () => {
    const { hand, write, read, requests, replies, settled } = board();
    hand("work-1", "Check the folder.");
    write(spoken("Check the folder."), call("c1", "Bash"), result("c1", "ok"));
    read(true);

    replies.set("work-2", []);
    void requests
      .hand({ id: "work-2", text: "And count files." }, (reply) =>
        replies.get("work-2")?.push(reply),
      )
      .then(() => settled.add("work-2"));
    requests.queued("work-2", "q-2");
    write(spoken("And count files.", "q-2"), says("Three files in the folder."));
    read(true);
    read(false);
    await flush();

    expect(plain(replies.get("work-1")).at(-1)).toBe('final "Three files in the folder."');
    expect(plain(replies.get("work-2"))).toEqual([
      "accepted",
      "composing",
      "silent nothing to add",
    ]);
  });

  it("passes moves and the answer to the first remaining request in queue delivery order", () => {
    const { hand, write, read, requests, replies } = board();
    hand("first", "Start.");
    hand("second", "Check tests.");
    hand("third", "Check types.");
    requests.queued("second", "q-2");
    requests.queued("third", "q-3");
    write(spoken("Start."), spoken("Check types.", "q-3"), spoken("Check tests.", "q-2"));
    read(true);
    requests.withdraw("first");
    write(says("Done."));
    read(false);
    expect(plain(replies.get("third"))).toEqual([
      "accepted",
      "composing",
      'says "Done."',
      'final "Done."',
    ]);
    expect(plain(replies.get("second"))).toEqual([
      "accepted",
      "composing",
      "silent nothing to add",
    ]);
  });

  it("fails every request carried by a turn when the turn ends with an error even after earlier text", async () => {
    const { write, read, requests, replies } = board();
    const queue = (id: string, text: string, queueId: string): void => {
      replies.set(id, []);
      void requests.hand({ id, text }, (reply) => replies.get(id)?.push(reply));
      requests.queued(id, queueId);
    };

    write(typed("Long work."), says("Starting."), call("c0", "Bash"), result("c0", "ok"));
    read(true);
    queue("work-1", "Also check lint.", "q-1");
    queue("work-2", "And types.", "q-2");
    write(
      spoken("Also check lint.", "q-1"),
      spoken("And types.", "q-2"),
      says("Checking now."),
      failure("Usage limit reached."),
    );
    read(true);
    read(false);

    expect(plain(replies.get("work-1")).at(-1)).toBe(
      'final failed "The work failed: Usage limit reached."',
    );
    expect(plain(replies.get("work-2")).at(-1)).toBe(
      'final failed "The work failed: Usage limit reached."',
    );
  });
});

describe("progress told once for the whole call", () => {
  it("goes to the oldest request whose words went to the session", () => {
    const { requests, replies, hand } = board();
    hand("first", "Run the build");
    hand("second", "Run the tests");
    expect(requests.tellOldestSent("An approval waits.")).toBe(true);
    expect(plain(replies.get("first"))).toEqual(['progress "An approval waits."']);
    expect(plain(replies.get("second"))).toEqual([]);
  });

  it("goes nowhere when no request's words went to the session", () => {
    const { requests } = board();
    void requests.hand({ id: "waiting", text: "Run the build" }, () => {});
    expect(requests.tellOldestSent("An approval waits.")).toBe(false);
  });
});
