import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "@/kernel/std/fs/file-lock.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  appendPromptHistory,
  clearPendingPromptHistory,
  loadPromptHistoryAllProjects,
  loadPromptHistoryForCwd,
  MAX_PROMPT_HISTORY_ITEMS,
  MAX_PROMPT_SEARCH_ITEMS,
  promptHistoryPath,
} from "../prompt-history.ts";

const CWD = "/tmp/test-project-a";
const OTHER_CWD = "/tmp/test-project-b";

let isolatedEnv: IsolatedTestEnv | undefined;

function writeHistory(entries: Array<{ display: string; project: string }>): void {
  const lines = entries.map((e) =>
    JSON.stringify({
      display: e.display,
      timestamp: 1700000000000,
      project: e.project,
      sessionId: "test-session",
    }),
  );
  writeFileSync(promptHistoryPath(), `${lines.join("\n")}\n`);
}

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "prompt-history-"));
  isolatedEnv = isolateTestEnv({ root: directory, configDir: directory, remoteHomeDir: directory });
});

afterEach(() => {
  clearPendingPromptHistory();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(directory);
});

test("retains queued prompts in order while another writer owns the history lock", async () => {
  const entry = { cwd: CWD, sessionId: "fixture" };
  await withFileLock(promptHistoryPath(), async () => {
    await appendPromptHistory({ ...entry, display: "first" });
    await Bun.sleep(150);
    await appendPromptHistory({ ...entry, display: "second" });
    expect(loadPromptHistoryAllProjects()).toEqual([]);
  });
  const deadline = performance.now() + 2000;
  while (loadPromptHistoryAllProjects().length < 2 && performance.now() < deadline) {
    await Bun.sleep(10);
  }
  expect(loadPromptHistoryAllProjects()).toEqual(["first", "second"]);
});

describe("loadPromptHistoryForCwd", () => {
  test("missing file returns empty array", () => {
    expect(loadPromptHistoryForCwd(CWD)).toEqual([]);
  });

  test("returns only entries for the current cwd", () => {
    writeHistory([
      { display: "a-one", project: CWD },
      { display: "b-one", project: OTHER_CWD },
      { display: "a-two", project: CWD },
      { display: "b-two", project: OTHER_CWD },
    ]);
    expect(loadPromptHistoryForCwd(CWD)).toEqual(["a-one", "a-two"]);
  });

  test("preserves chronological order (oldest first)", () => {
    writeHistory([
      { display: "first", project: CWD },
      { display: "second", project: CWD },
      { display: "third", project: CWD },
    ]);
    expect(loadPromptHistoryForCwd(CWD)).toEqual(["first", "second", "third"]);
  });

  test("caps at MAX_PROMPT_HISTORY_ITEMS via early-stop on reverse scan", () => {
    const total = MAX_PROMPT_HISTORY_ITEMS + 25;
    const entries = Array.from({ length: total }, (_, i) => ({
      display: `entry-${i}`,
      project: CWD,
    }));
    writeHistory(entries);
    const loaded = loadPromptHistoryForCwd(CWD);
    expect(loaded.length).toBe(MAX_PROMPT_HISTORY_ITEMS);
    expect(loaded[0]).toBe(`entry-${total - MAX_PROMPT_HISTORY_ITEMS}`);
    expect(loaded[loaded.length - 1]).toBe(`entry-${total - 1}`);
  });

  test("ignores corrupt JSON lines without crashing", () => {
    const path = promptHistoryPath();
    const valid = JSON.stringify({
      display: "valid",
      timestamp: 1700000000000,
      project: CWD,
      sessionId: "s",
    });
    writeFileSync(path, `${valid}\nthis is not json\n${valid}\n`);
    expect(loadPromptHistoryForCwd(CWD)).toEqual(["valid", "valid"]);
  });

  test("works without trailing newline", () => {
    const path = promptHistoryPath();
    const a = JSON.stringify({
      display: "no-trailing-newline",
      timestamp: 1700000000000,
      project: CWD,
    });
    writeFileSync(path, a);
    expect(loadPromptHistoryForCwd(CWD)).toEqual(["no-trailing-newline"]);
  });

  test("filters out entries missing required fields", () => {
    const path = promptHistoryPath();
    const valid = JSON.stringify({
      display: "ok",
      timestamp: 1700000000000,
      project: CWD,
    });
    const missingDisplay = JSON.stringify({ timestamp: 1700000000000, project: CWD });
    const missingProject = JSON.stringify({ display: "x", timestamp: 1700000000000 });
    const missingTimestamp = JSON.stringify({ display: "y", project: CWD });
    writeFileSync(path, `${valid}\n${missingDisplay}\n${missingProject}\n${missingTimestamp}\n`);
    expect(loadPromptHistoryForCwd(CWD)).toEqual(["ok"]);
  });
});

describe("loadPromptHistoryAllProjects", () => {
  test("missing file returns empty array", () => {
    expect(loadPromptHistoryAllProjects()).toEqual([]);
  });

  test("keeps every project's entries, oldest first", () => {
    writeHistory([
      { display: "a-one", project: CWD },
      { display: "b-one", project: OTHER_CWD },
      { display: "a-two", project: CWD },
    ]);
    expect(loadPromptHistoryAllProjects()).toEqual(["a-one", "b-one", "a-two"]);
  });

  test("reaches further back than the per-project walk", () => {
    const entries = Array.from({ length: MAX_PROMPT_HISTORY_ITEMS + 20 }, (_, i) => ({
      display: `entry-${i}`,
      project: OTHER_CWD,
    }));
    writeHistory(entries);

    // The walk sees none of these — they belong to another project.
    expect(loadPromptHistoryForCwd(CWD)).toEqual([]);
    expect(loadPromptHistoryAllProjects()).toHaveLength(entries.length);
  });

  test("stops at the search window", () => {
    const entries = Array.from({ length: MAX_PROMPT_SEARCH_ITEMS + 5 }, (_, i) => ({
      display: `entry-${i}`,
      project: CWD,
    }));
    writeHistory(entries);

    const loaded = loadPromptHistoryAllProjects();
    expect(loaded).toHaveLength(MAX_PROMPT_SEARCH_ITEMS);
    // The window keeps the newest end of the store.
    expect(loaded.at(-1)).toBe(`entry-${entries.length - 1}`);
  });
});
