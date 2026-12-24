import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PermissionResolutionDeps,
  runsWithoutPrompt,
} from "@/engine/queue/runtime/permission-resolution.ts";
import { readDirectoryGrant } from "@/engine/queue/runtime/permission-workspace.ts";
import { Session } from "@/engine/session/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { filePathPattern, permissionKeyForCall } from "@/kernel/permissions/index.ts";
import { saveRules } from "@/kernel/permissions/persist.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";

let root: string;
let cwd: string;
function deps(
  mode: PermissionMode = "default",
  grants = new Set<string>(),
): PermissionResolutionDeps {
  return {
    injections: { push: () => {}, drain: () => [], peek: () => [], clear: () => {} },
    sessionAllowedToolPatterns: grants,
    agentDeps: {
      broker: {
        read: () => ({
          permissionMode: mode,
          provider: "antigravity",
          model: "gemini-4-carbon",
          effort: "high",
          fastMode: false,
          multiProvider: false,
        }),
        dispatch: () => {},
      },
      session: new Session("audio-permission-test", cwd),
      config: DEFAULT_CONFIG,
    },
  };
}
function call(path: string): ToolCall {
  return {
    id: "audio-permission",
    name: "AnalyzeAudio",
    input: { file_path: path, prompt: "Transcribe." },
  };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "audio-permissions-"));
  cwd = join(root, "workspace");
  mkdirSync(cwd);
});
afterEach(() => removeScratch(root));

describe("audio file permissions", () => {
  test("uses workspace read access, without unrestricted permission-free execution", async () => {
    expect(await runsWithoutPrompt(deps(), call(join(cwd, "inside.mp3")))).toBe(true);
    expect(await runsWithoutPrompt(deps(), call(join(root, "outside.mp3")))).toBe(false);
  });
  test("a symlink outside the workspace still requires approval", async () => {
    if (process.platform === "win32") return;
    const outside = join(root, "outside.mp3");
    writeFileSync(outside, "audio fixture");
    const link = join(cwd, "linked.mp3");
    symlinkSync(outside, link);
    expect(await runsWithoutPrompt(deps(), call(link))).toBe(false);
  });
  test.each([
    "Read",
    "AnalyzeAudio",
  ])("honors %s path deny rules before yolo and grants", async (toolName) => {
    const path = join(cwd, "secret.mp3");
    await saveRules(
      [
        {
          source: "localSettings",
          ruleBehavior: "deny",
          ruleValue: { toolName, ruleContent: filePathPattern(path) },
        },
      ],
      cwd,
    );
    expect(await runsWithoutPrompt(deps("yolo", new Set(["AnalyzeAudio"])), call(path))).toBe(
      false,
    );
  });
  test("checks Read deny rules on symlink targets as well as lexical paths", async () => {
    if (process.platform === "win32") return;
    const path = join(root, "secret.mp3");
    writeFileSync(path, "audio fixture");
    const link = join(cwd, "linked.mp3");
    symlinkSync(path, link);
    await saveRules(
      [
        {
          source: "localSettings",
          ruleBehavior: "deny",
          ruleValue: { toolName: "Read", ruleContent: filePathPattern(path) },
        },
      ],
      cwd,
    );
    expect(await runsWithoutPrompt(deps("yolo"), call(link))).toBe(false);
  });
  test("honors Read ask rules even inside the workspace", async () => {
    await saveRules(
      [{ source: "localSettings", ruleBehavior: "ask", ruleValue: { toolName: "Read" } }],
      cwd,
    );
    expect(await runsWithoutPrompt(deps("yolo"), call(join(cwd, "inside.mp3")))).toBe(false);
  });
  test("reuses approved outside Read directory grants", async () => {
    const outside = join(root, "outside.mp3");
    const grant = readDirectoryGrant([outside], cwd, [], "session");
    const rules = grant.updates.flatMap((update) =>
      update.type === "addRules" ? update.rules : [],
    );
    await saveRules(
      rules.map((rule) => ({ ...rule, source: "localSettings" })),
      cwd,
    );
    expect(await runsWithoutPrompt(deps(), call(outside))).toBe(true);
  });
  test("writes path-based approvals rather than prompt-based tool rules", () => {
    const path = join(cwd, "inside.mp3");
    expect(permissionKeyForCall("AnalyzeAudio", call(path).input)).toBe(
      `AnalyzeAudio(${filePathPattern(path)})`,
    );
  });
});
