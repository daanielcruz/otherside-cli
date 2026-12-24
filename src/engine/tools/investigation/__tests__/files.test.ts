import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "@/engine/tools/investigation/git.ts";
import { LineMatcher } from "@/engine/tools/investigation/line-matcher.ts";
import { listFiles } from "@/engine/tools/investigation/list-files.ts";
import { readFile } from "@/engine/tools/investigation/read-file.ts";
import { InvestigationScope, ToolRefusal } from "@/engine/tools/investigation/scope.ts";
import { searchContents } from "@/engine/tools/investigation/search-contents.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const base = mkdtempSync(join(tmpdir(), "otherside-investigation-files-"));
const root = join(base, "checkout");
const outside = join(base, "outside");
mkdirSync(join(root, "src/nested"), { recursive: true });
mkdirSync(join(root, ".git"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(root, "src/main.ts"), "first\nsecond\nthird\n");
writeFileSync(join(root, "src/nested/deep.ts"), "deep\n");
writeFileSync(join(root, ".git/config"), "[core]\n");
writeFileSync(join(outside, "secret.txt"), "outside secret\n");
writeFileSync(join(root, ".git/secret"), "metadata secret\n");
writeFileSync(join(root, "src/nested/blob.bin"), "secret\u0000binary\n");
symlinkSync(join(outside, "secret.txt"), join(root, "leak.txt"));
symlinkSync(outside, join(root, "leak-dir"));
symlinkSync(join(root, ".git"), join(root, "metadata"));
symlinkSync(join(root, "src/main.ts"), join(root, "alias.ts"));

const scope = new InvestigationScope(root);
const context = { scope, git: new GitRepository(scope), signal: new AbortController().signal };

afterAll(() => removeScratch(base));

async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ToolRefusal) return error.message;
    throw error;
  }
  throw new Error("Expected the tool to refuse");
}

const ESCAPES = [
  { name: "a link whose target leaves the directory", path: "leak.txt" },
  { name: "a parent path", path: "../outside/secret.txt" },
  { name: "an absolute path outside", path: join(outside, "secret.txt") },
];

describe("ReadFile", () => {
  test("reads a line range of a file inside the directory", async () => {
    expect(await readFile.run({ path: "src/main.ts", offset: 2, limit: 1 }, context)).toBe(
      "2\tsecond\n(lines 2-2 of 3; read on with offset 3)",
    );
  });

  test("follows a link that stays inside the directory", async () => {
    expect(await readFile.run({ path: "alias.ts" }, context)).toBe("1\tfirst\n2\tsecond\n3\tthird");
  });

  test.each(ESCAPES)("refuses $name", async ({ path }) => {
    expect(await refusal(readFile.run({ path }, context))).toContain("outside");
  });

  test.each([
    ".git/config",
    "metadata/config",
    "src/../.git/config",
  ])("refuses repository metadata at %s", async (path) => {
    expect(await refusal(readFile.run({ path }, context))).toContain("repository metadata");
  });
});

describe("ListFiles", () => {
  test("lists a directory with links shown and never followed", async () => {
    expect((await listFiles.run({}, context)).split("\n")).toEqual([
      "alias.ts -> src/main.ts",
      "leak-dir -> (outside the investigated directory)",
      "leak.txt -> (outside the investigated directory)",
      "metadata -> (outside the investigated directory)",
      "src/",
    ]);
  });

  test("finds files by glob without entering links or repository metadata", async () => {
    expect((await listFiles.run({ pattern: "**/*" }, context)).split("\n")).toEqual([
      "alias.ts -> src/main.ts",
      "leak-dir -> (outside the investigated directory)",
      "leak.txt -> (outside the investigated directory)",
      "metadata -> (outside the investigated directory)",
      "src/main.ts",
      "src/nested/blob.bin",
      "src/nested/deep.ts",
    ]);
    expect(await listFiles.run({ path: "src", pattern: "nested/*.ts" }, context)).toBe(
      "src/nested/deep.ts",
    );
  });

  test.each([
    { name: "a link whose target leaves the directory", path: "leak-dir" },
    { name: "a parent path", path: "../outside" },
    { name: "an absolute path outside", path: outside },
  ])("refuses to list $name", async ({ path }) => {
    expect(await refusal(listFiles.run({ path }, context))).toContain("outside");
  });

  test("refuses to list repository metadata", async () => {
    expect(await refusal(listFiles.run({ path: ".git" }, context))).toContain(
      "repository metadata",
    );
  });
});

describe("SearchFiles", () => {
  test("returns matching lines with context and skips links, metadata and binary files", async () => {
    expect(await searchContents.run({ pattern: "secret|second", context: 1 }, context)).toBe(
      ["src/main.ts-1-first", "src/main.ts:2:second", "src/main.ts-3-third"].join("\n"),
    );
  });

  test("filters by path and glob and caps the results", async () => {
    expect(
      await searchContents.run({ pattern: "^\\w+$", path: "src", glob: "nested/**" }, context),
    ).toBe("src/nested/deep.ts:1:deep");
    expect(await searchContents.run({ pattern: "i", maxResults: 1 }, context)).toBe(
      "src/main.ts:1:first\n(stopped at 1 matching lines; narrow the search)",
    );
  });

  test.each([
    ...ESCAPES,
    { name: "repository metadata", path: ".git" },
  ])("refuses to search $name", async ({ path }) => {
    expect(await refusal(searchContents.run({ pattern: "secret", path }, context))).toMatch(
      /outside|repository metadata/,
    );
  });

  test("stops an expression that backtracks past its time limit", async () => {
    const matcher = new LineMatcher("^(a|aa)+$", "", new AbortController().signal, 100);
    try {
      expect(await refusal(matcher.matchingLines(`${"a".repeat(64)}b\n`.repeat(20)))).toContain(
        "ran longer than 100 ms",
      );
    } finally {
      matcher.close();
    }
  });

  test("ends a search when the run is cancelled", async () => {
    const controller = new AbortController();
    writeFileSync(join(root, "src/slow.txt"), `${"a".repeat(64)}b\n`);
    try {
      const search = searchContents.run(
        { pattern: "^(a|aa)+$", path: "src/slow.txt" },
        { ...context, signal: controller.signal },
      );
      setTimeout(() => controller.abort(new Error("cancelled")), 50);
      await expect(search).rejects.toThrow("cancelled");
    } finally {
      rmSync(join(root, "src/slow.txt"));
    }
  });

  test("rejects an invalid expression", async () => {
    expect(await refusal(searchContents.run({ pattern: "(" }, context))).toContain(
      "Invalid regular expression",
    );
  });
});
