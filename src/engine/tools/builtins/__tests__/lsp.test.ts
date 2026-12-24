import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import type { PluginManifest } from "@/engine/plugins/manifest.ts";
import { clear, register } from "@/engine/plugins/registry.ts";
import { LSP } from "@/engine/tools/builtins/lsp.ts";
import { shutdownAll } from "@/kernel/lsp/client.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const SERVER = join(import.meta.dir, "fixtures", "symbol-echo-server.ts");

let workspace: string;

function context(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "sess-fixture",
    cwd: workspace,
    agentic: true,
  };
}

beforeEach(() => {
  clear();
  workspace = mkdtempSync(join(tmpdir(), "otherside-lsp-"));
  writeFileSync(join(workspace, "main.echo"), "fixture\n");
  const manifest: PluginManifest = {
    name: "echo",
    lspServers: {
      echo: {
        command: process.execPath,
        args: [SERVER],
        extensionToLanguage: { ".echo": "echo" },
      },
    },
  };
  register({
    name: "echo",
    path: workspace,
    source: "echo",
    manifest,
  } as unknown as LoadedPlugin);
});

afterEach(() => {
  shutdownAll();
  clear();
  removeScratch(workspace);
});

async function workspaceSymbol(input: Record<string, unknown>): Promise<unknown> {
  const result = await LSP.run(
    {
      id: "lsp-fixture",
      name: "LSP",
      input: {
        operation: "workspaceSymbol",
        filePath: "main.echo",
        line: 1,
        character: 1,
        ...input,
      },
    },
    context(),
  );
  expect(result.is_error).toBeFalsy();
  return (JSON.parse(String(result.content)) as { result: unknown }).result;
}

describe("LSP workspaceSymbol", () => {
  it("declares the query and tells the model to provide it", () => {
    expect(JSON.stringify(LSP.schema.inputSchema)).toContain('"query":{"type":"string"');
    expect(LSP.schema.description).toContain(
      "- query: The symbol name or partial name to search for. Always provide it",
    );
  });

  it("searches for the query it is given", async () => {
    expect(await workspaceSymbol({ query: "parseConfig" })).toEqual({
      count: 1,
      items: [{ name: "parseConfig", kind: 12 }],
    });
  });

  it("sends an empty query when none is given", async () => {
    expect(await workspaceSymbol({})).toEqual({ count: 1, items: [{ name: "", kind: 12 }] });
  });
});
