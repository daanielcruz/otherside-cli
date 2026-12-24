import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRawLine, appendRecord, appendRecords } from "@/engine/session/append.ts";
import { availabilityNoticeRecord } from "@/engine/session/availability/index.ts";
import { anchorFromIndex, enqueueWrite, offsetIndexForAppend } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord, UserMessageRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import {
  revokeLastUnansweredUserMessage,
  unansweredUserSubmissionId,
} from "@/engine/session/revoke.ts";
import * as rewrite from "@/engine/session/rewrite.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-revoke-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

const TS = "2026-01-01T00:00:00.000Z";
// Bytes no UTF-8 decoder can carry through unchanged: a pass that decodes and
// re-encodes them turns them into replacement characters.
const UNDECODABLE_LINE = Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]);

function pathOf(session: Session): string {
  return sessionPathForCwd(session.storageCwd, session.id);
}

function queuedInput(content: string, submissionId: string): UserMessageRecord {
  return { type: "user_message", ts: TS, content, queueId: `queue-${content}`, submissionId };
}

function queuedReceipt(content: string): SessionRecord {
  return {
    type: "injection_queued",
    ts: TS,
    text: content,
    source: "user",
    queueId: `queue-${content}`,
  };
}

async function settledWrites(session: Session): Promise<void> {
  await enqueueWrite(pathOf(session), async () => {});
  await Bun.sleep(0);
}

function transcriptLines(session: Session): Record<string, unknown>[] {
  return readFileSync(pathOf(session), "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) =>
      line.startsWith("{\uFFFD") ? {} : (JSON.parse(line) as Record<string, unknown>),
    );
}

