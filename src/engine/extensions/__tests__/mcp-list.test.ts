import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtRow } from "@/engine/extensions/index.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  installPluginsWithServers,
  installPluginWithServer,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;

beforeEach(() => {
  scratch = new ExtensionScratch();
});

afterEach(async () => {
  await closeTestConnections();
  scratch.restore();
});

function summary(row: ExtRow) {
  return {
    title: row.title,
    group: row.group,
    source: row.source.label,
    state: row.state.label,
    actions: row.actions.map((action) => action.id),
  };
}

describe("MCP servers list", () => {
  test("shows one row per definition, the hidden ones overridden, in project, local, user, plugin order", async () => {
    writeJson(join(scratch.config, "mcp.json"), {
      mcpServers: { files: scratch.markerServer(), broken: { type: "stdio", command: "" } },
    });
    writeJson(join(scratch.project, ".mcp.json"), {
      mcpServers: {
        files: scratch.markerServer(),
        docs: { type: "http", url: "https://docs.example.test/mcp" },
      },
    });
    writeJson(join(scratch.project, ".otherside", "settings.local.json"), {
      mcpServers: { files: scratch.markerServer() },
    });
    installPluginWithServer(scratch, scratch.markerServer());

    const list = await testConnection().connection.list({
      area: "mcp",
      directory: scratch.project,
    });

    expect(list.groups.map((group) => group.id)).toEqual(["project", "local", "user", "plugin"]);
    expect(list.rows.map(summary)).toEqual([
      {
        title: "docs",
        group: "project",
        source: "Project (.mcp.json)",
        state: "Waiting for your approval",
        actions: ["approve", "reject", "edit", "remove", "open_file"],
      },
      {
        title: "files",
        group: "project",
        source: "Project (.mcp.json)",
        state: "Overridden",
        actions: ["edit", "remove", "open_file"],
      },
      {
        title: "files",
        group: "local",
        source: "Local",
        state: "Not checked",
        actions: ["check", "disable", "edit", "remove", "open_file"],
      },
      {
        title: "broken",
        group: "user",
        source: "User",
        state: "Invalid definition",
        actions: ["remove", "open_file"],
      },
      {
        title: "files",
        group: "user",
        source: "User",
        state: "Overridden",
        actions: ["edit", "remove", "open_file"],
      },
      {
        title: "plugin:formatter:lint",
        group: "plugin",
        source: "Plugin: formatter",
        state: "Not checked",
        actions: ["check", "disable"],
      },
    ]);
    const overridden = list.rows.find((row) => row.group === "user" && row.title === "files");
    expect(overridden?.state.detail).toBe("The Local server with the same name is used instead.");
    expect(list.rows.find((row) => row.title === "broken")?.state.detail).toContain("command");
    expect(list.rows[0]).toMatchObject({
      kind: "mcp_server",
      description: "https://docs.example.test/mcp",
      source: { scope: "project", location: join(scratch.project, ".mcp.json") },
      tags: ["http"],
      hasDetail: true,
    });
    expect(list.rows.at(-1)?.source).toEqual({ scope: "plugin", label: "Plugin: formatter" });
    expect(list.notices.map((notice) => notice.text)).toEqual([
      "docs from this folder's .mcp.json is waiting for your approval.",
      "1 server has a definition that could not be read.",
    ]);
    const pending = list.rows.find((row) => row.title === "docs" && row.group === "project");
    expect(list.notices[0]?.rows).toEqual([pending?.id ?? "missing row"]);
    expect(pending?.actions.map((action) => action.id)).toContain("approve");
    expect(list.actions.map((action) => action.id)).toEqual([
      "add",
      "add_json",
      "add_command",
      "check_all",
      "reset_approvals",
    ]);
    expect(existsSync(scratch.marker)).toBe(false);
  });

  test("without a directory lists the user's servers and plugins and offers nothing kept per project", async () => {
    writeJson(join(scratch.config, "mcp.json"), { mcpServers: { files: scratch.markerServer() } });
    writeJson(join(scratch.project, ".mcp.json"), { mcpServers: { docs: scratch.markerServer() } });
    installPluginWithServer(scratch, scratch.markerServer());

    const list = await testConnection().connection.list({ area: "mcp" });

    expect(list.rows.map(summary)).toEqual([
      {
        title: "files",
        group: "user",
        source: "User",
        state: "Not checked",
        actions: ["check", "edit", "remove", "open_file"],
      },
      {
        title: "plugin:formatter:lint",
        group: "plugin",
        source: "Plugin: formatter",
        state: "Not checked",
        actions: ["check"],
      },
    ]);
    expect(list.actions.map((action) => action.id)).toEqual([
      "add",
      "add_json",
      "add_command",
      "check_all",
    ]);
  });

  test("a file that is not JSON is a notice that opens it, and nothing of it is listed", async () => {
    writeFileSync(join(scratch.project, ".mcp.json"), "{ not json");
    const list = await testConnection().connection.list({
      area: "mcp",
      directory: scratch.project,
    });
    expect(list.rows).toEqual([]);
    expect(list.notices).toEqual([
      {
        tone: "error",
        text: `${join(scratch.project, ".mcp.json")} is not valid JSON, so its servers are not loaded.`,
        action: expect.objectContaining({ label: "Show in file", effect: "none" }),
      },
    ]);
    expect(list.empty).toEqual({
      title: "No MCP servers configured",
      text: "Add a server to give the agent extra tools.",
    });
  });

  test("a server the policy denies is blocked and offers nothing that changes it", async () => {
    writeJson(join(scratch.config, "managed-settings.json"), {
      deniedMcpServers: [{ serverName: "files" }],
    });
    writeJson(join(scratch.project, ".otherside", "settings.local.json"), {
      mcpServers: { files: scratch.markerServer() },
    });
    const [row] = (
      await testConnection().connection.list({ area: "mcp", directory: scratch.project })
    ).rows;
    expect(row?.state).toEqual({
      tone: "blocked",
      label: "Blocked by policy",
      detail: "Your organization does not allow this server.",
    });
    expect(row?.actions.map((action) => action.effect)).toEqual(["none"]);
  });

  test("a server disabled in the user file offers enable only with where to undo it", async () => {
    writeJson(join(scratch.config, "settings.json"), { disabledMcpServers: ["files"] });
    writeJson(join(scratch.project, ".otherside", "settings.local.json"), {
      mcpServers: { files: scratch.markerServer() },
    });
    const [row] = (
      await testConnection().connection.list({ area: "mcp", directory: scratch.project })
    ).rows;
    expect(row?.state.label).toBe("Disabled");
    expect(row?.actions[0]).toEqual({
      id: "enable",
      label: "Enable",
      effect: "execute",
      tone: "primary",
      disabled: `Disabled in ${join(scratch.config, "settings.json")}. Remove it there.`,
    });
  });

  test("a plugin a same-named plugin holds back lists its server overridden, with no action, never started", async () => {
    installPluginsWithServers(scratch, [
      { marketplace: "official", server: { command: "fixture-missing-lint" } },
      { marketplace: "community", server: scratch.markerServer() },
    ]);
    const { connection, port } = testConnection();
    const list = await connection.list({ area: "mcp", directory: scratch.project });
    const rows = list.rows.map(summary).sort((a, b) => a.state.localeCompare(b.state));
    expect(rows).toEqual([
      {
        title: "plugin:formatter:lint",
        group: "plugin",
        source: "Plugin: formatter",
        state: "Not checked",
        actions: ["check", "disable"],
      },
      {
        title: "plugin:formatter:lint",
        group: "plugin",
        source: "Plugin: formatter",
        state: "Overridden",
        actions: [],
      },
    ]);
    const held = list.rows.find((row) => row.state.label === "Overridden")!;
    expect(held.state).toEqual({
      tone: "off",
      label: "Overridden",
      detail: "Overridden by formatter from official.",
    });
    expect(held.source.location).toBeUndefined();
    await expect(
      connection.action({ area: "mcp", action: "check", id: held.id, directory: scratch.project }),
    ).rejects.toMatchObject({ reason: "not_available" });

    const { reply, afterReply } = await connection.action({
      area: "mcp",
      action: "check_all",
      directory: scratch.project,
    });
    afterReply?.();
    expect(reply).toMatchObject({
      outcome: "started",
      operation: { title: "Checking plugin:formatter:lint" },
    });
    if (reply.outcome === "started") await port.finished(reply.operation.id);
    await closeAllClients();
    expect(existsSync(scratch.marker)).toBe(false);
  });

  test("refuses an unknown area, view, cursor, and a directory that is not a folder", async () => {
    const connection = testConnection().connection;
    await expect(connection.list({ area: "skills" })).rejects.toMatchObject({
      reason: "unknown_area",
    });
    await expect(connection.list({ area: "mcp", view: "tools" })).rejects.toMatchObject({
      reason: "unknown_area",
    });
    await expect(connection.list({ area: "mcp", cursor: "next" })).rejects.toMatchObject({
      reason: "unknown_cursor",
    });
    await expect(
      connection.list({ area: "mcp", directory: join(scratch.root, "missing") }),
    ).rejects.toMatchObject({ reason: "needs_directory" });
  });
});
