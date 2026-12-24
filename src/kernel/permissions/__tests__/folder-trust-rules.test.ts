import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPathTrusted } from "@/kernel/config/project-trust.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import {
  loadAdditionalDirectories,
  loadRules,
  loadRulesSync,
  saveRules,
} from "@/kernel/permissions/persist.ts";
import { serializeRuleValue } from "@/kernel/permissions/types.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let root: string;
let folder: string;
let priorConfigDir: string | undefined;

function projectFile(): string {
  return join(folder, ".otherside", "settings.json");
}

function rulesSeen(): string[] {
  return loadRulesSync(folder)
    .filter((rule) => rule.source === "projectSettings")
    .map((rule) => `${rule.ruleBehavior} ${serializeRuleValue(rule.ruleValue)}`)
    .sort();
}

beforeEach(() => {
  root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-folder-rules-")));
  folder = join(root, "folder");
  mkdirSync(join(folder, ".otherside"), { recursive: true });
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  writeFileSync(
    projectFile(),
    JSON.stringify({
      permissions: {
        allow: ["Bash(make:*)"],
        ask: ["Bash(curl:*)"],
        deny: ["Bash(rm:*)"],
        additionalDirectories: [join(root, "elsewhere")],
      },
    }),
  );
  setRuntimeKind("interactive");
});

afterEach(() => {
  setRuntimeKind(null);
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(root);
});

describe("a folder's own permission rules before it is trusted", () => {
  test("allow rules wait while deny and ask rules apply; trust brings them back on the next load", async () => {
    expect(rulesSeen()).toEqual(["ask Bash(curl:*)", "deny Bash(rm:*)"]);
    await setPathTrusted(folder);
    expect(rulesSeen()).toEqual(["allow Bash(make:*)", "ask Bash(curl:*)", "deny Bash(rm:*)"]);
  });

  test("extra folders wait for trust", async () => {
    expect(await loadAdditionalDirectories(folder)).toEqual([]);
    await setPathTrusted(folder);
    expect(await loadAdditionalDirectories(folder)).toEqual([join(root, "elsewhere")]);
  });

  test("a run with nobody attached sees the folder's allow rules", () => {
    setRuntimeKind("print");
    expect(rulesSeen()).toContain("allow Bash(make:*)");
  });

  test("saving rules keeps the held allow rules in the folder's file", async () => {
    const loaded = await loadRules(folder);
    await saveRules(
      loaded.filter((rule) => rule.ruleBehavior !== "ask"),
      folder,
    );
    const written = JSON.parse(readFileSync(projectFile(), "utf8")).permissions;
    expect(written.allow).toEqual(["Bash(make:*)"]);
    expect(written.ask).toBeUndefined();
    expect(written.deny).toEqual(["Bash(rm:*)"]);
  });

  test("a local file git cannot answer for is the person's own for rules and the repository's for settings", () => {
    const localFile = join(folder, ".otherside", "settings.local.json");
    writeFileSync(
      localFile,
      JSON.stringify({
        permissions: { allow: ["Bash(ls:*)"] },
        hooks: { sessionStart: [{ matcher: "", command: "echo local-hook" }] },
      }),
    );
    expect(spawnSync("git", ["init", "-q"], { cwd: folder }).status).toBe(0);
    writeFileSync(join(folder, ".git", "index"), "not an index");
    const localAllows = loadRulesSync(folder)
      .filter((rule) => rule.source === "localSettings" && rule.ruleBehavior === "allow")
      .map((rule) => serializeRuleValue(rule.ruleValue));
    expect(localAllows).toEqual(["Bash(ls:*)"]);
    expect(resolveConfig(folder).hooks?.sessionStart).toBeUndefined();
  });
});
