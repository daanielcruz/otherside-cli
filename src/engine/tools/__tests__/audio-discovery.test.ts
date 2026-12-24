import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { announceForkAvailability } from "@/engine/background/subagents/fork/compose.ts";
import { buildSubagentBaseDeclarations } from "@/engine/background/subagents/fork/declarations.ts";
import {
  resolveDefaultAllowSetForFork,
  resolveWorkflowAgentProfile,
} from "@/engine/background/subagents/fork/profile.ts";
import type { ForkSpec } from "@/engine/background/subagents/fork/types.ts";
import { buildProvider } from "@/engine/contract/build.ts";
import {
  getProviderConfig,
  registerProviderConfig,
  unregisterProviderConfig,
} from "@/engine/contract/registry.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { announceAvailability, sessionAvailability } from "@/engine/session/availability/index.ts";
import { AnalyzeAudio } from "@/engine/tools/builtins/audio/analyze-audio.ts";
import { ToolSearch } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import {
  announceDeferredTool,
  catalogSchemasForOverrides,
  clearDeferredAnnouncements,
  declaredSchemasForOverrides,
  isDeferredToolName,
} from "@/engine/tools/deferred.ts";
import { deferredToolNames } from "@/engine/tools/index.ts";
import * as registry from "@/engine/tools/registry.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import { clearAssembledTurn, setAssembledTurn } from "@/engine/translator/index.ts";
import { providerToolDeclarations } from "@/engine/translator/tools.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const provider = buildProvider(config);
const overrides = provider.deferredOverrides();
let root: string;
let previous: ReturnType<typeof getProviderConfig>;
let handlers: ReturnType<typeof registry.get>[];
const ctx: RequestContext = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: "high",
  sessionId: "audio-discovery",
  cwd: "/workspace",
  permissionMode: "default",
};
const supported = config.audioAnalysis?.models ?? [];
const SEARCH_DECLARATION = {
  name: "ToolSearch",
  description: ToolSearch.schema.description,
  input_schema: ToolSearch.schema.inputSchema,
};
function context(model = ctx.model): RequestContext {
  return { ...ctx, model, cwd: root };
}
function spec(context: RequestContext, inheritParentTurn = false): ForkSpec {
  return {
    ctx: context,
    name: "audio-worker",
    body: "Analyze audio.",
    allowSet: null,
    prompt: "Transcribe.",
    allowNestedAgents: true,
    inheritParentTurn,
  };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "audio-discovery-"));
  previous = getProviderConfig("antigravity");
  registerProviderConfig(config);
  handlers = [registry.get("AnalyzeAudio"), registry.get("ToolSearch")];
  registry.register(AnalyzeAudio);
  registry.register(ToolSearch);
  clearDeferredAnnouncements();
});
afterEach(() => {
  if (previous) registerProviderConfig(previous);
  else unregisterProviderConfig("antigravity");
  for (const [index, name] of ["AnalyzeAudio", "ToolSearch"].entries()) {
    const handler = handlers[index];
    if (handler) registry.register(handler);
    else registry.unregister(name);
  }
  clearDeferredAnnouncements();
  clearAssembledTurn(ctx.sessionId);
  removeScratch(root);
});

