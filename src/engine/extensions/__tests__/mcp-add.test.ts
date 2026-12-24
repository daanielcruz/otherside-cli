import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtActionReply, ExtConfirmation } from "@/engine/extensions/index.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;

beforeEach(() => {
  scratch = new ExtensionScratch();
});

afterEach(async () => {
  await closeTestConnections();
  await closeAllClients();
  scratch.restore();
});

function confirmation(reply: ExtActionReply): ExtConfirmation {
  if (reply.outcome !== "confirm") throw new Error(`Expected a confirmation, got ${reply.outcome}`);
  return reply.confirmation;
}

function localFile(): string {
  return join(scratch.project, ".otherside", "settings.local.json");
}

describe("adding MCP servers", () => {
  test("the add form, then a confirmation that shows the command, then the write and a check", async () => {
    const { connection, port } = testConnection();
    const directory = scratch.project;
    const form = (await connection.action({ area: "mcp", action: "add", directory })).reply;
    expect(form.outcome).toBe("input");
    if (form.outcome !== "input") return;
    expect(form.form.fields.map((field) => field.id)).toEqual([
      "scope",
      "name",
      "transport",
      "command",
      "args",
      "env",
      "cwd",
      "url",
      "headers",
      "oauthClientId",
      "oauthClientSecret",
      "oauthCallbackPort",
      "oauthScopes",
      "timeout",
    ]);
    expect(form.form.fields[0]).toMatchObject({ default: "local" });

    const input = {
      scope: "local",
      name: "files",
      transport: "stdio",
      command: process.execPath,
      args: [scratch.markerServer().args as string[]].flat(),
      env: [{ key: "ROOT", value: "fixture-env-secret-0000" }],
    };
    const asked = confirmation(
      (await connection.action({ area: "mcp", action: "add", directory, input })).reply,
    );
    expect(asked).toMatchObject({
      title: 'Add the server "files"?',
      effect: "execute",
      summary: `Conversations in ${directory} will start this server and can use its tools.`,
      runs: [{ kind: "command", label: "Runs this command when a conversation starts" }],
      confirmLabel: "Add server",
      danger: false,
    });
    expect(asked.runs[0]?.text).toContain("mcp-marker-fixture.ts");
    expect(JSON.stringify(asked)).not.toContain("fixture-env-secret-0000");
    expect(existsSync(localFile())).toBe(false);

    const started = await connection.action({
      area: "mcp",
      action: "add",
      directory,
      input,
      confirm: asked.token,
    });
    expect(started.reply).toMatchObject({
      outcome: "started",
      operation: { title: "Checking files", status: "running", step: "Connecting…", reload: true },
    });
    expect(JSON.parse(readFileSync(localFile(), "utf8")).mcpServers.files).toMatchObject({
      type: "stdio",
      env: { ROOT: "fixture-env-secret-0000" },
    });
    started.afterReply?.();
    if (started.reply.outcome !== "started") return;
    const final = await port.finished(started.reply.operation.id);
    expect(final).toMatchObject({ status: "succeeded", message: "Connected: 1 tool." });
    expect(scratch.starts()).toHaveLength(1);

    const [row] = (await connection.list({ area: "mcp", directory })).rows;
    expect(row).toMatchObject({ title: "files", state: { tone: "ok", label: "Connected" } });
    expect(row?.tags).toEqual(["stdio", "1 tool"]);
    expect(port.changes).toContainEqual({ area: "mcp", directory });
  });

  test("an execute action without a token, or with one that no longer fits, writes nothing", async () => {
    let now = 0;
    const { connection } = testConnection(() => now);
    const directory = scratch.project;
    const input = { scope: "local", name: "files", transport: "stdio", command: "fixture-files" };
    const request = { area: "mcp", action: "add", directory, input };
    const first = confirmation((await connection.action(request)).reply);

    for (const changed of [
      { ...request, input: { ...input, command: "fixture-other" } },
      { ...request, directory: scratch.config },
    ])
      await expect(connection.action({ ...changed, confirm: first.token })).rejects.toMatchObject({
        reason: "stale_confirmation",
        code: -32600,
      });

    const second = confirmation((await connection.action(request)).reply);
    writeJson(localFile(), { permissions: { allow: ["Read"] } });
    await expect(connection.action({ ...request, confirm: second.token })).rejects.toMatchObject({
      reason: "stale_confirmation",
    });

    const third = confirmation((await connection.action(request)).reply);
    now += 5 * 60 * 1000 + 1;
    await expect(connection.action({ ...request, confirm: third.token })).rejects.toMatchObject({
      reason: "stale_confirmation",
    });
    expect(JSON.parse(readFileSync(localFile(), "utf8"))).toEqual({
      permissions: { allow: ["Read"] },
    });
  });

  test("a token works once", async () => {
    const { connection } = testConnection();
    const request = {
      area: "mcp",
      action: "add",
      input: { name: "files", transport: "http", url: "https://files.example.test/mcp" },
    };
    const { token } = confirmation((await connection.action(request)).reply);
    expect((await connection.action({ ...request, confirm: token })).reply.outcome).toBe("started");
    await expect(connection.action({ ...request, confirm: token })).rejects.toMatchObject({
      reason: "stale_confirmation",
    });
  });

  test("refusals name their field and change nothing", async () => {
    const { connection, port } = testConnection();
    const directory = scratch.project;
    writeJson(localFile(), { mcpServers: { files: { command: "fixture-files" } } });
    const before = readFileSync(localFile(), "utf8");
    const refused = (input: Record<string, unknown>) =>
      connection.action({ area: "mcp", action: "add", directory, input: input as never });

    await expect(
      refused({ name: "bad name", transport: "stdio", command: "x" }),
    ).rejects.toMatchObject({
      reason: "field",
      details: { field: "name" },
      message:
        "Invalid name bad name. Names can only contain letters, numbers, hyphens, and underscores.",
    });
    await expect(
      refused({ name: "docs", transport: "http", url: "ftp://docs" }),
    ).rejects.toMatchObject({
      details: { field: "url" },
    });
    await expect(
      refused({ name: "files", transport: "stdio", command: "x" }),
    ).rejects.toMatchObject({
      reason: "conflict",
      details: { field: "name" },
      message: "MCP server files already exists in local config",
    });
    await expect(
      connection.action({ area: "mcp", action: "add_json", directory, input: { json: "{ nope" } }),
    ).rejects.toMatchObject({ reason: "field", details: { field: "json" } });
    await expect(
      connection.action({
        area: "mcp",
        action: "add_json",
        directory,
        input: { json: '{"command":"x"}' },
      }),
    ).rejects.toMatchObject({ reason: "field", details: { field: "name" } });
    await expect(
      connection.action({
        area: "mcp",
        action: "add",
        input: { scope: "local", name: "a", command: "x" },
      }),
    ).rejects.toMatchObject({ reason: "needs_directory" });
    expect(readFileSync(localFile(), "utf8")).toBe(before);
    expect(port.changes).toEqual([]);
    expect(port.operations).toEqual([]);
  });

  test("a server the policy denies cannot be added", async () => {
    writeJson(join(scratch.config, "managed-settings.json"), {
      deniedMcpServers: [{ serverName: "denied" }],
    });
    const { connection } = testConnection();
    await expect(
      connection.action({
        area: "mcp",
        action: "add",
        directory: scratch.project,
        input: { name: "denied", transport: "stdio", command: "fixture-files" },
      }),
    ).rejects.toMatchObject({
      reason: "policy",
      message: 'Cannot add MCP server "denied": not allowed by enterprise policy',
    });
  });

  test("pasted JSON with three servers adds all of them, keeping keys this agent does not use", async () => {
    const { connection } = testConnection();
    const directory = scratch.project;
    const servers = {
      one: { command: "fixture-one", alwaysLoad: true },
      two: { type: "http", url: "https://two.example.test/mcp", headersHelper: "fixture-helper" },
      three: { command: "fixture-three" },
    };
    const input = { scope: "project", json: JSON.stringify({ mcpServers: servers }) };
    const asked = confirmation(
      (await connection.action({ area: "mcp", action: "add_json", directory, input })).reply,
    );
    expect(asked.title).toBe("Add 3 servers?");
    expect(asked.runs.map((run) => run.kind)).toEqual(["command", "address", "command"]);
    await connection.action({
      area: "mcp",
      action: "add_json",
      directory,
      input,
      confirm: asked.token,
    });
    expect(JSON.parse(readFileSync(join(directory, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: servers,
    });
  });

  test("pasted JSON with three servers adds none when one is refused", async () => {
    const { connection } = testConnection();
    const directory = scratch.project;
    const input = {
      scope: "project",
      json: JSON.stringify({
        one: { command: "a" },
        two: { command: "b" },
        three: { type: "stdio" },
      }),
    };
    await expect(
      connection.action({ area: "mcp", action: "add_json", directory, input }),
    ).rejects.toMatchObject({ reason: "field", details: { field: "json" } });
    expect(existsSync(join(directory, ".mcp.json"))).toBe(false);
  });

  test("a pasted command is read by the command line's parser, its scope and its flags", async () => {
    const { connection } = testConnection();
    const directory = scratch.project;
    const input = {
      scope: "local",
      command:
        "claude mcp add -s project --transport http docs https://docs.example.test/mcp -H 'X-Api-Key: fixture-header-secret-0000'",
    };
    const asked = confirmation(
      (await connection.action({ area: "mcp", action: "add_command", directory, input })).reply,
    );
    expect(asked).toMatchObject({
      title: 'Add the server "docs"?',
      runs: [{ kind: "address", text: "https://docs.example.test/mcp" }],
      warnings: [
        "This value will be written as text into a file that is usually committed. Use ${NAME} to read it from the environment instead.",
      ],
    });
    expect(JSON.stringify(asked)).not.toContain("fixture-header-secret-0000");
    await connection.action({
      area: "mcp",
      action: "add_command",
      directory,
      input,
      confirm: asked.token,
    });
    expect(JSON.parse(readFileSync(join(directory, ".mcp.json"), "utf8"))).toEqual({
      mcpServers: {
        docs: {
          type: "http",
          url: "https://docs.example.test/mcp",
          headers: { "X-Api-Key": "fixture-header-secret-0000" },
        },
      },
    });
    await expect(
      connection.action({
        area: "mcp",
        action: "add_command",
        directory,
        input: { command: "otherside mcp add docs --bogus x" },
      }),
    ).rejects.toMatchObject({
      details: { field: "command" },
      message: "error: unknown option '--bogus'",
    });
    await expect(
      connection.action({
        area: "mcp",
        action: "add_command",
        directory,
        input: { command: "npx -y fixture" },
      }),
    ).rejects.toMatchObject({ details: { field: "name" } });
  });
});
