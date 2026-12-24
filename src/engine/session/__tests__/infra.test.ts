import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendRawLine, appendRecord, appendRecords } from "@/engine/session/append.ts";
import { agentTranscriptPathForCwd, sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSessionForResume } from "@/engine/session/reader.ts";
import type { UserMessageRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { revokeLastUnansweredUserMessage } from "@/engine/session/revoke.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  enqueueWrite,
  offsetIndexForAppend,
  pendingWriteChainCount,
  rawChainFor,
  recordAppendedLine,
  releaseForkChain,
  settleQueuedWrites,
} from "../infra.ts";

describe("enqueueWrite chain reclamation", () => {
  it("drops the chain entry once the tail write settles", async () => {
    const path = "/tmp/otherside-chain-reclaim/session.jsonl";
    const order: number[] = [];

    const first = enqueueWrite(path, async () => {
      order.push(1);
    });
    const second = enqueueWrite(path, async () => {
      order.push(2);
    });
    await Promise.all([first, second]);
    // The settle-hook runs a microtask after the tail resolves.
    await Promise.resolve();

    expect(order).toEqual([1, 2]);
    expect(pendingWriteChainCount()).toBe(0);

    let ran = false;
    await enqueueWrite(path, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it("keeps the entry while a newer write is still chained", async () => {
    const path = "/tmp/otherside-chain-live/session.jsonl";
    let releaseFirst: (() => void) | undefined;
    const first = enqueueWrite(
      path,
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = enqueueWrite(path, async () => {});

    expect(pendingWriteChainCount()).toBeGreaterThan(0);

    // The chained task factory only runs after the prior link's microtask.
    while (releaseFirst === undefined) await Promise.resolve();
    releaseFirst();
    await Promise.all([first, second]);
    await Promise.resolve();
    expect(pendingWriteChainCount()).toBe(0);
  });

  it("settles once every queued write has run, a failed one included", async () => {
    const written: string[] = [];
    const slow = async (name: string): Promise<void> => {
      await Bun.sleep(5);
      written.push(name);
    };
    const failed = enqueueWrite("/tmp/otherside-chain-settle/a.jsonl", async () => {
      throw new Error("disk full");
    });
    void enqueueWrite("/tmp/otherside-chain-settle/a.jsonl", () => slow("a"));
    void enqueueWrite("/tmp/otherside-chain-settle/b.jsonl", () => slow("b"));

    await settleQueuedWrites();

    expect(written.toSorted()).toEqual(["a", "b"]);
    await expect(failed).rejects.toThrow("disk full");
  });
});

describe("appendRecord persistence commit", () => {
  it("leaves pending metadata, records, and the chain untouched when persistence rejects", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "otherside-append-atomic-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    try {
      const session = new Session("append-atomic", "/append-atomic-cwd");
      session.chain.headUuid = "existing-head";
      session.pendingMeta = {
        type: "session_meta",
        ts: "2026-01-01T00:00:00.000Z",
        cwd: session.cwd,
      };
      session.records.push({
        type: "user_message",
        ts: "2026-01-01T00:00:01.000Z",
        uuid: "existing-record",
        content: "already persisted",
      });
      const path = sessionPathForCwd(session.storageCwd, session.id);
      mkdirSync(dirname(path), { recursive: true });
      mkdirSync(path);
      const record = {
        type: "user_message" as const,
        ts: "2026-01-01T00:00:02.000Z",
        content: "must not be accepted after a failed write",
      };
      const before = structuredClone({
        records: session.records,
        pendingMeta: session.pendingMeta,
        chainHead: session.chain.headUuid,
        record,
      });

      await expect(appendRecord(session, record)).rejects.toThrow();

      expect({
        records: session.records,
        pendingMeta: session.pendingMeta,
        chainHead: session.chain.headUuid,
        record,
      }).toEqual(before);
    } finally {
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(configDir);
    }
  });
});

describe("appendRecords atomic persistence", () => {
  for (const outcome of ["accepted", "rejected", "partial-write-failure"] as const) {
    it(`commits all records or rolls back the entire payload when ${outcome}`, async () => {
      const configDir = mkdtempSync(join(tmpdir(), "batch-atomic-"));
      const saved = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = configDir;
      const originalAppend = fsPromises.appendFile;
      const appendSpy = spyOn(fsPromises, "appendFile");
      try {
        const session = new Session(`batch-${outcome}`, "/fixture-workspace");
        const pendingMeta = {
          type: "session_meta" as const,
          ts: "2026-01-01T00:00:00.000Z",
          cwd: session.cwd,
        };
        session.pendingMeta = pendingMeta;
        const records: UserMessageRecord[] = ["first", "second", "third"].map((content) => ({
          type: "user_message",
          ts: "2026-01-01T00:00:01.000Z",
          content,
        }));
        const path = sessionPathForCwd(session.storageCwd, session.id);
        const index = await offsetIndexForAppend(path);
        let acceptances = 0;
        if (outcome === "partial-write-failure") {
          appendSpy.mockImplementationOnce(async (file, data, options) => {
            await originalAppend(file, String(data).slice(0, 40), options);
            throw new Error("fixture partial write failure");
          });
        }
        const pending = appendRecords(session, records, {
          accept: () => {
            acceptances += 1;
            return outcome === "accepted";
          },
        });
        if (outcome === "partial-write-failure")
          await expect(pending).rejects.toThrow("fixture partial write failure");
        else await pending;
        expect(appendSpy).toHaveBeenCalledTimes(1);
        appendSpy.mockRestore();
        expect(acceptances).toBe(outcome === "partial-write-failure" ? 0 : 1);
        if (outcome === "accepted") {
          expect(session.records).toEqual([pendingMeta, ...records]);
          expect(session.pendingMeta).toBeNull();
          expect(records.every((record) => typeof record.uuid === "string")).toBe(true);
          expect(session.chain.headUuid).toBe(records[2]?.uuid ?? null);
          expect(index.byUuid.size).toBe(3);
          const loaded = await loadSessionForResume(session.id, session.cwd);
          expect(
            loaded.records
              .filter((record) => record.type === "user_message")
              .map((record) => record.content),
          ).toEqual(["first", "second", "third"]);
        } else {
          expect(session.records).toEqual([]);
          expect(session.pendingMeta).toBe(pendingMeta);
          expect(session.chain.headUuid).toBeNull();
          expect(records.every((record) => record.uuid === undefined)).toBe(true);
          expect(index.byUuid.size).toBe(0);
          expect(await fsPromises.readFile(path, "utf8")).toBe("");
          await appendRecords(session, records);
          expect(session.records).toEqual([pendingMeta, ...records]);
        }
      } finally {
        appendSpy.mockRestore();
        if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = saved;
        removeScratch(configDir);
      }
    });
  }
});

describe("submission revocation persistence", () => {
  it("preserves unmaterialized UTF-8 lines and a concurrent successor while removing an identified batch", async () => {
    const root = mkdtempSync(join(tmpdir(), "revoke-partial-view-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("revoke-partial-view", "/fixture-workspace");
      await appendRecord(session, {
        type: "user_message",
        ts: "2026-01-01T00:00:00Z",
        content: "seed",
      });
      const seed = session.chain.headUuid;
      const path = sessionPathForCwd(session.storageCwd, session.id);
      const original = await fsPromises.readFile(path, "utf8");
      const prefix = '{"type":"opaque","content":"';
      const padding = "x".repeat(4 * 1024 * 1024 - Buffer.byteLength(original + prefix) - 1);
      const opaqueLine = prefix + padding + '漢字"}';
      await appendRawLine(path, opaqueLine);
      const records: UserMessageRecord[] = ["first", "second", "third"].map((content) => ({
        type: "user_message",
        ts: "2026-01-01T00:00:01Z",
        content,
        queueId: content,
        submissionId: "batch-input",
      }));
      await appendRecords(session, records);
      session.messages.push({
        role: "user",
        id: "batch-input",
        content: [{ type: "text", text: "first" }],
      });
      session.recordsArePartial = true;
      expect(revokeLastUnansweredUserMessage(session, "batch-input")).toBe(true);
      const successor: UserMessageRecord = {
        type: "user_message",
        ts: "2026-01-01T00:00:02Z",
        content: "successor",
        submissionId: "later-input",
      };
      await appendRecord(session, successor);
      const text = await fsPromises.readFile(path, "utf8");
      expect(text.startsWith(original + opaqueLine + "\n")).toBe(true);
      const lastLine = JSON.parse(text.trim().split("\n").at(-1) ?? "{}");
      expect(lastLine.parentUuid).toBe(seed);
      expect(lastLine.uuid).toBe(successor.uuid);
      expect(session.chain.headUuid).toBe(successor.uuid ?? null);
      const index = await offsetIndexForAppend(path);
      expect(index.byUuid.size).toBe(2);
      expect(index.fileSize).toBe(Buffer.byteLength(text));
      expect(session.messages).toEqual([]);
      const loaded = await loadSessionForResume(session.id, session.cwd);
      expect(
        loaded.records
          .filter((record) => record.type === "user_message")
          .map((record) => record.content),
      ).toEqual(["seed", "successor"]);
      expect(
        loaded.records
          .filter((record) => record.type === "injection_dequeued")
          .map((record) => record.queueId),
      ).toEqual(["first", "second", "third"]);
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
});

describe("releaseForkChain", () => {
  it("drops the raw fork chain", () => {
    const sessionId = "session-release-raw";
    const agentId = "fork-release-raw";
    const cwd = "/tmp/otherside-release-raw";
    const before = rawChainFor(`${sessionId}/${agentId}`);

    releaseForkChain(sessionId, agentId, cwd);

    expect(rawChainFor(`${sessionId}/${agentId}`)).not.toBe(before);
  });

  it("drops queued writes for the fork transcript path", async () => {
    const sessionId = "session-release-write";
    const agentId = "fork-release-write";
    const cwd = "/tmp/otherside-release-write";
    const path = agentTranscriptPathForCwd(cwd, sessionId, agentId);
    let releaseFirstWrite!: () => void;
    let secondWriteRan = false;

    const firstWrite = enqueueWrite(
      path,
      () =>
        new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        }),
    );

    releaseForkChain(sessionId, agentId, cwd);

    const secondWrite = enqueueWrite(path, async () => {
      secondWriteRan = true;
    });
    await secondWrite;

    expect(secondWriteRan).toBe(true);

    releaseFirstWrite();
    await firstWrite;
    releaseForkChain(sessionId, agentId, cwd);
  });

  it("invalidates the fork transcript offset index", async () => {
    const sessionId = "session-release-offset";
    const agentId = "fork-release-offset";
    const cwd = "/tmp/otherside-release-offset";
    const path = agentTranscriptPathForCwd(cwd, sessionId, agentId);

    const index = await offsetIndexForAppend(path);
    recordAppendedLine(index, "uuid-1", 100);
    expect(index.byUuid.has("uuid-1")).toBe(true);
    // Same cached instance until invalidated.
    expect(await offsetIndexForAppend(path)).toBe(index);

    releaseForkChain(sessionId, agentId, cwd);

    const fresh = await offsetIndexForAppend(path);
    expect(fresh).not.toBe(index);
    expect(fresh.byUuid.size).toBe(0);
  });
});