describe("route-scoped audio discovery", () => {
  test("deferred identity does not depend on availability or registration", () => {
    expect(isDeferredToolName("AnalyzeAudio")).toBe(true);
    expect(deferredToolNames()).not.toContain("AnalyzeAudio");
    expect(catalogSchemasForOverrides(overrides).map((schema) => schema.name)).not.toContain(
      "AnalyzeAudio",
    );
  });
  test("all exact supported ids share the catalog, declaration and reminder gate", () => {
    announceDeferredTool("AnalyzeAudio");
    for (const model of supported) {
      const route = context(model);
      expect(deferredToolNames(route)).toContain("AnalyzeAudio");
      expect(
        catalogSchemasForOverrides(overrides, undefined, route).map((schema) => schema.name),
      ).toContain("AnalyzeAudio");
      expect(
        providerToolDeclarations(provider, undefined, { model }).map((tool) => tool.name),
      ).toContain("AnalyzeAudio");
      expect(
        declaredSchemasForOverrides(overrides, new Set(["AnalyzeAudio"]), undefined, route).map(
          (tool) => tool.name,
        ),
      ).toContain("AnalyzeAudio");
    }
  });
  test("loaded history cannot expose audio on Hydrogen, Neon, Argon, Claude, another provider, or no route", async () => {
    announceDeferredTool("AnalyzeAudio");
    for (const model of [
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-argon",
      "claude-opus-5-5",
      "gemini-4-carbon-high-extra",
    ]) {
      expect(deferredToolNames(context(model))).not.toContain("AnalyzeAudio");
      expect(
        providerToolDeclarations(provider, undefined, { model }).map((tool) => tool.name),
      ).not.toContain("AnalyzeAudio");
      const result = await ToolSearch.run(
        { id: "search", name: "ToolSearch", input: { query: "select:AnalyzeAudio" } },
        { ...context(model), declaredToolNames: new Set(["AnalyzeAudio"]) },
      );
      expect(result.content).toBe("No matching deferred tools found");
    }
    expect(providerToolDeclarations(provider).map((tool) => tool.name)).not.toContain(
      "AnalyzeAudio",
    );
    expect(deferredToolNames({ provider: "codex", model: ctx.model })).not.toContain(
      "AnalyzeAudio",
    );
    const crossProvider = await ToolSearch.run(
      { id: "search", name: "ToolSearch", input: { query: "AnalyzeAudio" } },
      { ...context(), provider: "codex", declaredToolNames: new Set(["AnalyzeAudio"]) },
    );
    expect(crossProvider.content).toBe("No matching deferred tools found");
  });
  test.each([
    "AnalyzeAudio",
    "select:AnalyzeAudio",
    "audio transcribe",
  ])("ToolSearch loads audio via %s only on the supported route", async (query) => {
    const result = await ToolSearch.run(
      { id: "search", name: "ToolSearch", input: { query } },
      context(),
    );
    expect(result.content).toEqual([{ type: "tool_reference", tool_name: "AnalyzeAudio" }]);
  });
  test("fork scope restrictions still apply to exact selection", async () => {
    const result = await ToolSearch.run(
      { id: "search", name: "ToolSearch", input: { query: "select:AnalyzeAudio" } },
      { ...context(), forkAllowSet: new Set(["Read"]) },
    );
    expect(result.content).toBe("No matching deferred tools found");
  });
  test("main availability notices follow the request route and stale schema references go", () => {
    for (const model of [ctx.model, "gemini-4-hydrogen"]) {
      const history: Message[] = [
        { role: "user", content: [{ type: "text", text: "Transcribe." }] },
      ];
      announceAvailability(history, sessionAvailability(context(model), ["ToolSearch"]));
      expect(JSON.stringify(history).includes("AnalyzeAudio")).toBe(model === ctx.model);
    }
    announceDeferredTool("AnalyzeAudio");
    const history: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "prior-search",
            content: [{ type: "tool_reference", tool_name: "AnalyzeAudio" }],
          },
        ],
      },
    ];
    const changed = assembleProviderTurn({
      ctx: context("gemini-4-hydrogen"),
      provider,
      config: DEFAULT_CONFIG,
      injections: makeQueue(),
      messages: history,
    });
    expect(JSON.stringify(changed.messages)).not.toContain('"tool_name":"AnalyzeAudio"');
    expect(changed.tools.some((tool) => tool.name === "AnalyzeAudio")).toBe(false);
  });
  test("fresh, inherited and workflow profiles honor their own route", () => {
    announceDeferredTool("AnalyzeAudio");
    announceDeferredTool("AnalyzeAudio", "audio-worker");
    setAssembledTurn(ctx.sessionId, {
      harness: {
        layers: [],
        combined: "",
        systemBlocks: [],
        userPrepend: [],
        midSystemPromotion: "off",
      },
      tools: providerToolDeclarations(provider, undefined, { model: ctx.model }),
      route: { provider: ctx.provider, model: ctx.model },
    });
    for (const model of [ctx.model, "gemini-4-hydrogen"]) {
      const route = { ...context(model), agentOwnerId: "audio-worker" };
      const expected = model === ctx.model;
      for (const inherit of [false, true]) {
        const built = buildSubagentBaseDeclarations(spec(route, inherit), route);
        expect(built.declarations.some((tool) => tool.name === "AnalyzeAudio")).toBe(expected);
      }
      expect(resolveDefaultAllowSetForFork("subagent", route).has("AnalyzeAudio")).toBe(expected);
      const profile = resolveWorkflowAgentProfile(undefined, route);
      expect(profile.ok && profile.allowSet?.has("AnalyzeAudio")).toBe(expected);
      const fork: Message[] = [{ role: "user", content: [{ type: "text", text: "Transcribe." }] }];
      announceForkAvailability(fork, route, spec(route), [{ ...SEARCH_DECLARATION }]);
      expect(JSON.stringify(fork).includes("AnalyzeAudio")).toBe(expected);
    }
  });
});
