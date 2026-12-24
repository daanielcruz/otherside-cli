import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  closeTestConnections,
  ExtensionScratch,
  testConnection,
  writeJson,
} from "./extension-fixture.ts";

let scratch: ExtensionScratch;

beforeEach(() => {
  scratch = new ExtensionScratch();
  delete process.env.EXT_FIXTURE_UNSET;
});

afterEach(async () => {
  await closeTestConnections();
  scratch.restore();
});

async function detailOf(title: string) {
  const connection = testConnection().connection;
  const list = await connection.list({ area: "mcp", directory: scratch.project });
  const row = list.rows.find((candidate) => candidate.title === title);
  if (!row) throw new Error(`No row ${title}`);
  return connection.detail({ area: "mcp", id: row.id, directory: scratch.project });
}

describe("MCP server detail", () => {
  test("a local command shows its masked command, stored names, unknown keys and unset variables", async () => {
    writeJson(join(scratch.project, ".otherside", "settings.local.json"), {
      mcpServers: {
        files: {
          command: "npx",
          args: ["-y", "fixture-files", "--api-key", "fixture-arg-secret-0000"],
          env: { ROOT: "fixture-env-secret-0000", TOKEN: "${EXT_FIXTURE_UNSET}" },
          cwd: "/work/files",
          timeout: 9000,
          alwaysLoad: true,
        },
      },
    });

    const { detail, sections } = await detailOf("files");

    expect(detail).toEqual({
      kind: "mcp_server",
      name: "files",
      transport: "stdio",
      command: { text: "npx -y fixture-files --api-key [REDACTED]", cwd: "/work/files" },
      environment: [
        { key: "ROOT", stored: true },
        { key: "TOKEN", stored: true, references: ["EXT_FIXTURE_UNSET"] },
      ],
      signIn: { state: "none", label: "No sign-in" },
      timeoutMs: 9000,
      keptAsWritten: ["alwaysLoad"],
      missingVariables: ["EXT_FIXTURE_UNSET"],
    });
    expect(sections.find((section) => section.title === "Environment")?.lines).toEqual([
      { label: "ROOT", value: "••••" },
      { label: "TOKEN", value: "••••" },
    ]);
    expect(JSON.stringify({ detail, sections })).not.toContain("fixture-env-secret-0000");
    expect(JSON.stringify({ detail, sections })).not.toContain("fixture-arg-secret-0000");
  });

  test("a remote server shows its address without the query, header names, and its own authorization", async () => {
    writeJson(join(scratch.config, "mcp.json"), {
      mcpServers: {
        docs: {
          type: "http",
          url: "https://mcp.example.test/v1/mcp?key=fixture-query-secret-0000",
          headers: { Authorization: "Bearer fixture-header-secret-0000" },
          headersHelper: "fixture-helper",
        },
      },
    });

    const { detail, sections, row } = await detailOf("docs");

    expect(detail).toMatchObject({
      transport: "http",
      address: "https://mcp.example.test/v1/mcp",
      headers: [{ key: "Authorization", stored: true }],
      signIn: { state: "configured" },
      keptAsWritten: ["headersHelper"],
      missingVariables: [],
    });
    expect(row.description).toBe("https://mcp.example.test/v1/mcp");
    const text = JSON.stringify({ detail, sections, row });
    expect(text).not.toContain("fixture-query-secret-0000");
    expect(text).not.toContain("fixture-header-secret-0000");
  });

  test("a row that is gone is refused so the client reads the list again", async () => {
    await expect(
      testConnection().connection.detail({ area: "mcp", id: "gone", directory: scratch.project }),
    ).rejects.toMatchObject({ reason: "unknown_row", message: "That item is no longer there." });
  });
});
