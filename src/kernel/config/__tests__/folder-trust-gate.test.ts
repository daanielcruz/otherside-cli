import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { projectSettingsPath } from "@/kernel/config/scope.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { type RuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const HOOKS = {
  sessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo folder-hook" }] }],
};

let root: string;
let folder: string;
let priorConfigDir: string | undefined;

function writeSettings(kind: "project" | "local", value: unknown): void {
  const path = projectSettingsPath(folder, kind);
  mkdirSync(join(folder, ".otherside"), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function git(...args: string[]): void {
  const result = spawnSync("git", args, { cwd: folder, stdio: "ignore" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

function hookCommands(): string[] {
  return (resolveConfig(folder).hooks?.sessionStart ?? []).map((entry) =>
    "command" in entry ? entry.command : "",
  );
}

beforeEach(() => {
  root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-folder-gate-")));
  folder = join(root, "folder");
  mkdirSync(folder, { recursive: true });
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

describe("a folder's own settings before it is trusted", () => {
  test("project hooks wait for trust", async () => {
    writeSettings("project", { hooks: HOOKS });
    expect(hookCommands()).toEqual([]);
    await setPathTrusted(folder);
    expect(hookCommands()).toEqual(["echo folder-hook"]);
  });

  test("a plugin switched on waits for trust while one switched off applies", async () => {
    writeSettings("project", { enabledPlugins: { "on@market": true, "off@market": false } });
    expect(resolveConfig(folder).enabledPlugins).toEqual({ "off@market": false });
    await setPathTrusted(folder);
    expect(resolveConfig(folder).enabledPlugins).toEqual({
      "on@market": true,
      "off@market": false,
    });
  });

  test("allow rules and extra folders in the resolved permissions wait; deny and ask apply", async () => {
    writeSettings("project", {
      permissions: {
        allow: ["Bash(make:*)"],
        ask: ["Bash(curl:*)"],
        deny: ["Read(./secret)"],
        additionalDirectories: ["/placeholder/elsewhere"],
      },
    });
    expect(resolveConfig(folder).permissions).toEqual({
      ask: ["Bash(curl:*)"],
      deny: ["Read(./secret)"],
    });
    await setPathTrusted(folder);
    expect(resolveConfig(folder).permissions?.allow).toEqual(["Bash(make:*)"]);
  });

  test("an untracked local file is the person's own and applies beside a held project file", () => {
    writeSettings("project", {
      hooks: { sessionStart: [{ matcher: "", command: "echo project-hook" }] },
    });
    writeSettings("local", { hooks: HOOKS });
    git("init", "-q");
    expect(hookCommands()).toEqual(["echo folder-hook"]);
  });

  test("a local file git tracks waits for trust, and applies once trusted", async () => {
    writeSettings("local", { hooks: HOOKS });
    git("init", "-q");
    expect(hookCommands()).toEqual(["echo folder-hook"]);
    git("add", "-f", projectSettingsPath(folder, "local"));
    expect(hookCommands()).toEqual([]);
    await setPathTrusted(folder);
    expect(hookCommands()).toEqual(["echo folder-hook"]);
  });

  test("a folder inside a trusted folder is trusted", async () => {
    const parent = folder;
    folder = join(parent, "inner");
    mkdirSync(folder, { recursive: true });
    writeSettings("project", { hooks: HOOKS });
    expect(hookCommands()).toEqual([]);
    await setPathTrusted(parent);
    expect(hookCommands()).toEqual(["echo folder-hook"]);
  });

  test("runs with nobody attached see everything; interactive and protocol runs do not", () => {
    writeSettings("project", { hooks: HOOKS });
    const seen = (kind: RuntimeKind): string[] => {
      setRuntimeKind(kind);
      return hookCommands();
    };
    expect(seen("print")).toEqual(["echo folder-hook"]);
    expect(seen("piped")).toEqual(["echo folder-hook"]);
    expect(seen("interactive")).toEqual([]);
    expect(seen("acp")).toEqual([]);
  });
});
