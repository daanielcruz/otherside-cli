import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord } from "@/engine/session/append.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { revokeLastUnansweredUserMessage } from "@/engine/session/revoke.ts";
import { rewriteSession } from "@/engine/session/rewrite.ts";
import * as secureFiles from "@/kernel/std/fs/secure-fs.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let root: string;
let savedConfig: string | undefined;
const ts = "2026-01-01T00:00:00.000Z";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rewrite-order-"));
  savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});
afterEach(() => {
  if (savedConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfig;
  removeScratch(root);
});
async function nextTask(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

for (const caller of ["rewrite", "revoke"])
  test(`${caller} reads records after earlier queued appends commit`, async () => {
    const session = new Session(crypto.randomUUID(), root);
    await appendRecord(session, { type: "user_message", ts, content: "surviving" });
    await appendRecord(session, { type: "user_message", ts, content: "revocable" });
    const last = session.records.at(-1);
    if (!last || last.type !== "user_message") throw new Error("Missing prompt");
    if (caller === "revoke") {
      delete last.uuid;
      session.messages.push({ role: "user", content: [{ type: "text", text: "revocable" }] });
    }
    const path = sessionPathForCwd(root, session.id);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = enqueueWrite(path, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const uuid = crypto.randomUUID();
    const appended = appendRecord(session, {
      type: "attachment",
      ts,
      uuid,
      attachment: { type: "fixture", text: "completion before rewrite" },
    });
    await nextTask();
    let rewrite: Promise<void> | undefined;
    if (caller === "rewrite") rewrite = rewriteSession(session);
    else expect(revokeLastUnansweredUserMessage(session)).toBe(true);
    await nextTask();
    release.resolve();
    await Promise.all([held, appended, rewrite]);
    await enqueueWrite(path, async () => {});
    expect(session.records.some((record) => "uuid" in record && record.uuid === uuid)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain(uuid);
    const loaded = await loadSessionForResume(session.id, root);
    expect(loaded.chainHead).toBe(uuid);
    expect(loaded.records.some((record) => "uuid" in record && record.uuid === uuid)).toBe(true);
    if (caller === "revoke") expect(readFileSync(path, "utf8")).not.toContain("revocable");
    const rows = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line): { uuid?: string; parentUuid?: string | null } => JSON.parse(line));
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.parentUuid) expect(seen.has(row.parentUuid)).toBe(true);
      if (row.uuid) seen.add(row.uuid);
    }
  });

test("a queued rewrite publishes neither chain nor image ledger before its atomic write", async () => {
  const session = new Session(crypto.randomUUID(), root);
  await appendRecord(session, { type: "user_message", ts, content: "on disk" });
  const head = session.chain.headUuid;
  const ledger = session.preservedImageLedger;
  const path = sessionPathForCwd(root, session.id);
  const bytes = readFileSync(path, "utf8");
  session.pushRecord({
    type: "compaction_mark",
    uuid: crypto.randomUUID(),
    ts,
    summary_ref: "summary",
    trigger: "manual",
    preservedImages: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
    ],
  });
  const release = Promise.withResolvers<void>();
  const held = enqueueWrite(path, async () => release.promise);
  const failure = spyOn(secureFiles, "atomicWriteFileSync").mockImplementation(() => {
    throw new Error("fixture atomic rewrite failure");
  });
  const rewritten = rewriteSession(session);
  const before = session.chain.headUuid;
  release.resolve();
  try {
    await expect(rewritten).rejects.toThrow("fixture atomic rewrite failure");
    await held;
  } finally {
    failure.mockRestore();
  }
  expect(before).toBe(head);
  expect(session.chain.headUuid).toBe(head);
  expect(session.preservedImageLedger).toBe(ledger);
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

test("a rewrite rechecks a reduced view when its queue slot starts", async () => {
  const session = new Session(crypto.randomUUID(), root);
  await appendRecord(session, { type: "user_message", ts, content: "on disk" });
  const path = sessionPathForCwd(root, session.id);
  const bytes = readFileSync(path, "utf8");
  const head = session.chain.headUuid;
  const release = Promise.withResolvers<void>();
  const held = enqueueWrite(path, async () => release.promise);
  const first = session.records[0];
  if (first?.type === "user_message") first.content = "must not replace a reduced view";
  const rewritten = rewriteSession(session);
  session.recordsArePartial = true;
  session.records.length = 0;
  release.resolve();
  await Promise.all([held, rewritten]);
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(session.chain.headUuid).toBe(head);
});
