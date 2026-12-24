import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const entry = fileURLToPath(new URL("../../main.ts", import.meta.url));
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "terminal-routing-"));
  mkdirSync(join(directory, "home"));
  mkdirSync(join(directory, "config"));
});
afterEach(() => removeScratch(directory));

async function launch(args: string[]) {
  const child = Bun.spawn([process.execPath, "run", entry, ...args], {
    cwd: directory,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(directory, "home"),
      OTHERSIDE_CONFIG_DIR: join(directory, "config"),
      TMPDIR: directory,
      NO_COLOR: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

describe("source entry terminal-mode routing", () => {
  test.each(
    [
      ["mcp", "--help"],
      ["plugin", "--help"],
      ["plugins", "marketplace", "--help"],
    ].map((args) => ({ args })),
  )("prints nested help without mounting the app %j", async ({ args }) => {
    const result = await launch(args);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: otherside");
    expect(result.stdout).not.toContain("past the event horizon");
    expect(result.stdout).not.toContain("piped mode");
    expect(result.stderr).toBe("");
  });
  test("returns command errors before any interactive or piped startup", async () => {
    const result = await launch(["mcp", "add"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("missing required argument");
    expect(result.stdout).toBe("");
  });
  test("propagates a handler's failing exit code", async () => {
    const result = await launch(["plugin", "enable", "missing", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ command: "enable", outcome: "failed" });
    expect(result.stdout).not.toContain("past the event horizon");
  });
  test("returns JSON list output without mounting the app", async () => {
    const result = await launch(["plugin", "list", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toBe("");
  });
});
