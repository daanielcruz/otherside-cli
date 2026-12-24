import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMcpEntries, McpConfigRefusal } from "@/kernel/mcp/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const TMP = mkdtempSync(join(tmpdir(), "mcp-entry-writer-"));
const CONFIG = join(TMP, "config");
const PROJECT = join(TMP, "project");
const PROJECT_FILE = join(PROJECT, ".mcp.json");
const LOCAL_FILE = join(PROJECT, ".otherside", "settings.local.json");
const originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

beforeEach(() => {
  removeScratch(TMP);
  mkdirSync(CONFIG, { recursive: true });
  mkdirSync(join(PROJECT, ".otherside"), { recursive: true });
  process.env.OTHERSIDE_CONFIG_DIR = CONFIG;
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
  removeScratch(TMP);
});

describe("adding MCP server entries", () => {
  test("stores each entry as given and keeps every other key of the file", () => {
    writeJson(PROJECT_FILE, {
      $schema: "https://schema.example.test/mcp.json",
      mcpServers: { kept: { command: "kept-server", alwaysLoad: true } },
    });
    const docs = {
      type: "http",
      url: "https://docs.example.test/mcp",
      headersHelper: "fixture-helper",
    };

    const { path, configs } = addMcpEntries(PROJECT, "project", [{ name: "docs", entry: docs }]);

    expect(path).toBe(PROJECT_FILE);
    expect(configs.docs).toMatchObject({ type: "http", url: "https://docs.example.test/mcp" });
    expect(readJson(PROJECT_FILE)).toEqual({
      $schema: "https://schema.example.test/mcp.json",
      mcpServers: { kept: { command: "kept-server", alwaysLoad: true }, docs },
    });
  });

  test("keeps the other settings of the local file", () => {
    writeJson(LOCAL_FILE, { permissions: { allow: ["Read"] }, enabledMcpjsonServers: ["repo"] });
    addMcpEntries(PROJECT, "local", [{ name: "files", entry: { command: "files-server" } }]);
    expect(readJson(LOCAL_FILE)).toEqual({
      permissions: { allow: ["Read"] },
      enabledMcpjsonServers: ["repo"],
      mcpServers: { files: { command: "files-server" } },
    });
  });

  test("adds every entry or none", () => {
    writeJson(PROJECT_FILE, { mcpServers: { taken: { command: "taken-server" } } });
    const before = readFileSync(PROJECT_FILE, "utf8");
    for (const third of [
      { name: "taken", entry: { command: "other-server" } },
      { name: "bad name", entry: { command: "other-server" } },
      { name: "broken", entry: { type: "stdio", command: "" } },
    ]) {
      expect(() =>
        addMcpEntries(PROJECT, "project", [
          { name: "first", entry: { command: "first-server" } },
          { name: "second", entry: { command: "second-server" } },
          third,
        ]),
      ).toThrow(McpConfigRefusal);
      expect(readFileSync(PROJECT_FILE, "utf8")).toBe(before);
    }
  });

  test("refuses a file that is not JSON and leaves it as it is", () => {
    writeFileSync(PROJECT_FILE, "{ not json");
    expect(() =>
      addMcpEntries(PROJECT, "project", [{ name: "files", entry: { command: "files-server" } }]),
    ).toThrow(
      expect.objectContaining({
        kind: "unreadable",
        message: `Cannot modify invalid or unreadable JSON file: ${PROJECT_FILE}`,
      }),
    );
    expect(readFileSync(PROJECT_FILE, "utf8")).toBe("{ not json");
  });

  test("says which server a refusal is about and why", () => {
    writeJson(join(CONFIG, "managed-settings.json"), {
      deniedMcpServers: [{ serverName: "denied" }],
    });
    expect(() =>
      addMcpEntries(PROJECT, "local", [{ name: "denied", entry: { command: "denied-server" } }]),
    ).toThrow(
      expect.objectContaining({
        kind: "policy",
        server: "denied",
        message: 'Cannot add MCP server "denied": not allowed by enterprise policy',
      }),
    );
  });
});
