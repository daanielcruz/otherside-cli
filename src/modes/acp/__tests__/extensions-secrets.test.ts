import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

const SECRETS = [
  "fixture-header-secret-0000",
  "fixture-env-secret-0000",
  "fixture-query-secret-0000",
  "fixture-client-secret-0000",
  "fixture-added-header-0000",
] as const;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe("ACP MCP servers area and stored secrets", () => {
  afterEach(closeProtocolPeers);

  test("no frame of a scripted exchange carries a header, environment, address or client secret value", async () => {
    const peer = new ProtocolPeer();
    writeJson(join(peer.root, "config", "mcp.json"), {
      mcpServers: {
        docs: {
          type: "http",
          url: `https://mcp.example.test/mcp?key=${SECRETS[2]}`,
          headers: { "X-Api-Key": SECRETS[0] },
        },
      },
    });
    writeJson(join(peer.cwd, ".otherside", "settings.local.json"), {
      mcpServers: { files: { command: "fixture-files", env: { ROOT: SECRETS[1] } } },
    });
    await peer.initialize();

    // A server added here with a header and a client secret, checked at a closed loopback port.
    const input = {
      scope: "local",
      name: "added",
      transport: "http",
      url: `http://127.0.0.1:9/mcp?token=${SECRETS[2]}`,
      headers: [{ key: "X-Added", value: SECRETS[4] }],
      oauthClientId: "fixture-client",
      oauthClientSecret: SECRETS[3],
    };
    const add = { area: "mcp", action: "add", directory: peer.cwd, input };
    const asked = await peer.result("_otherside/ext_action", add);
    const token = isRecord(asked.confirmation) ? asked.confirmation.token : undefined;
    const started = await peer.result("_otherside/ext_action", { ...add, confirm: token });
    const operationId = isRecord(started.operation) ? started.operation.id : undefined;
    await peer.wait(
      (frame) =>
        frame.method === "_otherside/ext_operation_changed" &&
        isRecord(frame.params) &&
        isRecord(frame.params.operation) &&
        frame.params.operation.id === operationId &&
        frame.params.operation.status === "succeeded",
    );
    await peer.result("_otherside/ext_operations", {});

    for (const directory of [undefined, peer.cwd]) {
      const list = await peer.result("_otherside/ext_list", {
        area: "mcp",
        ...(directory ? { directory } : {}),
      });
      for (const row of Array.isArray(list.rows) ? list.rows.filter(isRecord) : [])
        await peer.result("_otherside/ext_detail", {
          area: "mcp",
          id: row.id,
          ...(directory ? { directory } : {}),
        });
    }
    expect(peer.wireFrames.filter((frame) => frame.includes('"kind":"mcp_server"')).length).toBe(6);
    await peer.request("_otherside/ext_action", { ...add, confirm: token });

    const wire = peer.wireFrames.join("\n");
    for (const secret of SECRETS) expect(wire).not.toContain(secret);
    const local = readFileSync(join(peer.cwd, ".otherside", "settings.local.json"), "utf8");
    expect(local).toContain(SECRETS[4]);
    expect(local).not.toContain(SECRETS[3]);
    expect(readFileSync(join(peer.root, "config", "credentials.json"), "utf8")).toContain(
      SECRETS[3],
    );
  });
});
