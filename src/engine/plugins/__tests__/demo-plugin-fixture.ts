import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentRegistry from "@/engine/agents/registry.ts";
import {
  activeInstallPath,
  cachePathForPlugin,
  recordPluginInstallation,
} from "@/engine/plugins/installations.ts";
import { replacePartNames } from "@/engine/plugins/part-names.ts";
import * as pluginRegistry from "@/engine/plugins/registry.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

export const MCP_FIXTURE = join(import.meta.dir, "../../../modes/acp/__tests__/mcp-fixture.ts");
export const REMOTE_URL = "http://127.0.0.1:9/mcp";

/** A disposable config root and project folder; `close` puts the process back as it was. */
export interface DemoHome {
  readonly root: string;
  readonly project: string;
  close(): void;
}

function clearRuntime(): void {
  pluginRegistry.clear();
  agentRegistry.clear();
  skillRegistry.clear();
  replacePartNames(new Map());
}

export function openDemoHome(): DemoHome {
  const previousTrackedCwd = getTrackedCwd();
  const root = mkdtempSync(join(tmpdir(), "otherside-part-names-"));
  const project = join(root, "project");
  const configDir = join(root, "config");
  mkdirSync(project, { recursive: true });
  const isolatedEnv = isolateTestEnv({
    root,
    homeDir: join(root, "home"),
    configDir,
    remoteHomeDir: configDir,
  });
  mkdirSync(configRoot(), { recursive: true });
  setTrackedCwd(project);
  clearRuntime();
  return {
    root,
    project,
    close() {
      clearRuntime();
      isolatedEnv.restore();
      setTrackedCwd(previousTrackedCwd);
      removeScratch(root);
    },
  };
}

function writeDemoPayload(dir: string, marker: string): void {
  for (const folder of ["commands", "skills/lint", "agents", "workflows"]) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      mcpServers: {
        files: { command: process.execPath, args: [MCP_FIXTURE] },
        remote: { url: REMOTE_URL },
      },
    }),
  );
  writeFileSync(
    join(dir, "commands", "hello.md"),
    `---\ndescription: Say hello\n---\nHello from ${marker}`,
  );
  writeFileSync(
    join(dir, "skills", "lint", "SKILL.md"),
    `---\ndescription: Lint for ${marker}\n---\nLint as ${marker}`,
  );
  writeFileSync(
    join(dir, "agents", "review.md"),
    `---\ndescription: Review for ${marker}\n---\nReview as ${marker}`,
  );
  writeFileSync(
    join(dir, "workflows", "check.js"),
    `export const meta = { name: "check", description: "${marker} workflow" }`,
  );
}

/** Installs plugin `demo` from `marketplace` at user scope, recorded as installed at `installedAt`. */
export function installDemo(marketplace: string, installedAt: string, marker: string): void {
  const installPath = activeInstallPath("demo", "user", marketplace, "1.0.0");
  writeDemoPayload(installPath, marker);
  recordPluginInstallation({
    pluginId: `demo@${marketplace}`,
    scope: "user",
    version: "1.0.0",
    installPath,
    cachePath: cachePathForPlugin(marketplace, "demo", "1.0.0"),
    installedAt,
  });
}

export function writeUserSettings(settings: Record<string, unknown>): void {
  writeFileSync(join(configRoot(), "settings.json"), JSON.stringify(settings, null, 2));
}
