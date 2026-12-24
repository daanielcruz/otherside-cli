import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { listCompletions, lookup } from "@/commands/dispatch.ts";
import { expandCommand } from "@/commands/expansion.ts";
import { getPluginWorkflows } from "@/engine/background/workflows/runtime/plugins/plugin-workflows.ts";
import { loadCorpus } from "@/engine/corpus.ts";
import { gatherPluginMcpServers, listOverriddenPluginMcpServers } from "@/engine/plugins/mcp.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { Skill } from "@/engine/tools/builtins/skill.ts";
import { agentRowsFromRegistry } from "@/engine/tools/dynamic/agent-roster.ts";
import { loadNamespacedMcpRuntime } from "@/kernel/mcp/runtime/manager.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  type DemoHome,
  installDemo,
  openDemoHome,
  writeUserSettings,
} from "./demo-plugin-fixture.ts";

let home: DemoHome;

beforeEach(() => {
  home = openDemoHome();
});

afterEach(() => {
  home.close();
});

function load(): void {
  loadCorpus({ cwd: home.project });
}

function commandText(typed: string): string | undefined {
  const command = lookup(typed);
  return command ? expandCommand(command.name, "")?.prompt : undefined;
}

async function invokeSkill(name: string): Promise<string> {
  const result = await Skill.run(
    { id: "call-1", name: "Skill", input: { skill: name } },
    {} as RequestContext,
  );
  expect(result.is_error).toBeUndefined();
  return String(result.content);
}

function offeredSkills(): string[] {
  return skillRegistry
    .list()
    .filter((skill) => skill.modelInvocable)
    .map((skill) => skill.name);
}

describe("a plugin's part names", () => {
  it("names its command, skill, agent, workflow and server by the plugin's name", async () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    load();

    expect(commandText("demo:hello")).toBe("Hello from acme");
    expect(await invokeSkill("demo:lint")).toContain("Lint as acme");
    expect(agentRowsFromRegistry().map((row) => row.agentType)).toContain("demo:review");
    expect((await getPluginWorkflows()).map((workflow) => workflow.name)).toEqual(["demo:check"]);
    expect(Object.keys(gatherPluginMcpServers()).sort()).toEqual([
      "plugin:demo:files",
      "plugin:demo:remote",
    ]);

    const files = gatherPluginMcpServers()["plugin:demo:files"]!;
    const runtime = await loadNamespacedMcpRuntime({
      namespace: "part-names-test",
      servers: { "plugin:demo:files": files },
    });
    try {
      expect(runtime.handlers.map((handler) => handler.schema.name)).toEqual([
        "mcp__plugin_demo_files__ping",
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("keeps the short names on the plugin installed first and reaches the other by its full name", async () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    installDemo("other", "2026-02-01T00:00:00.000Z", "other");
    load();

    expect(commandText("demo:hello")).toBe("Hello from acme");
    expect(commandText("demo@acme:hello")).toBe("Hello from acme");
    expect(commandText("demo@other:hello")).toBe("Hello from other");
    expect(await invokeSkill("demo:lint")).toContain("Lint as acme");
    expect(offeredSkills()).toContain("demo:lint");
    expect(offeredSkills()).not.toContain("demo@other:lint");
    expect(listCompletions("demo").map((command) => command.name)).toEqual([
      "demo:hello",
      "demo:lint",
      "demo@other:hello",
      "demo@other:lint",
    ]);
    const roster = agentRowsFromRegistry().map((row) => row.agentType);
    expect(roster).toContain("demo:review");
    expect(roster).not.toContain("demo@other:review");
    const workflows = await getPluginWorkflows();
    expect(workflows.map((workflow) => [workflow.name, workflow.hidden === true])).toEqual([
      ["demo:check", false],
      ["demo@other:check", true],
    ]);
    expect(Object.keys(gatherPluginMcpServers()).sort()).toEqual([
      "plugin:demo:files",
      "plugin:demo:remote",
    ]);
    expect(
      listOverriddenPluginMcpServers().map(({ name, overriddenBy }) => [name, overriddenBy]),
    ).toEqual([
      ["plugin:demo@other:files", { pluginId: "demo@acme", plugin: "demo", marketplace: "acme" }],
      ["plugin:demo@other:remote", { pluginId: "demo@acme", plugin: "demo", marketplace: "acme" }],
    ]);
  });

  it("hands the short names to the next plugin when the first is disabled", () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    installDemo("other", "2026-02-01T00:00:00.000Z", "other");
    writeUserSettings({ enabledPlugins: { "demo@acme": false } });
    load();

    expect(commandText("demo:hello")).toBe("Hello from other");
    expect(offeredSkills()).toContain("demo:lint");
    expect(Object.keys(gatherPluginMcpServers()).sort()).toEqual([
      "plugin:demo:files",
      "plugin:demo:remote",
    ]);
    expect(listOverriddenPluginMcpServers()).toEqual([]);
  });
});
