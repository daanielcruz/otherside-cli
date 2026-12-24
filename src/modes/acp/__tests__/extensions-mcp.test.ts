import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const MARKER_FIXTURE = join(import.meta.dir, "mcp-marker-fixture.ts");

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** An agent whose user, project and local files each define a server the marker records starting. */
function peerWithServers(): { peer: ProtocolPeer; marker: string } {
  const peer = new ProtocolPeer();
  const marker = join(peer.root, "server-started");
  const server = { type: "stdio", command: process.execPath, args: [MARKER_FIXTURE, marker] };
  writeJson(join(peer.root, "config", "mcp.json"), { mcpServers: { files: server } });
  writeJson(join(peer.cwd, ".mcp.json"), { mcpServers: { repo: server } });
  writeJson(join(peer.cwd, ".otherside", "settings.local.json"), {
    mcpServers: { scratch: server },
  });
  return { peer, marker };
}

function rows(list: Frame): Frame[] {
  return Array.isArray(list.rows) ? list.rows.filter(isRecord) : [];
}

describe("ACP MCP servers area", () => {
  afterEach(closeProtocolPeers);

  test("reading the lists and details starts no server process", async () => {
    const { peer, marker } = peerWithServers();
    await peer.initialize();
    const listed = await peer.result("_otherside/ext_list", { area: "mcp", directory: peer.cwd });
    expect(rows(listed).map((row) => [row.title, row.group])).toEqual([
      ["repo", "project"],
      ["scratch", "local"],
      ["files", "user"],
    ]);
    for (const row of rows(listed))
      await peer.result("_otherside/ext_detail", { area: "mcp", id: row.id, directory: peer.cwd });
    await peer.result("_otherside/ext_list", { area: "mcp" });
    expect(existsSync(marker)).toBe(false);
  });

  test("refuses malformed parameters, an unknown area and a missing folder with their reasons", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect(
      (await peer.request("_otherside/ext_list", { area: "mcp", directory: "work" })).error,
    ).toEqual({ code: -32602, message: "Invalid extension parameters." });
    expect((await peer.request("_otherside/ext_list", { area: "plugins" })).error).toEqual({
      code: -32602,
      message: "This agent does not manage that list.",
      data: { reason: "unknown_area" },
    });
    const missing = join(peer.root, "missing");
    expect(
      (await peer.request("_otherside/ext_list", { area: "mcp", directory: missing })).error,
    ).toEqual({
      code: -32602,
      message: `${missing} is not an existing folder.`,
      data: { reason: "needs_directory" },
    });
  });

  test("lists operations, and refuses cancelling an unknown one and submitting to one not waiting", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect(await peer.result("_otherside/ext_operations", {})).toEqual({ operations: [] });
    expect(
      (await peer.request("_otherside/ext_operation_cancel", { operationId: "op_unknown" })).error,
    ).toEqual({
      code: -32602,
      message: "Unknown or finished operation.",
      data: { reason: "unknown_operation" },
    });
    expect(
      (
        await peer.request("_otherside/ext_operation_submit", {
          operationId: "op_unknown",
          input: "https://example.test/callback?code=fixture",
        })
      ).error,
    ).toEqual({
      code: -32602,
      message: "This operation is not waiting for input.",
      data: { reason: "not_waiting" },
    });
  });
});
