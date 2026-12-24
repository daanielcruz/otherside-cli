import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { markImported } from "@/engine/import/__tests__/ledger-fixture.ts";
import { importedSessionMarks, readLedger } from "@/engine/import/ledger.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { copySession } from "@/engine/session/copy.ts";
import { deleteSession } from "@/engine/session/delete.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSession } from "@/engine/session/reader.ts";
import { Session } from "@/engine/session/record/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const ts = "2027-01-02T03:04:05.000Z";
const usage = {
  input_tokens: 10,
  output_tokens: 2,
  thought_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  request_count: 1,
};
const request = { client: "terminal", clientName: null } as const;
const repo = resolve(import.meta.dir, "../../../..");
let root: string;
let project: string;
const saved = process.env.OTHERSIDE_CONFIG_DIR;
const holders: ReturnType<typeof Bun.spawn>[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "imported-session-"));
  project = join(root, "project");
  mkdirSync(project, { recursive: true });
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill();
    await holder.exited;
  }
  if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = saved;
  removeScratch(root);
});

async function storedSession(): Promise<Session> {
  const session = new Session(crypto.randomUUID(), project);
  await appendRecord(session, { type: "user_message", ts, content: "Fixture question" });
  await appendRecord(session, {
    type: "assistant_message",
    ts,
    content: "Fixture answer",
    route: { provider: "xai", model: "acp-test-model" },
    usage,
  });
  return session;
}

async function holdElsewhere(id: string): Promise<void> {
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "session-holder-fixture.ts"), id],
    { cwd: repo, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env },
  );
  holders.push(holder);
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  if (new TextDecoder().decode(value).trim() !== "claimed") throw new Error("Holder refused");
}

describe("continuing in a copy", () => {
  test("marks the responses a native copy carries, so usage counts them once", async () => {
    const source = await storedSession();

    const copy = await copySession(source.id);

    const answer = (await loadSession(copy)).find((record) => record.type === "assistant_message");
    expect(answer).toMatchObject({ carried: true, usage });
  });

  test("continues an imported session the way the import does, even while it is held", async () => {
    const source = await storedSession();
    markImported(project, [source.id]);
    await holdElsewhere(source.id);
    const before = readFileSync(sessionPathForCwd(project, source.id), "utf8");

    const copy = await copySession(source.id);

    expect(readFileSync(sessionPathForCwd(project, source.id), "utf8")).toBe(before);
    expect(readLedger(project)?.continuations).toMatchObject([
      { sourceId: source.id, sessionId: copy },
    ]);
    const answer = (await loadSession(copy)).find((record) => record.type === "assistant_message");
    expect(answer).not.toHaveProperty("usage");
    expect(await copySession(source.id)).toBe(copy);
  });
});

describe("deleting an imported session", () => {
  test("removes its files and its ledger entry, and keeps the other imports", async () => {
    const doomed = await storedSession();
    const kept = await storedSession();
    markImported(project, [doomed.id, kept.id]);

    expect((await deleteSession({ sessionId: doomed.id, ...request })).deleted).toBe(true);

    expect(readLedger(project)?.items.map((item) => item.sourceId)).toEqual([kept.id]);
    expect(importedSessionMarks().has(doomed.id)).toBe(false);
    expect(importedSessionMarks().has(kept.id)).toBe(true);
  });

  test("drops the ledger's record of a continued copy that is deleted", async () => {
    const source = await storedSession();
    markImported(project, [source.id]);
    const copy = await copySession(source.id);

    await deleteSession({ sessionId: copy, ...request });

    expect(readLedger(project)?.continuations).toEqual([]);
    expect(readLedger(project)?.items.map((item) => item.sourceId)).toEqual([source.id]);
  });

  test("is refused while another process holds it, keeping files and ledger", async () => {
    const held = await storedSession();
    markImported(project, [held.id]);
    await holdElsewhere(held.id);

    expect((await deleteSession({ sessionId: held.id, ...request })).deleted).toBe(false);

    expect(readLedger(project)?.items.map((item) => item.sourceId)).toEqual([held.id]);
    expect(readFileSync(sessionPathForCwd(project, held.id), "utf8")).toContain("Fixture answer");
  });
});
