import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPermissionRule, removePermissionRule } from "@/kernel/permissions/rule-file.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const previousRoot = process.env.OTHERSIDE_CONFIG_DIR;
let root: string;
let project: string;

function write(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function read(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

const userFile = () => join(root, "config", "settings.json");
const projectFile = () => join(project, ".otherside", "settings.json");
const localFile = () => join(project, ".otherside", "settings.local.json");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rule-file-"));
  project = join(root, "project");
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  write(userFile(), { theme: "dark", permissions: { allow: ["Bash(npm test)"] } });
  write(projectFile(), { permissions: { deny: ["Read(./private)"] }, hooks: {} });
  write(join(project, ".otherside", ".gitignore"), "settings.local.json\n");
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousRoot;
  removeScratch(root);
});

describe("the single-rule writer", () => {
  test("adds one rule to the user's file, keeping every other key and rule, and only once", async () => {
    const change = { scope: "user", behavior: "deny", rule: "mcp__docs__search" } as const;
    await addPermissionRule(change);
    await addPermissionRule(change);
    expect(read(userFile())).toEqual({
      theme: "dark",
      permissions: { allow: ["Bash(npm test)"], deny: ["mcp__docs__search"] },
    });
    expect(read(projectFile())).toEqual({ permissions: { deny: ["Read(./private)"] }, hooks: {} });
  });

  test("writes a local rule to the local file alone and removes it however it is spelled", async () => {
    const before = readFileSync(projectFile(), "utf8");
    const change = {
      scope: "local",
      directory: project,
      behavior: "deny",
      rule: "mcp__docs__search",
    } as const;
    await addPermissionRule(change);
    expect(read(localFile())).toEqual({ permissions: { deny: ["mcp__docs__search"] } });
    write(localFile(), { permissions: { deny: ["mcp__docs__search(*)", "mcp__docs"] }, other: 1 });
    await removePermissionRule(change);
    expect(read(localFile())).toEqual({ permissions: { deny: ["mcp__docs"] }, other: 1 });
    expect(readFileSync(projectFile(), "utf8")).toBe(before);
  });

  test.each([
    ["user", userFile],
    ["project", projectFile],
  ] as const)("refuses a %s file that is not JSON and leaves it and its folder as they were", async (scope, file) => {
    write(file(), "{ not json");
    const folder = readdirSync(join(file(), "..")).sort();
    await expect(
      addPermissionRule({ scope, directory: project, behavior: "deny", rule: "mcp__docs" }),
    ).rejects.toThrow(`Cannot modify invalid or unreadable JSON file: ${file()}`);
    expect(readFileSync(file(), "utf8")).toBe("{ not json");
    expect(readdirSync(join(file(), "..")).sort()).toEqual(folder);
  });
});
