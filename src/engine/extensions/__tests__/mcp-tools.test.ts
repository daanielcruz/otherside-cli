import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtDetail,
  ExtensionConnection,
  ExtInput,
  ExtRow,
} from "@/engine/extensions/index.ts";
import {
  type LoopbackMcpServer,
  startLoopbackMcpServer,
} from "@/kernel/mcp/__tests__/loopback-server.fixture.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  type RecordingPort,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

const LONG = "x".repeat(2500);

let scratch: ExtensionScratch;
let connection: ExtensionConnection;
let port: RecordingPort;
let server: LoopbackMcpServer;

function localFile(): string {
  return join(scratch.project, ".otherside", "settings.local.json");
}

function userSettings(): string {
  return join(scratch.config, "settings.json");
}

/** Every file under the scratch root and its text, to show what a write left alone. */
function snapshot(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(scratch.root, { recursive: true, encoding: "utf8", withFileTypes: false })
      .filter((path) => !path.endsWith(".lock"))
      .flatMap((path) => {
        try {
          return [[path.replaceAll("\\", "/"), readFileSync(join(scratch.root, path), "utf8")]];
        } catch {
          return [];
        }
      }),
  );
}

beforeEach(async () => {
  scratch = new ExtensionScratch();
  ({ connection, port } = testConnection());
  server = startLoopbackMcpServer({
    tools: ["search", "delete_page"],
    toolDeclarations: {
      search: {
        description: LONG,
        annotations: { title: "Search pages", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to look for" },
            limit: { type: "integer" },
          },
          required: ["query"],
        },
      },
      delete_page: { annotations: { destructiveHint: true } },
    },
  });
  writeJson(localFile(), {
    note: "kept",
    mcpServers: { docs: { type: "http", url: server.url } },
    permissions: { allow: ["Bash(npm test)"], deny: ["Read(./private)"] },
  });
  writeFileSync(join(scratch.project, ".otherside", ".gitignore"), "settings.local.json\n");
  const row = (await list()).find((candidate) => candidate.title === "docs")!;
  const { reply, afterReply } = await connection.action({
    area: "mcp",
    action: "check",
    id: row.id,
    directory: scratch.project,
  });
  afterReply?.();
  if (reply.outcome === "started") await port.finished(reply.operation.id);
});

afterEach(async () => {
  await closeTestConnections();
  await closeAllClients();
  await server.stop();
  scratch.restore();
});

async function list(): Promise<ExtRow[]> {
  return (await connection.list({ area: "mcp", directory: scratch.project })).rows;
}

async function docsDetail(): Promise<ExtDetail> {
  const row = (await list()).find((candidate) => candidate.title === "docs")!;
  return connection.detail({ area: "mcp", id: row.id, directory: scratch.project });
}

async function toolRow(title: string): Promise<ExtRow> {
  const section = (await docsDetail()).sections.find((candidate) => candidate.title === "Tools");
  return section!.rows!.find((row) => row.title === title)!;
}

function act(id: string, action: string, input?: ExtInput, confirm?: string) {
  return connection.action({
    area: "mcp",
    action,
    id,
    directory: scratch.project,
    ...(input ? { input } : {}),
    ...(confirm ? { confirm } : {}),
  });
}

