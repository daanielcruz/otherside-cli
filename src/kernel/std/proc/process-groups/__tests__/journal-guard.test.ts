import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assertDisposableJournalDirectory } from "@/kernel/std/proc/process-groups/journal.ts";

test("a test run refuses a journal directory in the real home", () => {
  expect(() =>
    assertDisposableJournalDirectory(join(homedir(), ".otherside", "process-groups")),
  ).toThrow("Test process journals must");
  expect(() =>
    assertDisposableJournalDirectory(join(tmpdir(), "suite", "process-groups")),
  ).not.toThrow();
});

test("the suite runs every test with its config directory inside the temporary directory", () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(() =>
    assertDisposableJournalDirectory(
      join(process.env.OTHERSIDE_CONFIG_DIR ?? homedir(), "process-groups"),
    ),
  ).not.toThrow();
});
