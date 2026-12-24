import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtActionReply,
  ExtensionConnection,
  ExtForm,
  ExtInput,
} from "@/engine/extensions/index.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  closeTestConnections,
  ExtensionScratch,
  type RecordingPort,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

const KEPT = "fixture-kept-header-0000";
const OLD = "fixture-old-header-0000";
const DROPPED = "fixture-dropped-header-0000";
const ADDRESS = "http://127.0.0.1:9/mcp";

let scratch: ExtensionScratch;
let connection: ExtensionConnection;
let port: RecordingPort;

function userFile(): string {
  return join(scratch.config, "mcp.json");
}

function readUser(): Record<string, unknown> {
  return JSON.parse(readFileSync(userFile(), "utf8"));
}

beforeEach(() => {
  scratch = new ExtensionScratch();
  ({ connection, port } = testConnection());
  writeJson(userFile(), {
    note: "kept by every write",
    mcpServers: {
      docs: {
        type: "http",
        url: `${ADDRESS}?key=fixture-query-0000`,
        headers: {
          "X-Kept": KEPT,
          "X-Replaced": OLD,
          "X-Dropped": DROPPED,
          "X-Ref": "${DOCS_KEY}",
        },
        oauth: { clientId: "fixture-client", scope: "read" },
        alwaysLoad: true,
      },
      other: { command: "fixture-other", args: ["--flag"] },
    },
  });
});

afterEach(async () => {
  await closeTestConnections();
  await closeAllClients();
  scratch.restore();
});

async function docsId(): Promise<string> {
  const row = (await connection.list({ area: "mcp" })).rows.find((item) => item.title === "docs");
  return row!.id;
}

async function form(id: string): Promise<ExtForm> {
  const { reply } = await connection.action({ area: "mcp", action: "edit", id });
  if (reply.outcome !== "input") throw new Error(`Expected a form, got ${reply.outcome}`);
  return reply.form;
}

/** The form's defaults as input, as a client sends them back when nothing is changed. */
function unchanged(edit: ExtForm): ExtInput {
  const input: ExtInput = { revision: edit.revision! };
  for (const field of edit.fields) {
    if (field.default === undefined) continue;
    input[field.id] =
      field.kind === "pairs"
        ? (field.default as Array<{ key: string }>).map(({ key }) => ({ key, keep: true as const }))
        : (field.default as string | string[]);
  }
  return input;
}

async function confirmEdit(id: string, input: ExtInput): Promise<ExtActionReply> {
  const request = { area: "mcp", action: "edit", id, input };
  const { reply } = await connection.action(request);
  if (reply.outcome !== "confirm") throw new Error(`Expected a confirmation, got ${reply.outcome}`);
  return (await connection.action({ ...request, confirm: reply.confirmation.token })).reply;
}

describe("editing an MCP server", () => {
  test("the form is the add form without where and name, filled without any stored value", async () => {
    const edit = await form(await docsId());
    expect(edit.title).toBe("Edit server");
    expect(edit.description).toBe("docs (User)");
    expect(edit.revision).toBeString();
    expect(edit.fields.map((field) => field.id)).not.toContain("scope");
    expect(edit.fields.map((field) => field.id)).not.toContain("name");
    const defaults = Object.fromEntries(edit.fields.map((field) => [field.id, field.default]));
    expect(defaults).toMatchObject({
      transport: "http",
      url: ADDRESS,
      oauthClientId: "fixture-client",
      headers: [
        { key: "X-Kept", stored: true },
        { key: "X-Replaced", stored: true },
        { key: "X-Dropped", stored: true },
        { key: "X-Ref", stored: true, references: ["DOCS_KEY"] },
      ],
    });
    expect(defaults.oauthClientSecret).toBeUndefined();
    const url = edit.fields.find((field) => field.id === "url");
    expect(url?.help).toBe("Its hidden part is kept while the address is left as shown.");
    const text = JSON.stringify(edit);
    for (const secret of [KEPT, OLD, DROPPED, "fixture-query-0000"])
      expect(text).not.toContain(secret);
  });

  test("keeps, replaces and removes stored headers and keeps every key it has no field for", async () => {
    const id = await docsId();
    const edit = await form(id);
    const before = readUser();
    const started = await confirmEdit(id, {
      ...unchanged(edit),
      headers: [
        { key: "X-Kept", keep: true },
        { key: "X-Replaced", value: "fixture-new-header-0000" },
        { key: "X-Ref", keep: true },
      ],
    });
    expect(started).toMatchObject({
      outcome: "started",
      operation: { action: "edit", title: "Checking docs", rowId: id, reload: true },
    });
    expect(readUser()).toEqual({
      note: "kept by every write",
      mcpServers: {
        docs: {
          type: "http",
          url: `${ADDRESS}?key=fixture-query-0000`,
          headers: {
            "X-Kept": KEPT,
            "X-Replaced": "fixture-new-header-0000",
            "X-Ref": "${DOCS_KEY}",
          },
          oauth: { scope: "read", clientId: "fixture-client" },
          alwaysLoad: true,
        },
        other: (before.mcpServers as Record<string, unknown>).other,
      },
    });
  });

  test("the confirmation names the change and the address, with no header value", async () => {
    const id = await docsId();
    const input = { ...unchanged(await form(id)), url: "http://127.0.0.1:9/other" };
    const { reply } = await connection.action({ area: "mcp", action: "edit", id, input });
    expect(reply).toMatchObject({
      outcome: "confirm",
      confirmation: {
        title: 'Change the server "docs"?',
        effect: "execute",
        runs: [
          { kind: "address", label: "Connects to this address", text: "http://127.0.0.1:9/other" },
        ],
        confirmLabel: "Save changes",
      },
    });
    for (const secret of [KEPT, OLD]) expect(JSON.stringify(reply)).not.toContain(secret);
  });

  test("an empty replacement and a key with nothing stored are refused naming the field", async () => {
    const id = await docsId();
    const edit = await form(id);
    for (const [headers, message] of [
      [[{ key: "X-Kept", value: "" }], "Headers: X-Kept needs a value."],
      [[{ key: "X-Unknown", keep: true }], "Headers: X-Unknown has no stored value to keep."],
    ] as const)
      await expect(
        connection.action({
          area: "mcp",
          action: "edit",
          id,
          input: { ...unchanged(edit), headers: [...headers] },
        }),
      ).rejects.toMatchObject({ reason: "field", message, details: { field: "headers" } });
    expect(port.operations).toEqual([]);
  });

  test("a form built before the file changed is refused as stale", async () => {
    const id = await docsId();
    const edit = await form(id);
    const current = readUser();
    writeJson(userFile(), { ...current, note: "edited elsewhere" });
    await expect(
      connection.action({ area: "mcp", action: "edit", id, input: unchanged(edit) }),
    ).rejects.toMatchObject({
      code: -32600,
      reason: "stale",
      message: "This changed since you opened it. Open it again.",
    });
  });

  test("a plugin's server and an invalid entry offer no edit", async () => {
    writeJson(userFile(), { mcpServers: { broken: { type: "http" } } });
    const [row] = (await connection.list({ area: "mcp" })).rows;
    expect(row?.actions.map((action) => action.id)).not.toContain("edit");
  });
});
