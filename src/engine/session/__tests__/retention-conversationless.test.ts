import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastClientLine } from "@/engine/session/last-client.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { runRetentionCleanup } from "@/engine/session/retention.ts";
import { customTitleLine } from "@/engine/session/title/store.ts";
import { updateSetting } from "@/kernel/config/update-setting.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-03-01T12:00:00.000Z");
const ts = "2027-01-02T03:04:05.000Z";
let root: string;
let cwd: string;
const saved = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  sessionsDir: process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-retention-conversationless-"));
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

const settings: SessionRecord = { type: "session_meta", ts, cwd: "", provider: "xai", model: "m" };
const question: SessionRecord = { type: "user_message", ts, content: "Fixture question" };

/** Stores a session file last written `ageMs` before the sweep runs. */
function storeSession(id: string, lines: (SessionRecord | string)[], ageMs: number): string {
  const chain = new SessionChain();
  const text = lines
    .map((line) =>
      typeof line === "string" ? line : serializeRecord(line, chain, { sessionId: id, cwd }),
    )
    .join("\n");
  const path = sessionPathForCwd(cwd, id);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${text}\n`);
  const seconds = (NOW - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
  return path;
}

/** An agent log in the folder beside a session file, both last written `ageMs` ago. */
function storeBeside(sessionPath: string, id: string, ageMs: number): string {
  const folder = join(sessionPath, "..", id, "subagents");
  mkdirSync(folder, { recursive: true });
  const log = join(folder, "agent-fixture.jsonl");
  writeFileSync(log, "{}\n");
  const seconds = (NOW - ageMs) / 1000;
  for (const target of [log, folder, join(folder, "..")]) utimesSync(target, seconds, seconds);
  return log;
}

function settingsOnly(id: string): (SessionRecord | string)[] {
  return [settings, lastClientLine(id, { client: "terminal", clientName: null })];
}

describe("retention in a stored project", () => {
  test("keeps every conversation file, however old and whatever it holds", async () => {
    const empty = "00000000-0000-4000-8000-000000000001";
    const conversation = "00000000-0000-4000-8000-000000000003";
    const named = "00000000-0000-4000-8000-000000000004";
    const kept = [
      storeSession(empty, settingsOnly(empty), 400 * DAY_MS),
      storeSession(conversation, [settings, question], 400 * DAY_MS),
      storeSession(named, [settings, customTitleLine(named, "Named")], 400 * DAY_MS),
    ];

    await runRetentionCleanup(NOW);

    expect(kept.map(existsSync)).toEqual([true, true, true]);
  });

  test("removes the folder beside a conversation not written for the whole period", async () => {
    const id = "00000000-0000-4000-8000-000000000005";
    const path = storeSession(id, [settings, question], 40 * DAY_MS);
    const log = storeBeside(path, id, 40 * DAY_MS);

    await runRetentionCleanup(NOW);

    expect(existsSync(path)).toBe(true);
    expect(existsSync(log)).toBe(false);
  });

  test("removes nothing when the period is set to 0", async () => {
    await updateSetting("cleanupPeriodDays", 0);
    const id = "00000000-0000-4000-8000-00000000000a";
    const log = storeBeside(storeSession(id, [settings, question], 40 * DAY_MS), id, 40 * DAY_MS);

    await runRetentionCleanup(NOW);

    expect(existsSync(log)).toBe(true);
  });

  test("keeps an old folder while its conversation is still being written", async () => {
    const id = "00000000-0000-4000-8000-000000000006";
    const path = storeSession(id, [settings, question], DAY_MS);
    const notices = join(path, "..", id, "queued-notifications.jsonl");
    mkdirSync(join(notices, ".."), { recursive: true });
    writeFileSync(notices, "{}\n");
    const seconds = (NOW - 40 * DAY_MS) / 1000;
    utimesSync(notices, seconds, seconds);

    await runRetentionCleanup(NOW);

    expect(existsSync(notices)).toBe(true);
  });
});

describe("retention in the temporary store", () => {
  test("removes a session of a tool's own working folder once it is old or holds no turn", async () => {
    cwd = join(root, "otherside-finalize-fixture");
    const empty = "00000000-0000-4000-8000-000000000007";
    const old = "00000000-0000-4000-8000-000000000008";
    const fresh = "00000000-0000-4000-8000-000000000009";
    const emptyPath = storeSession(empty, settingsOnly(empty), 2 * DAY_MS);
    const oldPath = storeSession(old, [settings, question], 40 * DAY_MS);
    const freshPath = storeSession(fresh, [settings, question], 2 * DAY_MS);

    await runRetentionCleanup(NOW);

    expect([emptyPath, oldPath, freshPath].map(existsSync)).toEqual([false, false, true]);
  });
});
