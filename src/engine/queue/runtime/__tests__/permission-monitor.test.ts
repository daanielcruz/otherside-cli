import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRules } from "@/kernel/permissions/persist.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { type PermissionResolutionDeps, runsWithoutPrompt } from "../permission-resolution.ts";

async function withProject<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "permission-monitor-"));
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  try {
    return await run(cwd);
  } finally {
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(root);
  }
}

function deps(cwd: string, mode: PermissionMode, grants: string[] = []): PermissionResolutionDeps {
  return {
    injections: { push: () => {}, drain: () => [], peek: () => [] },
    sessionAllowedToolPatterns: new Set(grants),
    agentDeps: {
      broker: { read: () => ({ permissionMode: mode }), dispatch: () => {} },
      session: { id: "permission-monitor-session", cwd, additionalWorkingDirectories: new Set() },
      config: {},
    },
  } as unknown as PermissionResolutionDeps;
}

function monitorCall(input: Record<string, unknown>): ToolCall {
  return {
    id: `monitor-${crypto.randomUUID()}`,
    name: "Monitor",
    input: { description: "watch", ...input },
  };
}

describe("Monitor permission", () => {
  it("runs a read-only command without asking, as Bash would", async () => {
    await withProject(async (cwd) => {
      expect(
        await runsWithoutPrompt(deps(cwd, "default"), monitorCall({ command: "cat app.log" })),
      ).toBe(true);
    });
  });

  it("asks for a command Bash would ask for", async () => {
    await withProject(async (cwd) => {
      expect(
        await runsWithoutPrompt(deps(cwd, "default"), monitorCall({ command: "npm test" })),
      ).toBe(false);
    });
  });

  it("lets a Bash grant cover the same command", async () => {
    await withProject(async (cwd) => {
      const granted = deps(cwd, "default", ["Bash(npm test *)"]);
      expect(await runsWithoutPrompt(granted, monitorCall({ command: "npm test --watch" }))).toBe(
        true,
      );
    });
  });

  it("keeps a rule that names the whole Monitor tool", async () => {
    await withProject(async (cwd) => {
      const call = monitorCall({ command: "cat app.log" });
      expect(await runsWithoutPrompt(deps(cwd, "default", ["Monitor"]), call)).toBe(true);
      await saveRules(
        [{ source: "localSettings", ruleBehavior: "deny", ruleValue: { toolName: "Monitor" } }],
        cwd,
      );
      expect(await runsWithoutPrompt(deps(cwd, "yolo"), call)).toBe(false);
    });
  });

  it("judges an empty command beside a socket as the socket, not as Bash", async () => {
    await withProject(async (cwd) => {
      const call = monitorCall({ command: "", ws: { url: "wss://events.example.com/stream" } });
      expect(await runsWithoutPrompt(deps(cwd, "default", ["Bash"]), call)).toBe(false);
    });
  });

  it("asks before opening a WebSocket", async () => {
    await withProject(async (cwd) => {
      const call = monitorCall({ ws: { url: "wss://events.example.com/stream" } });
      expect(await runsWithoutPrompt(deps(cwd, "default"), call)).toBe(false);
    });
  });
});
