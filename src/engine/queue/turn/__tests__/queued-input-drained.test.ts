import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessageRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { subscribeQueuedInputDrained } from "@/kernel/channels/session-events.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { makeTuiTurnObserver } from "../tui-observer.ts";
import { makeTuiObserverDeps } from "./tui-observer-deps.ts";

const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-drained-input-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

function queued(text: string): DrainedQueuedMessage {
  return { text, blocks: [{ type: "text", text }] };
}

/** A running turn's observer, with the rows it has painted so far. */
function drainInto(session: Session) {
  let rows: readonly TranscriptEntry[] = [];
  const setTranscript = (write: TranscriptWrite): void => {
    rows = typeof write === "function" ? write(rows) : write;
  };
  const { observer } = makeTuiTurnObserver(
    makeTuiObserverDeps({ session, broker, turnState: broker.read() }, { setTranscript }),
  );
  return {
    rows: () => rows,
    deliver: (messages: DrainedQueuedMessage[]) =>
      observer.queued_input_drained?.({ kind: "queued_input_drained", messages }),
  };
}

function persistedUserMessages(session: Session): UserMessageRecord[] {
  return session.records.filter(
    (record): record is UserMessageRecord => record.type === "user_message",
  );
}

describe("queued input delivered to a running turn", () => {
  it("paints each message anchored to the record that delivered it, in delivery order", async () => {
    const session = new Session("drained-anchor", base);
    const drain = drainInto(session);

    await drain.deliver([
      { ...queued("first pasted line"), recordUuid: "record-first" },
      {
        ...queued("second pasted line"),
        recordUuid: "record-second",
        pastedImages: [{ id: 1, data: "aGk=", mediaType: "image/png" }],
      },
    ]);

    expect(
      drain.rows().map((row) => ({ kind: row.kind, text: row.text, anchor: row.anchor })),
    ).toEqual([
      { kind: "user", text: "first pasted line", anchor: "record-first" },
      { kind: "user", text: "second pasted line", anchor: "record-second" },
    ]);
    expect(drain.rows()[1]?.images).toEqual([{ id: 1, mediaType: "image/png" }]);
  });

  it("writes no record of its own: the drainer already made each delivery durable", async () => {
    const session = new Session("drained-no-second-write", base);
    const drain = drainInto(session);
    await drain.deliver([{ ...queued("fixture"), queueId: "local-queue-id" }]);
    expect(persistedUserMessages(session)).toEqual([]);
    expect(drain.rows().filter((row) => row.kind === "user")).toHaveLength(1);
  });

  it("announces the delivered batch once, after its rows paint", async () => {
    const session = new Session("drained-announce-after-paint", base);
    const drain = drainInto(session);
    const rowsAtAnnouncement: number[] = [];
    const unsubscribe = subscribeQueuedInputDrained((messages) => {
      expect(messages.map((message) => message.text)).toEqual(["first", "second"]);
      rowsAtAnnouncement.push(drain.rows().length);
    });
    try {
      await drain.deliver([queued("first"), queued("second")]);
    } finally {
      unsubscribe();
    }
    expect(rowsAtAnnouncement).toEqual([2]);
  });
});