describe("revoking an unanswered submission", () => {
  it("never rebuilds history from byte zero when a tail-only cancellation cannot find its anchor", async () => {
    const session = new Session("tail-only", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "kept" });
    const before = readFileSync(pathOf(session));
    session.records.push({
      type: "user_message",
      uuid: "missing-on-disk",
      ts: TS,
      content: "cancelled",
      submissionId: "cancelled",
    });
    const rebuild = spyOn(rewrite, "rewriteSession");
    try {
      expect(revokeLastUnansweredUserMessage(session, "cancelled", { tailOnly: true })).toBe(true);
      await settledWrites(session);
      expect(rebuild).not.toHaveBeenCalled();
      expect(readFileSync(pathOf(session))).toEqual(before);
      expect(session.events.some((event) => event.kind === "revoke_persistence_failed")).toBe(true);
    } finally {
      rebuild.mockRestore();
    }
  });
  it("restores the durable parent after a tail-only cancellation from partial in-memory history", async () => {
    const session = new Session("partial-tail-cancel", base);
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "kept outside the materialized tail",
    });
    const keptHead = session.chain.headUuid;
    session.records.length = 0;
    session.recordsArePartial = true;
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "cancelled",
      submissionId: "cancelled",
    });
    expect(revokeLastUnansweredUserMessage(session, "cancelled", { tailOnly: true })).toBe(true);
    await settledWrites(session);
    expect(session.chain.headUuid).toBe(keptHead);
    await appendRecord(session, { type: "user_message", ts: TS, content: "next" });
    expect(transcriptLines(session).at(-1)?.parentUuid).toBe(keptHead);
  });

  it("rewrites only the transcript from the submission on", async () => {
    const session = new Session("revoke-tail-only", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "seed" });
    const seed = session.chain.headUuid;
    appendFileSync(pathOf(session), UNDECODABLE_LINE);
    await appendRecords(session, [queuedReceipt("first"), queuedReceipt("second")]);
    const prefix = readFileSync(pathOf(session));
    await appendRecords(session, [queuedInput("first", "batch"), queuedInput("second", "batch")]);

    expect(revokeLastUnansweredUserMessage(session, "batch")).toBe(true);
    await appendRecord(session, { type: "user_message", ts: TS, content: "successor" });
    await settledWrites(session);

    const bytes = readFileSync(pathOf(session));
    expect(bytes.subarray(0, prefix.length).equals(prefix)).toBe(true);
    const lines = transcriptLines(session);
    expect(bytes.includes(Buffer.from("\n\n"))).toBe(false);
    expect(lines.at(-1)?.parentUuid).toBe(seed);
    const loaded = await loadSessionForResume(session.id, session.cwd);
    expect(
      loaded.records.flatMap((record) => (record.type === "user_message" ? [record.content] : [])),
    ).toEqual(["seed", "successor"]);
  });

  it("streams a tail too large to rewrite in memory without leaving a blank line", async () => {
    const session = new Session("revoke-large-tail", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "seed" });
    const seed = session.chain.headUuid;
    const prefix = readFileSync(pathOf(session));
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "pasted ".repeat(3 * 1024 * 1024),
      submissionId: "large",
    });
    await appendRecord(session, { type: "assistant_message", ts: TS, content: "" });
    const child = session.chain.headUuid;

    expect(revokeLastUnansweredUserMessage(session, "large")).toBe(true);
    await settledWrites(session);

    const bytes = readFileSync(pathOf(session));
    expect(bytes.subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(bytes.length).toBeLessThan(prefix.length + 4096);
    expect(bytes.includes(Buffer.from("\n\n"))).toBe(false);
    const lines = transcriptLines(session);
    expect(lines.find((line) => line.uuid === child)?.parentUuid).toBe(seed);
    expect(session.chain.headUuid).toBe(child ?? null);
  });

  it("keeps the offset index pointing at the line each uuid names", async () => {
    const session = new Session("revoke-offset-index", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "seed" });
    await appendRecords(session, [queuedInput("first", "batch"), queuedInput("second", "batch")]);
    await appendRecord(session, { type: "assistant_message", ts: TS, content: "" });

    revokeLastUnansweredUserMessage(session, "batch");
    await appendRecord(session, { type: "user_message", ts: TS, content: "successor" });
    await settledWrites(session);

    const path = pathOf(session);
    const index = await offsetIndexForAppend(path);
    const size = readFileSync(path).length;
    expect(index.fileSize).toBe(size);
    expect(index.byUuid.size).toBe(3);
    const handle = await open(path, "r");
    try {
      for (const anchorUuid of index.byUuid.keys()) {
        const anchor = await anchorFromIndex(handle, { path, anchorUuid, fileSize: size });
        expect(anchor).not.toBeNull();
      }
    } finally {
      await handle.close();
    }
  });

  it("splices a record revoked without a submission identity the same way", async () => {
    const session = new Session("revoke-legacy-record", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "seed" });
    const seed = session.chain.headUuid;
    await appendRecord(session, queuedReceipt("legacy"));
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "legacy",
      queueId: "queue-legacy",
    });
    await appendRawLine(pathOf(session), '{"type":"opaque"}');

    expect(revokeLastUnansweredUserMessage(session)).toBe(true);
    await appendRecord(session, { type: "user_message", ts: TS, content: "successor" });
    await settledWrites(session);

    const lines = transcriptLines(session);
    expect(readFileSync(pathOf(session)).includes(Buffer.from("\n\n"))).toBe(false);
    expect(lines.map((line) => line.type).at(-2)).toBe("opaque");
    expect(lines.at(-1)?.parentUuid).toBe(seed);
    const loaded = await loadSessionForResume(session.id, session.cwd);
    expect(
      loaded.records.flatMap((record) => (record.type === "user_message" ? [record.content] : [])),
    ).toEqual(["seed", "successor"]);
    expect(loaded.records.filter((record) => record.type === "injection_dequeued")).toHaveLength(1);
  });

  it("finds the unanswered prompt behind the notice delivered with it", async () => {
    const session = new Session("revoke-behind-notice", base);
    await appendRecord(session, { type: "user_message", ts: TS, content: "seed" });
    await appendRecord(session, { type: "assistant_message", ts: TS, content: "seeded" });
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "map the harbor",
      submissionId: "submission-harbor",
    });
    await appendRecord(
      session,
      availabilityNoticeRecord({
        builtinTools: { added: ["WebFetch"], restored: [], removed: [] },
      }),
    );
    session.messages.push(
      { role: "user", content: [{ type: "text", text: "seed" }] },
      { role: "assistant", content: [{ type: "text", text: "seeded" }] },
      {
        role: "user",
        id: "submission-harbor",
        content: [{ type: "text", text: "map the harbor" }],
      },
    );

    expect(unansweredUserSubmissionId(session)).toBe("submission-harbor");
    expect(revokeLastUnansweredUserMessage(session)).toBe(true);
    await settledWrites(session);
    expect(session.messages.map((message) => message.id)).toEqual([undefined, undefined]);
    const loaded = await loadSessionForResume(session.id, session.cwd);
    expect(
      loaded.records.flatMap((record) => (record.type === "user_message" ? [record.content] : [])),
    ).toEqual(["seed"]);
  });

  it("reports a transcript it could not rewrite", async () => {
    const session = new Session("revoke-write-failure", base);
    await appendRecord(session, {
      type: "user_message",
      ts: TS,
      content: "doomed",
      submissionId: "x",
    });
    chmodSync(pathOf(session), 0o444);

    expect(revokeLastUnansweredUserMessage(session, "x")).toBe(true);
    await settledWrites(session);

    expect(session.events.map((event) => event.kind)).toContain("revoke_persistence_failed");
  });
});
