import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const MARKER_FIXTURE = join(import.meta.dir, "mcp-marker-fixture.ts");

function record(value: unknown): Frame {
  if (!isRecord(value)) throw new Error(`Expected an object: ${JSON.stringify(value)}`);
  return value;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function operationFrame(id: unknown, status: string) {
  return (frame: Frame) =>
    frame.method === "_otherside/ext_operation_changed" &&
    isRecord(frame.params) &&
    isRecord(frame.params.operation) &&
    frame.params.operation.id === id &&
    frame.params.operation.status === status;
}

describe("ACP MCP server actions", () => {
  afterEach(closeProtocolPeers);

  test("a pasted command: form, confirmation, write, check, and no submitted value in any frame", async () => {
    const peer = new ProtocolPeer();
    const marker = join(peer.root, "server-started");
    await peer.initialize();
    const directory = peer.cwd;
    const base = { area: "mcp", action: "add_command", directory };

    const form = await peer.result("_otherside/ext_action", base);
    expect(form).toMatchObject({ outcome: "input", form: { title: "Paste a command" } });

    const input = {
      scope: "local",
      command: `claude mcp add files -e ROOT=fixture-env-secret-0000 -- ${[process.execPath, MARKER_FIXTURE, marker].join(" ").replaceAll("\\", "/")}`,
    };
    const confirm = record(
      (await peer.result("_otherside/ext_action", { ...base, input })).confirmation,
    );
    expect(confirm).toMatchObject({
      title: 'Add the server "files"?',
      effect: "execute",
      confirmLabel: "Add server",
      runs: [{ kind: "command", label: "Runs this command when a conversation starts" }],
    });
    expect(existsSync(marker)).toBe(false);

    const started = await peer.result("_otherside/ext_action", {
      ...base,
      input,
      confirm: confirm.token,
    });
    const operation = record(started.operation);
    expect(started).toMatchObject({
      outcome: "started",
      operation: { title: "Checking files", status: "running", cancellable: true, reload: true },
    });
    const final = await peer.wait(operationFrame(operation.id, "succeeded"));
    expect(record(record(final.params).operation)).toMatchObject({
      message: "Connected: 1 tool.",
      action: "add_command",
      directory,
    });
    await peer.wait(
      (frame) =>
        frame.method === "_otherside/ext_changed" &&
        isRecord(frame.params) &&
        frame.params.area === "mcp" &&
        frame.params.directory === directory,
    );
    expect(
      JSON.parse(readFileSync(join(directory, ".otherside", "settings.local.json"), "utf8")),
    ).toMatchObject({ mcpServers: { files: { env: { ROOT: "fixture-env-secret-0000" } } } });

    const list = await peer.result("_otherside/ext_list", { area: "mcp", directory });
    const row = record((list.rows as unknown[])[0]);
    expect(row).toMatchObject({ title: "files", state: { label: "Connected" } });
    await peer.result("_otherside/ext_detail", { area: "mcp", id: row.id, directory });
    expect(peer.wireFrames.join("\n")).not.toContain("fixture-env-secret-0000");
  });

  test("a refusal is the agent's sentence with its reason and field", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const reply = await peer.request("_otherside/ext_action", {
      area: "mcp",
      action: "add",
      directory: peer.cwd,
      input: { name: "bad name", transport: "stdio", command: "fixture" },
    });
    expect(reply.error).toEqual({
      code: -32602,
      message:
        "Invalid name bad name. Names can only contain letters, numbers, hyphens, and underscores.",
      data: { reason: "field", field: "name" },
    });
    const malformed = await peer.request("_otherside/ext_action", {
      area: "mcp",
      action: "add",
      input: { name: ["not", "text"] },
    });
    expect(malformed.error).toEqual({ code: -32602, message: "Invalid extension parameters." });
  });

  test("closing the connection stops a running check and its server process", async () => {
    const peer = new ProtocolPeer();
    const marker = join(peer.root, "server-started");
    await peer.initialize();
    const directory = peer.cwd;
    const input = {
      name: "slow",
      transport: "stdio",
      command: process.execPath,
      args: [MARKER_FIXTURE, marker, "hold-tools"],
    };
    const base = { area: "mcp", action: "add", directory, input };
    const confirm = record((await peer.result("_otherside/ext_action", base)).confirmation);
    await peer.result("_otherside/ext_action", { ...base, confirm: confirm.token });
    await peer.wait(
      (frame) =>
        frame.method === "_otherside/ext_operation_changed" &&
        JSON.stringify(frame).includes("Listing tools…"),
    );
    const pid = Number(readFileSync(marker, "utf8").trim());
    expect(alive(pid)).toBe(true);
    await peer.close();
    for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await Bun.sleep(20);
    expect(alive(pid)).toBe(false);
  });

  test("cancelling a check returns once it stopped and says so", async () => {
    const peer = new ProtocolPeer();
    const marker = join(peer.root, "server-started");
    await peer.initialize();
    const directory = peer.cwd;
    const input = {
      name: "slow",
      transport: "stdio",
      command: process.execPath,
      args: [MARKER_FIXTURE, marker, "hold-tools"],
    };
    const base = { area: "mcp", action: "add", directory, input };
    const confirm = record((await peer.result("_otherside/ext_action", base)).confirmation);
    const started = await peer.result("_otherside/ext_action", { ...base, confirm: confirm.token });
    const id = record(started.operation).id;
    await peer.wait(
      (frame) =>
        frame.method === "_otherside/ext_operation_changed" &&
        JSON.stringify(frame).includes("Listing tools…"),
    );
    expect(await peer.result("_otherside/ext_operation_cancel", { operationId: id })).toEqual({});
    expect(peer.frames.some(operationFrame(id, "cancelled"))).toBe(true);
    const operations = await peer.result("_otherside/ext_operations", {});
    expect(operations.operations).toEqual([expect.objectContaining({ id, status: "cancelled" })]);
  });
});
