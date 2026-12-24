import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { DEFAULT_CLEANUP_DAYS, runRetentionCleanup } from "@/engine/session/retention.ts";
import { updateSetting } from "@/kernel/config/update-setting.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-03-01T12:00:00.000Z");
const EXPIRED_MS = (DEFAULT_CLEANUP_DAYS + 1) * DAY_MS;
const KEPT_MS = (DEFAULT_CLEANUP_DAYS - 1) * DAY_MS;
const SESSION_ID = "00000000-0000-4000-8000-0000000000a1";
const CONVERSATION = '{"type":"user","message":{"role":"user","content":"Fixture question"}}\n';
let root: string;
let cwd: string;
const saved = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  sessionsDir: process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-retention-side-transcripts-"));
  cwd = join(root, "workspace");
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
  mkdirSync(join(root, "config"), { recursive: true });
});

afterEach(() => {
  restoreEnv("OTHERSIDE_CONFIG_DIR", saved.configDir);
  restoreEnv("OTHERSIDE_EPHEMERAL_SESSIONS_DIR", saved.sessionsDir);
  removeScratch(root);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function writtenAgo(path: string, ageMs: number): string {
  mkdirSync(join(path, ".."), { recursive: true });
  if (!existsSync(path)) writeFileSync(path, "{}\n");
  const seconds = (NOW - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
  return path;
}

/** A conversation file written a day ago, so only what sits beside it can expire. */
function storeConversation(id = SESSION_ID): string {
  const path = sessionPathForCwd(cwd, id);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, CONVERSATION);
  return writtenAgo(path, DAY_MS);
}

function subagentFile(name: string, ageMs: number, id = SESSION_ID): string {
  return writtenAgo(join(sessionPathForCwd(cwd, id), "..", id, "subagents", name), ageMs);
}

function holdSession(id: string): void {
  const registry = join(root, "config", "session-registry");
  mkdirSync(registry, { recursive: true });
  writeFileSync(
    join(registry, `${id}.json`),
    JSON.stringify({
      sessionId: id,
      cwd,
      pid: process.pid,
      processStartedAt: Date.now() - process.uptime() * 1000,
      status: "idle",
      startedAt: NOW,
      updatedAt: NOW,
    }),
  );
}

describe("side transcript retention", () => {
  test("removes a subagent's transcript and sidecar once neither was written for the period", async () => {
    storeConversation();
    const transcript = subagentFile("agent-aexpired.jsonl", EXPIRED_MS);
    const spec = subagentFile("agent-aexpired.spec.json", EXPIRED_MS);

    await runRetentionCleanup(NOW);

    expect([transcript, spec].map(existsSync)).toEqual([false, false]);
  });

  test("keeps a subagent's transcript written within the period", async () => {
    storeConversation();
    const transcript = subagentFile("agent-arecent.jsonl", KEPT_MS);

    await runRetentionCleanup(NOW);

    expect(existsSync(transcript)).toBe(true);
  });

  test("keeps an old transcript whose sidecar was written within the period", async () => {
    storeConversation();
    const transcript = subagentFile("agent-amixed.jsonl", EXPIRED_MS);
    const spec = subagentFile("agent-amixed.spec.json", KEPT_MS);

    await runRetentionCleanup(NOW);

    expect([transcript, spec].map(existsSync)).toEqual([true, true]);
  });

  test("removes a workflow run once nothing in it was written for the period", async () => {
    storeConversation();
    const expired = subagentFile(join("workflows", "run-old", "journal.jsonl"), EXPIRED_MS);
    const kept = subagentFile(join("workflows", "run-new", "journal.jsonl"), KEPT_MS);
    subagentFile(join("workflows", "run-new", "agent-x.jsonl"), EXPIRED_MS);

    await runRetentionCleanup(NOW);

    expect([expired, kept].map(existsSync)).toEqual([false, true]);
  });

  test("leaves the conversation file as it was", async () => {
    const conversation = storeConversation();
    subagentFile("agent-aexpired.jsonl", EXPIRED_MS);

    await runRetentionCleanup(NOW);

    expect(readFileSync(conversation, "utf8")).toBe(CONVERSATION);
  });

  test("keeps every transcript of a session a running process holds", async () => {
    storeConversation();
    holdSession(SESSION_ID);
    const transcript = subagentFile("agent-aexpired.jsonl", EXPIRED_MS);

    await runRetentionCleanup(NOW);

    expect(existsSync(transcript)).toBe(true);
  });

  test("removes expired transcripts in the temporary store too", async () => {
    cwd = join(root, "otherside-finalize-fixture");
    const conversation = storeConversation();
    const expired = subagentFile("agent-aexpired.jsonl", EXPIRED_MS);
    const recent = subagentFile("agent-arecent.jsonl", KEPT_MS);
    writtenAgo(join(conversation, "..", SESSION_ID), DAY_MS);

    await runRetentionCleanup(NOW);

    expect([expired, recent].map(existsSync)).toEqual([false, true]);
  });
});

describe("side transcript retention follows the user's period", () => {
  test("keeps a transcript younger than a longer period the user set", async () => {
    await updateSetting("cleanupPeriodDays", 60);
    storeConversation();
    const kept = subagentFile("agent-akept.jsonl", 59 * DAY_MS);
    const expired = subagentFile("agent-aexpired.jsonl", 61 * DAY_MS);

    await runRetentionCleanup(NOW);

    expect([kept, expired].map(existsSync)).toEqual([true, false]);
  });

  test("removes nothing when the period is set to 0", async () => {
    await updateSetting("cleanupPeriodDays", 0);
    storeConversation();
    const transcript = subagentFile("agent-aexpired.jsonl", 400 * DAY_MS);

    await runRetentionCleanup(NOW);

    expect(existsSync(transcript)).toBe(true);
  });
});
