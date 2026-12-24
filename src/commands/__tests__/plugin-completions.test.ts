import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { reloadPlugins } from "@/engine/corpus.ts";
import { installPlugin } from "@/engine/plugins/install.ts";
import * as pluginRegistry from "@/engine/plugins/registry.ts";
import { loadSkillFromMarkdown } from "@/engine/skills/loader.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { listCompletions } from "../dispatch.ts";

const PLUGIN_ID = "greeter@local";

let root = "";
let isolatedEnv: IsolatedTestEnv | undefined;
let previousTrackedCwd = "";

function writePlugin(dir: string): void {
  mkdirSync(join(dir, "commands"), { recursive: true });
  mkdirSync(join(dir, "skills", "wave"), { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      name: "greeter",
      version: "1.0.0",
      commands: { hello: { description: "Say hello", argumentHint: "<name>" } },
    }),
  );
  writeFileSync(
    join(dir, "commands", "hello.md"),
    "---\ndescription: Greet\n---\nSay hello to $ARGUMENTS",
  );
  writeFileSync(join(dir, "commands", "plain.md"), "Greet without frontmatter");
  writeFileSync(join(dir, "skills", "wave", "SKILL.md"), "---\ndescription: Wave\n---\nWave");
}

beforeEach(() => {
  previousTrackedCwd = getTrackedCwd();
  root = mkdtempSync(join(tmpdir(), "otherside-plugin-completions-"));
  const project = join(root, "project");
  const configDir = join(root, "config");
  mkdirSync(project, { recursive: true });
  isolatedEnv = isolateTestEnv({
    root,
    homeDir: join(root, "home"),
    configDir,
    remoteHomeDir: configDir,
  });
  setTrackedCwd(project);
  pluginRegistry.clear();
  agentRegistry.clear();
  skillRegistry.clear();
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: true } }),
  );
  const source = join(root, "source");
  writePlugin(source);
  expect(installPlugin(source, { cwd: project }).success).toBe(true);
});

afterEach(() => {
  pluginRegistry.clear();
  agentRegistry.clear();
  skillRegistry.clear();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  setTrackedCwd(previousTrackedCwd);
  removeScratch(root);
});

describe("plugin command completions", () => {
  it("lists each loaded plugin command and skill once, with its own description", async () => {
    expect((await reloadPlugins({ refreshMcpTools: async () => {} })).ok).toBe(true);

    const listed = listCompletions("greeter");

    expect(listed.map((command) => command.name)).toEqual([
      "greeter:hello",
      "greeter:plain",
      "greeter:wave",
    ]);
    expect(listed[0]).toMatchObject({ description: "Say hello", argumentHint: "<name>" });
  });

  it("names every command at most once across the whole list", async () => {
    expect((await reloadPlugins({ refreshMcpTools: async () => {} })).ok).toBe(true);
    skillRegistry.register(loadSkillFromMarkdown("loop", "---\ndescription: Loop\n---\nLoop"));

    const names = listCompletions("").map((command) => command.name);

    expect(names.filter((name) => name === "loop")).toEqual(["loop"]);
    expect(names.length).toBe(new Set(names).size);
  });
});
