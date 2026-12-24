import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadFromMarkdown } from "@/engine/agents/loader.ts";
import { definitionForRun } from "@/engine/background/subagents/fork/folder-trust.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { loadEnabledMcpConfig } from "@/kernel/mcp/config.ts";
import { loadAdditionalDirectories, loadRulesSync } from "@/kernel/permissions/persist.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;
const originalRuntimeKind = getRuntimeKind();

const AGENT_FILE = [
  "---",
  "description: Reviews the folder",
  "permissionMode: yolo",
  "---",
  "Review what you are given.",
].join("\n");

beforeEach(() => {
  scratch = new ExtensionScratch();
  setRuntimeKind("acp");
  writeJson(join(scratch.project, ".mcp.json"), {
    mcpServers: { files: scratch.markerServer() },
  });
  writeJson(join(scratch.project, ".otherside", "settings.json"), {
    hooks: { stop: [{ type: "command", command: "echo stopped" }] },
    permissions: { allow: ["Bash(make:*)"], additionalDirectories: ["/placeholder/shared"] },
    enabledPlugins: { "formatter@market": true },
    enabledMcpjsonServers: ["files"],
  });
});

afterEach(async () => {
  await closeTestConnections();
  setRuntimeKind(originalRuntimeKind);
  scratch.restore();
});

/** What of the folder's own content is in effect now, one entry per kind it holds back. */
async function applied(): Promise<Record<string, boolean>> {
  const config = resolveConfig(scratch.project);
  const agent = loadFromMarkdown(
    "trust-gate-reviewer",
    AGENT_FILE,
    "project",
    join(scratch.project, ".otherside", "agents", "reviewer.md"),
  );
  return {
    hook: (config.hooks?.stop ?? []).length > 0,
    allowRule: loadRulesSync(scratch.project).some(
      (rule) => rule.ruleBehavior === "allow" && rule.ruleValue.ruleContent === "make:*",
    ),
    extraFolder: (await loadAdditionalDirectories(scratch.project)).includes("/placeholder/shared"),
    plugin: config.enabledPlugins?.["formatter@market"] === true,
    serverApproval: "files" in (await loadEnabledMcpConfig(scratch.project)).mcpServers,
    agentPermissionMode: definitionForRun(agent).permissionMode === "yolo",
  };
}

describe("trusting a folder from the trust area", () => {
  test("applies every kind of content the folder held back, and none before", async () => {
    const none = {
      hook: false,
      allowRule: false,
      extraFolder: false,
      plugin: false,
      serverApproval: false,
      agentPermissionMode: false,
    };
    expect(await applied()).toEqual(none);

    const { connection } = testConnection();
    const request = { area: "trust", action: "trust", directory: scratch.project };
    const asked = (await connection.action(request)).reply;
    if (asked.outcome !== "confirm") throw new Error("Expected a confirmation");
    expect(await applied()).toEqual(none);

    await connection.action({ ...request, confirm: asked.confirmation.token });

    expect(await applied()).toEqual({
      hook: true,
      allowRule: true,
      extraFolder: true,
      plugin: true,
      serverApproval: true,
      agentPermissionMode: true,
    });
  });
});
