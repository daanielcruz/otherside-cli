import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PermissionResolutionDeps,
  runsWithoutPrompt,
} from "@/engine/queue/runtime/permission-resolution.ts";
import { clear as clearPermissionQueue } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { parseArgs } from "@/modes/args.ts";

afterEach(() => {
  delete process.env.OTHERSIDE_CLI_ALLOWED_TOOLS;
  delete process.env.OTHERSIDE_CLI_DISALLOWED_TOOLS;
});

// Each case gets its own project and config dir, so loaded rules never come from a
// cache another case filled.
async function withProject<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "allowed-tools-"));
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  try {
    return await run(cwd);
  } finally {
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    clearPermissionQueue();
    removeScratch(root);
  }
}

function deps(cwd: string, mode: PermissionMode): PermissionResolutionDeps {
  return {
    injections: { push: () => {}, drain: () => [], peek: () => [] },
    sessionAllowedToolPatterns: new Set<string>(),
    agentDeps: {
      broker: { read: () => ({ permissionMode: mode }), dispatch: () => {} },
      session: { id: "allowed-tools-session", cwd, additionalWorkingDirectories: new Set() },
      config: {},
    },
  } as unknown as PermissionResolutionDeps;
}

async function bashRuns(
  cwd: string,
  command: string,
  options: { background?: boolean; mode?: PermissionMode } = {},
): Promise<boolean> {
  const input = options.background ? { command, run_in_background: true } : { command };
  return runsWithoutPrompt(deps(cwd, options.mode ?? "accept-edits"), {
    id: "allowed-tools-call",
    name: "Bash",
    input,
  });
}

function launch(...flags: string[]): void {
  parseArgs(["bun", "otherside", ...flags]);
}

describe("--allowedTools reaches the Bash permission decision", () => {
  for (const rule of ["Bash(sleep:*)", "Bash(sleep *)"]) {
    it(`${rule} runs sleep with and without run_in_background`, async () => {
      await withProject(async (cwd) => {
        launch("--allowedTools", rule);

        expect(await bashRuns(cwd, "sleep 90")).toBe(true);
        expect(await bashRuns(cwd, "sleep 90", { background: true })).toBe(true);
        expect(await bashRuns(cwd, "sleep")).toBe(true);
      });
    });

    it(`${rule} still asks for another command or a compound one`, async () => {
      await withProject(async (cwd) => {
        launch("--allowedTools", rule);

        expect(await bashRuns(cwd, "sleeper 1")).toBe(false);
        expect(await bashRuns(cwd, "sleep 1 && npm install", { background: true })).toBe(false);
      });
    });
  }

  it("accepts the --allowed-tools spelling and the --flag=value form", async () => {
    await withProject(async (cwd) => {
      launch("--allowed-tools", "Bash(sleep:*)");
      expect(await bashRuns(cwd, "sleep 90", { background: true })).toBe(true);
    });
    await withProject(async (cwd) => {
      launch("--allowedTools=Bash(sleep:*)");
      expect(await bashRuns(cwd, "sleep 90", { background: true })).toBe(true);
    });
  });

  it("splits one value on commas and spaces outside a rule's parentheses", async () => {
    await withProject(async (cwd) => {
      launch("--allowedTools", "Bash(sleep:*),Bash(npm run:*) Bash(make a, b)");

      expect(await bashRuns(cwd, "sleep 90")).toBe(true);
      expect(await bashRuns(cwd, "npm run build")).toBe(true);
      expect(await bashRuns(cwd, "make a, b")).toBe(true);
      expect(await bashRuns(cwd, "npm install")).toBe(false);
    });
  });

  it("takes every --allowedTools flag, not just the first", async () => {
    await withProject(async (cwd) => {
      launch("--allowedTools", "Bash(sleep:*)", "--allowed-tools", "Bash(npm run *)");

      expect(await bashRuns(cwd, "sleep 90", { background: true })).toBe(true);
      expect(await bashRuns(cwd, "npm run build")).toBe(true);
    });
  });

  it("lets --disallowedTools win over an allow for the same command, even in yolo", async () => {
    await withProject(async (cwd) => {
      launch("--allowedTools", "Bash(sleep *)", "--disallowedTools", "Bash(sleep:*)");

      expect(await bashRuns(cwd, "sleep 90", { background: true, mode: "yolo" })).toBe(false);
      expect(await bashRuns(cwd, "echo hi", { mode: "yolo" })).toBe(true);
    });
  });

  it("reads Bash(sleep:*) from a settings file's permissions.allow the same way", async () => {
    await withProject(async (cwd) => {
      mkdirSync(join(cwd, ".otherside"), { recursive: true });
      writeFileSync(
        join(cwd, ".otherside", "settings.json"),
        JSON.stringify({ permissions: { allow: ["Bash(sleep:*)"] } }),
      );

      expect(await bashRuns(cwd, "sleep 90", { background: true })).toBe(true);
      expect(await bashRuns(cwd, "sleeper 1")).toBe(false);
    });
  });
});
