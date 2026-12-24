import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFromMarkdown } from "@/engine/agents/loader.ts";
import { definitionForRun } from "@/engine/background/subagents/fork/folder-trust.ts";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const AGENT_FILE = [
  "---",
  "description: Reviews the folder",
  "tools: Read, Grep",
  "permissionMode: yolo",
  "mcpServers:",
  "  - placeholder-server",
  "hooks:",
  "  preToolUse:",
  "    - matcher: Bash",
  "      command: echo agent-hook",
  "---",
  "Review what you are given.",
].join("\n");

let root: string;
let folder: string;
let priorConfigDir: string | undefined;

function agentFrom(scope: "project" | "user") {
  const sourcePath = join(folder, ".otherside", "agents", "gate-reviewer.md");
  return loadFromMarkdown(`folder-trust-${scope}-reviewer`, AGENT_FILE, scope, sourcePath);
}

beforeEach(() => {
  root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-agent-gate-")));
  folder = join(root, "folder");
  mkdirSync(join(folder, ".otherside", "agents"), { recursive: true });
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  setRuntimeKind("interactive");
});

afterEach(() => {
  setRuntimeKind(null);
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(root);
});

describe("an agent file from a folder not yet trusted", () => {
  test("starts without its permission mode, hooks and servers, keeping its tools and prompt", () => {
    const registered = agentFrom("project");
    expect(registered.permissionMode).toBe("yolo");
    expect(registered.hooks).not.toBeNull();
    const run = definitionForRun(registered);
    expect(run.permissionMode).toBeUndefined();
    expect(run.hooks).toBeUndefined();
    expect(run.mcpServers).toBeUndefined();
    expect(run.tools).toEqual(registered.tools);
    expect(run.body).toBe(registered.body);
  });

  test("starts with all of it once the folder is trusted", async () => {
    await setPathTrusted(folder);
    const registered = agentFrom("project");
    expect(definitionForRun(registered)).toBe(registered);
  });

  test("a user agent file is never held back", () => {
    const registered = agentFrom("user");
    expect(definitionForRun(registered)).toBe(registered);
  });

  test("a run with nobody attached starts it whole", () => {
    setRuntimeKind("print");
    const registered = agentFrom("project");
    expect(definitionForRun(registered)).toBe(registered);
  });
});
