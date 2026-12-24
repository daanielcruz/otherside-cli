import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { activeDeferredToolNames, clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { requireSchema } from "@/engine/tools/index.ts";
import * as toolRegistry from "@/engine/tools/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { EnterWorktree } from "../../worktree-enter.ts";
import { ExitWorktree } from "../../worktree-exit.ts";
import { keywordSearch, ToolSearch } from "../toolsearch.ts";

beforeAll(() => {
  registerAllProviders();
});

describe("keywordSearch ranking", () => {
  const pool = [
    { name: "NotebookEdit", description: "Edit a Jupyter notebook cell", input_schema: {} },
    { name: "WebSearch", description: "Search the web for pages", input_schema: {} },
    { name: "Read", description: "Read a file from disk", input_schema: {} },
  ];

  test("a multi-word query matches by keyword, not whole-string substring", () => {
    // "notebook jupyter" is not a literal substring of any name/description,
    // but both terms hit NotebookEdit.
    expect(keywordSearch(pool, "notebook jupyter").map((e) => e.name)).toEqual(["NotebookEdit"]);
  });

  test("ranks the strongest match first", () => {
    // "search web" hits WebSearch on both terms; "web" alone would also weakly
    // touch nothing else here.
    expect(keywordSearch(pool, "search web")[0]?.name).toBe("WebSearch");
  });

  test("a `+term` requires the term in the NAME", () => {
    // +web requires "web" in the name -> only WebSearch qualifies, even though
    // "search" also appears in its description.
    expect(keywordSearch(pool, "+web search").map((e) => e.name)).toEqual(["WebSearch"]);
  });

  test("returns nothing when no term matches", () => {
    expect(keywordSearch(pool, "kubernetes")).toEqual([]);
  });

  test("a regular-expression query matches by pattern", () => {
    expect(keywordSearch(pool, "^(Read|Task)$").map((e) => e.name)).toEqual(["Read"]);
    expect(keywordSearch(pool, "kubernetes|jupyter").map((e) => e.name)).toEqual(["NotebookEdit"]);
  });

  test("an invalid regular expression falls back to keyword terms", () => {
    expect(() => keywordSearch(pool, "(read|kubernetes")).not.toThrow();
    expect(keywordSearch(pool, "(read|kubernetes").map((e) => e.name)).toEqual(["Read"]);
  });
});

describe("deferred tool references", () => {
  test("loads EnterWorktree and ExitWorktree by exact select query", async () => {
    const hadEnter = toolRegistry.get("EnterWorktree") !== undefined;
    const hadExit = toolRegistry.get("ExitWorktree") !== undefined;
    if (!hadEnter) toolRegistry.registerWithNamespace("builtin", EnterWorktree);
    if (!hadExit) toolRegistry.registerWithNamespace("builtin", ExitWorktree);
    clearDeferredAnnouncements();
    try {
      const result = await ToolSearch.run(
        {
          id: "toolsearch-worktrees",
          name: "ToolSearch",
          input: { query: "select:EnterWorktree,ExitWorktree" },
        },
        {
          provider: "anthropic",
          model: "claude-haiku-5-5",
          effort: null,
          permissionMode: "default",
          sessionId: "toolsearch-worktrees",
          cwd: process.cwd(),
        },
      );
      expect(result.content).toEqual([
        { type: "tool_reference", tool_name: "EnterWorktree" },
        { type: "tool_reference", tool_name: "ExitWorktree" },
      ]);
      expect(activeDeferredToolNames()).toEqual(["EnterWorktree", "ExitWorktree"]);
    } finally {
      clearDeferredAnnouncements();
      if (!hadEnter) toolRegistry.unregister("EnterWorktree");
      if (!hadExit) toolRegistry.unregister("ExitWorktree");
    }
  });
});

describe("tools the request already declares", () => {
  const ctx = {
    provider: "zai",
    model: "glm-5-turbo",
    effort: null,
    permissionMode: "default",
    sessionId: "toolsearch-declared",
    cwd: process.cwd(),
  } as const;
  const search = (query: string, declared?: string[]) =>
    ToolSearch.run(
      { id: "toolsearch-declared", name: "ToolSearch", input: { query } },
      { ...ctx, ...(declared ? { declaredToolNames: new Set(declared) } : {}) },
    );

  test("finds an exact eager tool before matching descriptions of deferred tools", async () => {
    const existing = toolRegistry.get("Agent");
    if (!existing) {
      toolRegistry.registerWithNamespace("builtin", {
        schema: requireSchema("Agent"),
        async run(call) {
          return { tool_use_id: call.id, content: "fixture" };
        },
      });
    }
    try {
      clearDeferredAnnouncements();
      expect((await search("Agent", ["Agent", "ToolSearch"])).content).toEqual([
        { type: "tool_reference", tool_name: "Agent" },
      ]);
      expect((await search("  agent  ", ["Agent", "ToolSearch"])).content).toEqual([
        { type: "tool_reference", tool_name: "Agent" },
      ]);
      expect(activeDeferredToolNames()).toEqual([]);
    } finally {
      if (!existing) toolRegistry.unregister("Agent");
      clearDeferredAnnouncements();
    }
  });

  test("finds a request-specific tool by name instead of reporting it missing", async () => {
    clearDeferredAnnouncements();
    const declared = ["Read", "ToolSearch", "StructuredOutput"];
    expect((await search("StructuredOutput", declared)).content).toEqual([
      { type: "tool_reference", tool_name: "StructuredOutput" },
    ]);
    expect((await search("select:StructuredOutput", declared)).content).toEqual([
      { type: "tool_reference", tool_name: "StructuredOutput" },
    ]);
    // It is already declared, so nothing is announced for the next request.
    expect(activeDeferredToolNames()).toEqual([]);
  });

  test("keyword matches stay with deferred tools on every provider", async () => {
    for (const provider of ["zai", "anthropic"] as const) {
      clearDeferredAnnouncements();
      const result = await ToolSearch.run(
        { id: "toolsearch-visible", name: "ToolSearch", input: { query: "^(Agent|Task)$" } },
        { ...ctx, provider, declaredToolNames: new Set(["Agent", "ToolSearch"]) },
      );
      const names = Array.isArray(result.content)
        ? result.content.map((block) => ("tool_name" in block ? block.tool_name : ""))
        : [];
      expect(names).not.toContain("Agent");
    }
    clearDeferredAnnouncements();
  });

  test("still reports a name the request does not declare as missing", async () => {
    expect((await search("StructuredOutput")).content).toBe("No matching deferred tools found");
    expect((await search("select:Nope", ["Read"])).content).toBe(
      "No matching deferred tools found",
    );
  });
});

describe("MCP catalog permissions", () => {
  test("omits blanket-denied MCP tools from ToolSearch", async () => {
    const name = "mcp__github__delete_issue";
    const configDir = mkdtempSync(join(tmpdir(), "otherside-toolsearch-config-"));
    const workspace = mkdtempSync(join(tmpdir(), "otherside-toolsearch-workspace-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ permissions: { deny: [name] } }),
    );
    toolRegistry.registerWithNamespace("mcp:github", {
      schema: {
        name,
        description: "Delete a GitHub issue.",
        inputSchema: { type: "object", properties: {} },
      },
      async run(call) {
        return { tool_use_id: call.id, content: "" };
      },
    });

    try {
      const result = await ToolSearch.run(
        { id: "toolsearch-deny", name: "ToolSearch", input: { query: `select:${name}` } },
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: null,
          permissionMode: "default",
          sessionId: "toolsearch-deny",
          cwd: workspace,
        },
      );
      expect(result.content).toBe("No matching deferred tools found");

      writeFileSync(
        join(configDir, "settings.json"),
        JSON.stringify({ permissions: { ask: [name] } }),
      );
      const askResult = await ToolSearch.run(
        { id: "toolsearch-ask", name: "ToolSearch", input: { query: `select:${name}` } },
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: null,
          permissionMode: "default",
          sessionId: "toolsearch-ask",
          cwd: workspace,
        },
      );
      expect(askResult.content).toEqual([{ type: "tool_reference", tool_name: name }]);
    } finally {
      toolRegistry.unregister(name);
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(configDir);
      removeScratch(workspace);
    }
  });
});
