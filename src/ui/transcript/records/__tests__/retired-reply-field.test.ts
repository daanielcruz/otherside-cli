import { describe, expect, it } from "bun:test";
import { lineToRecords } from "@/engine/session/record/reader.ts";
import type { SessionStamp, UserMessageRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const STAMP: SessionStamp = { sessionId: "sess-retired-reply", cwd: "/placeholder/workspace" };

describe("a session written when queued messages carried a reply", () => {
  it("loads the user message and draws no reply under it", () => {
    const line = serializeRecord(
      {
        type: "user_message",
        ts: "2026-07-20T00:00:01.000Z",
        content: "Use Postgres instead.",
        queueId: "q-retired-1",
      },
      new SessionChain(),
      STAMP,
    );
    const envelope = JSON.parse(line) as { _os?: Record<string, unknown> };
    envelope._os = { ...envelope._os, quickReply: "Got it, switching at the next step." };

    const records = lineToRecords(JSON.stringify(envelope));

    expect(records).toHaveLength(1);
    const user = records[0] as UserMessageRecord;
    expect(user.type).toBe("user_message");
    expect(user.content).toBe("Use Postgres instead.");
    expect(user.queueId).toBe("q-retired-1");
    expect(user).not.toHaveProperty("quickReply");

    const rows = sessionRecordsToTranscript(records);
    expect(rows.map((row) => row.kind)).toEqual(["user"]);
    expect(JSON.stringify(rows)).not.toContain("switching at the next step");
  });
});