describe("a checked server's tools", () => {
  test("the detail lists each tool with its wire name, hints and parameters, and a child row", async () => {
    const { detail, sections } = await docsDetail();
    const tools = detail?.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool.wireName)).toEqual([
      "mcp__docs__search",
      "mcp__docs__delete_page",
    ]);
    expect(tools[0]).toMatchObject({
      name: "search",
      title: "Search pages",
      readOnly: true,
      openWorld: true,
      enabled: true,
      parameters: [
        { name: "query", type: "string", required: true, description: "Words to look for" },
        { name: "limit", type: "integer", required: false },
      ],
    });
    expect(String(tools[0]?.description)).toHaveLength(2000);
    expect(tools[1]).toMatchObject({ name: "delete_page", destructive: true, enabled: true });
    const rows = sections.find((section) => section.title === "Tools")?.rows ?? [];
    expect(rows.map((row) => [row.kind, row.title, row.state.label, row.actions[0]?.id])).toEqual([
      ["mcp_tool", "Search pages", "On", "tool_off"],
      ["mcp_tool", "delete_page", "On", "tool_off"],
    ]);
    expect(rows.map((row) => row.id)).toEqual(tools.map((tool) => String(tool.rowId)));
  });

  test("turning a tool off writes one deny rule into the chosen file and nothing else", async () => {
    const search = await toolRow("Search pages");
    const asked = await act(search.id, "tool_off");
    expect(asked.reply).toMatchObject({
      outcome: "input",
      form: { submitLabel: "Turn off", fields: [{ id: "scope", default: "local" }] },
    });
    const before = snapshot();
    const local = JSON.parse(before["project/.otherside/settings.local.json"]!);

    expect((await act(search.id, "tool_off", { scope: "local" })).reply).toEqual({
      outcome: "done",
      message: "Turned off mcp__docs__search.",
      reload: false,
    });
    const after = snapshot();
    const changed = Object.keys(after).filter((path) => after[path] !== before[path]);
    expect(changed).toEqual(["project/.otherside/settings.local.json"]);
    expect(JSON.parse(after["project/.otherside/settings.local.json"]!)).toEqual({
      ...local,
      permissions: { ...local.permissions, deny: ["Read(./private)", "mcp__docs__search"] },
    });

    const tools = (await docsDetail()).detail?.tools as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({
      enabled: false,
      disabledBy: {
        scope: "local",
        label: `Turned off by mcp__docs__search in ${localFile()}.`,
      },
    });
    expect(tools[1]?.enabled).toBe(true);
    const off = await toolRow("Search pages");
    expect(off.state).toEqual({
      tone: "off",
      label: "Off",
      detail: `Turned off by mcp__docs__search in ${localFile()}.`,
    });
    expect(off.actions).toEqual([{ id: "tool_on", label: "Turn on", effect: "execute" }]);

    const confirm = await act(off.id, "tool_on");
    expect(confirm.reply).toMatchObject({
      outcome: "confirm",
      confirmation: {
        title: 'Turn on "Search pages"?',
        effect: "execute",
        runs: [{ kind: "rule", text: "mcp__docs__search" }],
        confirmLabel: "Turn on",
      },
    });
    const token = confirm.reply.outcome === "confirm" ? confirm.reply.confirmation.token : "";
    expect((await act(off.id, "tool_on", undefined, token)).reply).toEqual({
      outcome: "done",
      message: "Turned on mcp__docs__search.",
      reload: false,
    });
    expect(JSON.parse(readFileSync(localFile(), "utf8"))).toEqual({
      ...local,
      permissions: { ...local.permissions, deny: ["Read(./private)"] },
    });
    expect((await toolRow("Search pages")).state.label).toBe("On");
  });

  test("a whole-server deny rule keeps every tool off and turning one on is not offered", async () => {
    writeJson(userSettings(), { permissions: { deny: ["mcp__docs"] } });
    const row = await toolRow("delete_page");
    const reason = `Turned off by mcp__docs in ${userSettings()}.`;
    expect(row.state).toEqual({ tone: "off", label: "Off", detail: reason });
    expect(row.actions).toEqual([
      { id: "tool_on", label: "Turn on", effect: "execute", disabled: reason },
    ]);
    const tools = (await docsDetail()).detail?.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool.disabledBy)).toEqual([
      { scope: "user", label: reason },
      { scope: "user", label: reason },
    ]);
    await expect(act(row.id, "tool_on")).rejects.toMatchObject({ reason: "not_available" });
  });

  test("a settings file that is not JSON is refused and left as it was", async () => {
    const project = join(scratch.project, ".otherside", "settings.json");
    writeFileSync(project, "{ not json");
    const row = await toolRow("Search pages");
    await expect(act(row.id, "tool_off", { scope: "project" })).rejects.toMatchObject({
      message: `Cannot modify invalid or unreadable JSON file: ${project}`,
    });
    expect(readFileSync(project, "utf8")).toBe("{ not json");
    expect((await toolRow("Search pages")).state.label).toBe("On");
  });
});
