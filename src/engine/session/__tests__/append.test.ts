import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdtempSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord } from "@/engine/session/append.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSessionForResume } from "@/engine/session/reader.ts";
import type { UserMessageRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { truncateRewoundTail } from "@/engine/session/rewind.ts";
import { TranscriptWriterHealth } from "@/engine/session/write-failure.ts";
import { errnoCode, errorMessage } from "@/kernel/std/errno.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-append-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

function userRecord(content: string): UserMessageRecord {
  return { type: "user_message", ts: "2026-01-01T00:00:00.000Z", content };
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => null,
    (error: unknown) => error,
  );
}

describe("transcript writer health", () => {
  it("degrades immediately for storage errors and permissions on this platform", () => {
    for (const code of ["ENOSPC", "EROFS", "EDQUOT", "ENAMETOOLONG", "EACCES", "EPERM"]) {
      const health = new TranscriptWriterHealth();
      health.recordFailure("session", Object.assign(new Error(code), { code }), 0);
      expect(health.getState()?.code).toBe(
        process.platform === "win32" && ["EACCES", "EPERM"].includes(code) ? undefined : code,
      );
    }
  });

  it("requires sustained consecutive failures and clears only on recovery of the same path", () => {
    const health = new TranscriptWriterHealth();
    const error = Object.assign(new Error("busy"), { code: "EBUSY" });
    health.recordFailure("first", error, 0);
    health.recordFailure("first", error, 30_000);
    health.recordFailure("first", error, 59_999);
    expect(health.getState()).toBeNull();
    health.recordFailure("first", error, 60_000);
    expect(health.getState()).toEqual({ code: "EBUSY", filePath: "first" });
    health.markRecovered("second");
    expect(health.getState()).not.toBeNull();
    health.markRecovered("first");
    expect(health.getState()).toBeNull();
    health.recordFailure("first", error, 61_000);
    health.recordFailure("first", error, 361_000);
    health.recordFailure("first", error, 361_001);
    expect(health.getState()).toBeNull();
  });
});

describe("a session append the disk refuses", () => {
  it("keeps failed replies in records without advancing disk anchors, then rewinds a later input", async () => {
    const session = new Session("reply-anchors", root);
    await appendRecord(session, userRecord("first"));
    const head = session.chain.headUuid;
    const appendSpy = spyOn(fsPromises, "appendFile").mockImplementationOnce(async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    try {
      await appendRecord(session, {
        type: "assistant_message",
        ts: "2026-01-01T00:00:01Z",
        content: "live only",
      });
    } finally {
      appendSpy.mockRestore();
    }
    expect(session.records.at(-1)).toMatchObject({
      type: "assistant_message",
      content: "live only",
    });
    expect(session.chain.headUuid).toBe(head);
    const resumed = await loadSessionForResume(session.id, root);
    expect(JSON.stringify(resumed.records)).not.toContain("live only");
    const later = userRecord("later");
    await appendRecord(session, later);
    const path = sessionPathForCwd(root, session.id);
    const lines = (await Bun.file(path).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.at(-1).parentUuid).toBe(head);
    expect(
      await truncateRewoundTail(session, {
        anchorUuid: later.uuid!,
        preservedFromByte: Bun.file(path).size,
      }),
    ).toBe(true);
    expect(await Bun.file(path).text()).not.toContain("later");
    expect(session.transcriptWriterHealth.getState()).toBeNull();
  });
  it("keeps the write's own error when undoing it also fails", async () => {
    const session = new Session("append-refused", "/fixture-workspace");
    await appendRecord(session, userRecord("kept"));
    const path = sessionPathForCwd(session.storageCwd, session.id);
    chmodSync(path, 0o444);

    const failure = await failureOf(appendRecord(session, userRecord("refused")));

    const refusalCode = process.platform === "win32" ? "EPERM" : "EACCES";
    expect(errnoCode(failure)).toBe(refusalCode);
    expect(errorMessage(failure)).toStartWith(refusalCode);
    expect(errnoCode((failure as Error).cause)).toBe(refusalCode);
    expect(failure).toMatchObject({ path });
    expect(errnoCode((failure as { rollbackError?: unknown }).rollbackError)).toBe(refusalCode);
    expect(
      session.records.map((record) => record.type === "user_message" && record.content),
    ).toEqual(["kept"]);
  });

  it("names no rollback failure when the partial write was undone", async () => {
    const session = new Session("append-disk-full", "/fixture-workspace");
    const diskFull = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
    });
    const appendSpy = spyOn(fsPromises, "appendFile").mockImplementationOnce(async () => {
      throw diskFull;
    });
    try {
      const failure = await failureOf(appendRecord(session, userRecord("refused")));

      expect(errnoCode(failure)).toBe("ENOSPC");
      expect((failure as Error).cause).toBe(diskFull);
      expect((failure as { rollbackError?: unknown }).rollbackError).toBeUndefined();
    } finally {
      appendSpy.mockRestore();
    }
  });
});
