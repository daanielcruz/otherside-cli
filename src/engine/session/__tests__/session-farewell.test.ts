import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finalizeSession, sessionFarewell } from "@/engine/session/finalize.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/index.ts";
import { appendCustomTitleToPath } from "@/engine/session/title/store.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime";

const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-farewell-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  restoreEnvVar("OTHERSIDE_CONFIG_DIR", savedConfigDir);
  removeScratch(root);
});

const PROMPT_LINE = JSON.stringify({ type: "user_message", content: "hello", ts: 1 });

function sessionWith(id: string, lines: readonly string[]): { session: Session; path: string } {
  const session = new Session(id, join(root, "work"));
  const path = sessionPathForCwd(session.storageCwd, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  return { session, path };
}

function farewellOf(session: Session): string | null {
  const text = sessionFarewell(session);
  return text === null ? null : stripAnsi(text);
}

describe("sessionFarewell", () => {
  test("names a recorded session by its id with no messages in memory", () => {
    const { session } = sessionWith("farewell-id", [PROMPT_LINE]);
    expect(session.records).toEqual([]);
    expect(farewellOf(session)).toBe(
      "\nResume this session with:\notherside --resume farewell-id\n",
    );
  });

  test("names it by the title the user gave, however far back that line is", async () => {
    const { session, path } = sessionWith("farewell-title", [
      PROMPT_LINE,
      JSON.stringify({ type: "filler", text: "x".repeat(100_000) }),
    ]);
    await appendCustomTitleToPath(path, session.id, "ship it");
    expect(farewellOf(session)).toContain('--resume "ship it"');
    appendFileSync(path, `${JSON.stringify({ type: "filler", text: "x".repeat(100_000) })}\n`);
    expect(farewellOf(session)).toContain('--resume "ship it"');
  });

  test("offers nothing for a session that never held a conversation", async () => {
    const { session } = sessionWith("farewell-empty", ['{"type":"session_meta"}']);
    expect(farewellOf(session)).toBeNull();
    expect(farewellOf(new Session("farewell-unwritten", join(root, "work")))).toBeNull();
    await finalizeSession(session);
  });
});
