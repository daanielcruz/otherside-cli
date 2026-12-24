import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveImageGeneratorProvider } from "@/engine/providers/image-generation.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  clearDeferredAnnouncements,
  forceAnnounceDeferredTool,
  pruneAnnouncedMcpTools,
} from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as toolRegistry from "@/engine/tools/registry.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import { providerToolDeclarations, providerToolDescription } from "@/engine/translator/tools.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { hasCredentialSync } from "@/kernel/storage/credentials.ts";

beforeAll(() => {
  registerAllBuiltins();
});

function withFakeCredentials<T>(credentials: Record<string, unknown>, fn: () => T): T {
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  const configDir = mkdtempSync(join(tmpdir(), "otherside-tools-roster-"));
  writeFileSync(join(configDir, "credentials.json"), JSON.stringify(credentials));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  try {
    return fn();
  } finally {
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(configDir);
  }
}

function assembledAgentDescription(
  ctxOverrides: Partial<RequestContext>,
  config: UserConfig = DEFAULT_CONFIG,
): string {
  return assembledToolDescription("Agent", ctxOverrides, config);
}

function assembledToolDescription(
  name: string,
  ctxOverrides: Partial<RequestContext>,
  config: UserConfig = DEFAULT_CONFIG,
): string {
  const ctx: RequestContext = {
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: null,
    permissionMode: "default",
    sessionId: "tool-description-fixture",
    cwd: process.cwd(),
    agentic: true,
    ...ctxOverrides,
  };
  const turn = assembleProviderTurn({
    ctx,
    provider: providers.get("anthropic"),
    messages: [],
    injections: makeQueue(),
    config,
    currentDate: "2026-07-12",
    gitStatus: "On branch main",
  });
  const tool = turn.tools.find((candidate) => candidate.name === name);
  expect(tool).toBeDefined();
  return tool!.description;
}

describe("harness channel wording in tool descriptions", () => {
  const described = (name: string, providerId: "anthropic" | "codex", model: string) => {
    const schema = toolRegistry.list().find((handler) => handler.schema.name === name)?.schema;
    expect(schema).toBeDefined();
    return providerToolDescription(schema!, { providerId, model });
  };

  it("names messages from the system to a model that receives system turns", () => {
    expect(described("Skill", "anthropic", "claude-sonnet-5-5")).toContain(
      "Available skills appear in a listing from the system with one-line descriptions.",
    );
    expect(described("Agent", "anthropic", "claude-sonnet-5-5")).toContain(
      "Available agent types are listed in messages from the system in the conversation.",
    );
    expect(described("ToolSearch", "anthropic", "claude-sonnet-5-5")).toContain(
      "Deferred tools appear by name in a message from the system.",
    );
    for (const name of ["Skill", "Agent", "ToolSearch"]) {
      expect(described(name, "anthropic", "claude-sonnet-5-5")).not.toContain("system-reminder");
    }
  });

  it("keeps the reminder-tag wording for Opus 4.8 and for routes without system turns", () => {
    expect(described("Skill", "anthropic", "claude-opus-4-8")).toContain(
      "Available skills appear in a system-reminder listing",
    );
    expect(described("ToolSearch", "codex", "gpt-5.5")).toContain(
      "Deferred tools appear by name in <system-reminder> messages.",
    );
  });
});

describe("provider tool declarations", () => {
  it("declares ToolSearch with only the query required, its result count defaulting to 5", () => {
    withFakeCredentials({}, () => {
      const toolSearch = providerToolDeclarations(providers.get("anthropic"), DEFAULT_CONFIG).find(
        (tool) => tool.name === "ToolSearch",
      );
      const schema = toolSearch?.input_schema as {
        required?: string[];
        properties?: { max_results?: { default?: number } };
      };
      expect(schema.required).toEqual(["query"]);
      expect(schema.properties?.max_results?.default).toBe(5);
    });
  });

  it("eagerly declares available deferred schemas for one request without changing discovery state", () => {
    withFakeCredentials({}, () => {
      const provider = providers.get("anthropic");
      const before = activeDeferredToolNames();
      const eager = providerToolDeclarations(provider, DEFAULT_CONFIG, {
        eagerTools: true,
        model: "claude-opus-5-5",
      });
      expect(eager.some((tool) => tool.name === "NotebookEdit")).toBe(true);
      expect(
        eager.some((tool) => tool.name === "ToolSearch" || tool.name === "DeferredToolPlaceholder"),
      ).toBe(false);
      expect(eager.some((tool) => tool.defer_loading)).toBe(false);
      expect(eager.some((tool) => tool.name === "GenerateImage")).toBe(false);
      expect(activeDeferredToolNames()).toEqual(before);
      expect(
        providerToolDeclarations(provider, DEFAULT_CONFIG).some(
          (tool) => tool.name === "ToolSearch",
        ),
      ).toBe(true);
    });
  });

  it("passes request-local eager declarations through turn assembly", () => {
    withFakeCredentials({}, () => {
      const turn = assembleProviderTurn({
        ctx: {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: null,
          permissionMode: "default",
          sessionId: "eager-tools-fixture",
          cwd: process.cwd(),
        },
        provider: providers.get("anthropic"),
        messages: [],
        injections: makeQueue(),
        config: DEFAULT_CONFIG,
        eagerTools: true,
      });
      expect(turn.tools.some((tool) => tool.name === "NotebookEdit")).toBe(true);
      expect(turn.tools.some((tool) => tool.name === "ToolSearch" || tool.defer_loading)).toBe(
        false,
      );
    });
  });

  it("declares GenerateImage for authenticated selected generators", () => {
    const config = { ...DEFAULT_CONFIG, imageGenProvider: "codex" as const };

    withFakeCredentials(
      {
        xai: {
          accessToken: "fake-xai-access",
          refreshToken: "fake-xai-refresh",
          expiresAt: 1_800_000_000_000,
        },
        codex: {
          accessToken: "fake-codex-access",
          refreshToken: "fake-codex-refresh",
          expiresAt: 1_800_000_000_000,
        },
        antigravity: {
          accessToken: "fake-antigravity-access",
          refreshToken: "fake-antigravity-refresh",
          expiresAt: 1_800_000_000_000,
        },
      },
      () => {
        expect(hasCredentialSync("xai")).toBe(true);
        for (const providerId of ["xai", "codex", "antigravity"] as const) {
          const tools = providerToolDeclarations(providers.get(providerId), config);
          expect(tools.map((tool) => tool.name)).toContain("GenerateImage");
          expect(resolveImageGeneratorProvider(config, providerId)).toBe(providerId);
        }
        expect(
          providerToolDeclarations(providers.get("anthropic"), config).map((tool) => tool.name),
        ).toContain("GenerateImage");
      },
    );

    withFakeCredentials({}, () => {
      expect(hasCredentialSync("xai")).toBe(false);
      const tools = providerToolDeclarations(providers.get("xai"), config);
      expect(tools.map((tool) => tool.name)).not.toContain("GenerateImage");
    });
  });

  it("declares MiniMax and Z.AI image generation only when chosen and logged in", () => {
    const credentials = { minimax: { apiKey: "fake-minimax-key" }, zai: { apiKey: "fake-zai" } };
    const names = (providerId: "minimax" | "zai" | "anthropic", config: UserConfig) =>
      providerToolDeclarations(providers.get(providerId), config).map((tool) => tool.name);

    withFakeCredentials(credentials, () => {
      expect(names("minimax", DEFAULT_CONFIG)).not.toContain("GenerateImage");
      expect(names("zai", DEFAULT_CONFIG)).not.toContain("GenerateImage");
      expect(names("anthropic", { ...DEFAULT_CONFIG, imageGenProvider: "minimax" })).toContain(
        "GenerateImage",
      );
      expect(names("minimax", { ...DEFAULT_CONFIG, imageGenProvider: "zai" })).toContain(
        "GenerateImage",
      );
    });

    withFakeCredentials({}, () => {
      expect(names("anthropic", { ...DEFAULT_CONFIG, imageGenProvider: "minimax" })).not.toContain(
        "GenerateImage",
      );
    });
  });

  it("exposes the native generator even if the saved fallback is signed out", () => {
    withFakeCredentials(
      { codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 } },
      () => {
        const config = { ...DEFAULT_CONFIG, jobs: { imageGeneration: ["xai"] } };
        const tools = providerToolDeclarations(providers.get("codex"), config);
        expect(tools.map((tool) => tool.name)).toContain("GenerateImage");
        expect(resolveImageGeneratorProvider(config, "codex")).toBe("codex");
      },
    );
  });

  it("adds the Anthropic deferred-tool placeholder in reference order", () => {
    const tools = providerToolDeclarations(providers.get("anthropic"));

    expect(tools.map((tool) => tool.name)).toEqual([
      "Agent",
      "AskUserQuestion",
      "Bash",
      "Edit",
      "ListAgents",
      "Read",
      "ReportFindings",
      "ScheduleWakeup",
      "Skill",
      "ToolSearch",
      "DeferredToolPlaceholder",
      "Write",
    ]);
    expect(tools.find((tool) => tool.name === "DeferredToolPlaceholder")).toEqual({
      name: "DeferredToolPlaceholder",
      description:
        "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
      input_schema: { type: "object", properties: {} },
      defer_loading: true,
    });
    const agent = tools.find((tool) => tool.name === "Agent");
    expect(agent?.input_schema.properties).not.toHaveProperty("mode");
    const disabledProperties = agent?.input_schema.properties as
      | Record<string, unknown>
      | undefined;
    const disabledModel = disabledProperties?.model as { description?: string } | undefined;
    expect(disabledModel?.description).toContain("current provider");
    expect(disabledModel?.description).toContain("Takes precedence");
    expect(disabledModel?.description).toContain("fork");
    expect(disabledModel?.description).not.toContain("ANOTHER provider");
    expect(disabledModel?.description).not.toContain("provider together with model");

    const defaultTools = providerToolDeclarations(providers.get("anthropic"), {
      ...DEFAULT_CONFIG,
      multiProvider: true,
    });
    const defaultProperties = defaultTools.find((tool) => tool.name === "Agent")?.input_schema
      .properties as Record<string, unknown> | undefined;
    const defaultModel = defaultProperties?.model as { description?: string } | undefined;
    expect(defaultModel?.description).toContain("ANOTHER provider");
  });

  it("does not infer Workflow access from history or eager tool loading", () => {
    const provider = providers.get("anthropic");
    const config = { ...DEFAULT_CONFIG, enableWorkflows: false };
    const names = (workflowRequested: boolean) =>
      providerToolDeclarations(provider, config, {
        workflowRequested,
        eagerTools: true,
        messages: [{ role: "user", content: [{ type: "text", text: "ultra" }] }],
      }).map((tool) => tool.name);
    expect(names(true)).toContain("Workflow");
    expect(names(false)).not.toContain("Workflow");
    expect(config.enableWorkflows).toBe(false);
  });

  it("adds workflow-size guidance only to Workflow declarations", () => {
    const unrestricted = providerToolDeclarations(providers.get("anthropic"), {
      ...DEFAULT_CONFIG,
      enableWorkflows: true,
      workflowSizeGuideline: "unrestricted",
    });
    const small = providerToolDeclarations(providers.get("anthropic"), {
      ...DEFAULT_CONFIG,
      enableWorkflows: true,
      workflowSizeGuideline: "small",
    });
    const description = (tools: typeof small, name: string) =>
      tools.find((tool) => tool.name === name)?.description;

    expect(description(small, "Workflow")).toContain(
      "A workflow size guideline is configured for this session: small — keep workflows under 5 agents.",
    );
    expect(description(unrestricted, "Workflow")).not.toContain("workflow size guideline");
    expect(description(small, "Agent")).toBe(description(unrestricted, "Agent"));
    expect(description(small, "Agent")).not.toContain("workflow size guideline");
  });

  it("marks ToolSearch-loaded worktree schemas as deferred on the Anthropic wire", () => {
    clearDeferredAnnouncements();
    try {
      announceDeferredTool("EnterWorktree");
      announceDeferredTool("ExitWorktree");
      const tools = providerToolDeclarations(providers.get("anthropic"));
      const enter = tools.find((tool) => tool.name === "EnterWorktree");
      const exit = tools.find((tool) => tool.name === "ExitWorktree");
      expect(enter?.defer_loading).toBe(true);
      expect(exit?.defer_loading).toBe(true);
      expect(enter?.input_schema).toHaveProperty("properties.name");
      expect(exit?.input_schema).toHaveProperty("required", ["action"]);
    } finally {
      clearDeferredAnnouncements();
    }
  });

  it("eagerly declares only EnterWorktree in a background session", () => {
    const previous = process.env.CLAUDE_CODE_SESSION_KIND;
    clearDeferredAnnouncements();
    try {
      process.env.CLAUDE_CODE_SESSION_KIND = "bg";
      const tools = providerToolDeclarations(providers.get("anthropic"));
      expect(tools.find((tool) => tool.name === "EnterWorktree")?.defer_loading).toBeUndefined();
      expect(tools.map((tool) => tool.name)).not.toContain("ExitWorktree");
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_KIND;
      else process.env.CLAUDE_CODE_SESSION_KIND = previous;
      clearDeferredAnnouncements();
    }
  });

  it("keeps the same roster without the placeholder for non-Anthropic declarations", () => {
    const tools = providerToolDeclarations(providers.get("codex"));

    expect(tools.map((tool) => tool.name)).toEqual([
      "Agent",
      "AskUserQuestion",
      "Bash",
      "Edit",
      "ListAgents",
      "Read",
      "ReportFindings",
      "ScheduleWakeup",
      "Skill",
      "ToolSearch",
      "Write",
    ]);
  });

  it("exposes remote isolation only to Anthropic", () => {
    const anthropic = providerToolDeclarations(providers.get("anthropic"));
    const anthropicAgent = anthropic.find((tool) => tool.name === "Agent");
    const anthropicProperties = anthropicAgent?.input_schema.properties as
      | Record<string, unknown>
      | undefined;
    const anthropicIsolation = anthropicProperties?.isolation as {
      description?: string;
      type?: string;
      enum?: string[];
    };
    expect(anthropicIsolation).toEqual({
      description:
        'Isolation mode. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo. "remote" launches the agent in a remote cloud environment (always runs in background; availability is gated).',
      type: "string",
      enum: ["worktree", "remote"],
    });

    const codex = providerToolDeclarations(providers.get("codex"));
    const codexAgent = codex.find((tool) => tool.name === "Agent");
    const codexProperties = codexAgent?.input_schema.properties as
      | Record<string, unknown>
      | undefined;
    const codexIsolation = codexProperties?.isolation as {
      description?: string;
      enum?: string[];
    };
    expect(codexIsolation.enum).toEqual(["worktree"]);
    expect(codexIsolation.description).not.toContain("remote");
  });

  it("builds the Agent background field from the current env on every request", () => {
    const key = "OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND";
    const original = process.env[key];
    try {
      delete process.env[key];
      const enabled = providerToolDeclarations(providers.get("anthropic"));
      const enabledAgent = enabled.find((tool) => tool.name === "Agent");
      expect(enabledAgent?.input_schema.properties).not.toHaveProperty("run_in_background");

      process.env[key] = "1";
      const disabled = providerToolDeclarations(providers.get("anthropic"));
      const disabledAgent = disabled.find((tool) => tool.name === "Agent");
      expect(disabledAgent?.input_schema.properties).toHaveProperty("run_in_background");
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  it("keeps fork guidance by default for the main agent", () => {
    const tools = providerToolDeclarations(providers.get("anthropic"));
    const description = tools.find((tool) => tool.name === "Agent")?.description;

    expect(description).toContain("## When to fork");
    expect(description).toContain("Don't peek");
  });

  it("strips only fork guidance for a subagent", () => {
    const tools = providerToolDeclarations(providers.get("anthropic"), undefined, {
      mainAgent: false,
    });
    const description = tools.find((tool) => tool.name === "Agent")?.description;

    expect(description).not.toContain("## When to fork");
    expect(description).not.toContain("Don't peek");
    expect(description).not.toContain("Writing a fork prompt");
    expect(description).toContain("**Don't race**");
    expect(description).toContain("## Background execution");
    expect(description).toContain("## Writing the prompt");
  });

  it("derives main-agent status from both request-context signals", () => {
    const mainDescription = assembledAgentDescription({});
    expect(mainDescription).toContain("## When to fork");
    expect(mainDescription).toContain("Don't peek");

    for (const ctxOverrides of [
      { agentOwnerId: "named-subagent" },
      { isForkChild: true },
    ] satisfies Partial<RequestContext>[]) {
      const subagentDescription = assembledAgentDescription(ctxOverrides);
      expect(subagentDescription).not.toContain("## When to fork");
      expect(subagentDescription).not.toContain("Don't peek");
      expect(subagentDescription).not.toContain("Writing a fork prompt");
      expect(subagentDescription).toContain("**Don't race**");
      expect(subagentDescription).toContain("## Background execution");
      expect(subagentDescription).toContain("## Writing the prompt");
    }
  });

  it("opens When to use with what an agent costs for Sonnet 5.5 and Haiku 5.5 only", () => {
    const costFirst = "A fresh agent costs more than it looks.";
    const standard = "Reach for this when the task matches an available agent type";
    for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      const description = assembledAgentDescription({ model });
      expect(description).toContain(costFirst);
      expect(description).toContain("When in doubt, don't spawn.");
      expect(description).toContain(
        "you do not understand the task well enough to hand it off.\n\n- The agent's final report isn't shown to the user — relay what matters.",
      );
      expect(description).not.toContain(standard);
    }
    const opus = assembledAgentDescription({ model: "claude-opus-5-5" });
    expect(opus).toContain(standard);
    expect(opus).not.toContain(costFirst);
    // The full prompt tier carries no "When to use" section at all.
    expect(assembledAgentDescription({ model: "claude-sonnet-5" })).not.toContain(costFirst);
  });

  it("tells only the main agent that a fork ignores the effort parameter", () => {
    const forkNote = 'Ignored for subagent_type: "fork": a fork runs at your own effort.';
    const effortOf = (mainAgent: boolean): string | undefined => {
      const agent = providerToolDeclarations(providers.get("anthropic"), undefined, {
        mainAgent,
      }).find((tool) => tool.name === "Agent");
      const properties = agent?.input_schema.properties as Record<string, { description: string }>;
      return properties.effort?.description;
    };
    expect(effortOf(true)).toEndWith(` ${forkNote}`);
    expect(effortOf(false)).toStartWith("Reasoning effort for this agent.");
    expect(effortOf(false)).not.toContain(forkNote);
  });

  it("drops announced MCP tools removed during a runtime refresh", () => {
    const retained = "mcp__playwright__navigate";
    const removed = "mcp__playwright__screenshot";
    clearDeferredAnnouncements();
    forceAnnounceDeferredTool(retained);
    forceAnnounceDeferredTool(removed, "fork-1");

    pruneAnnouncedMcpTools(new Set([retained]));

    expect(activeDeferredToolNames()).toEqual([retained]);
    expect(activeDeferredToolNames("fork-1")).toEqual([]);
  });

  it("omits blanket-denied active MCP schemas while retaining ask-only schemas", () => {
    const name = "mcp__github__delete_issue";
    const previousAnnouncements = activeDeferredToolNames();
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
    announceDeferredTool(name);

    try {
      const askAndDeny = providerToolDeclarations(providers.get("anthropic"), undefined, {
        permissionRules: [
          {
            source: "userSettings",
            ruleBehavior: "ask",
            ruleValue: { toolName: name },
          },
          {
            source: "userSettings",
            ruleBehavior: "deny",
            ruleValue: { toolName: name },
          },
        ],
      });
      expect(askAndDeny.map((tool) => tool.name)).not.toContain(name);

      const askOnly = providerToolDeclarations(providers.get("anthropic"), undefined, {
        permissionRules: [
          {
            source: "userSettings",
            ruleBehavior: "ask",
            ruleValue: { toolName: name },
          },
        ],
      });
      expect(askOnly.map((tool) => tool.name)).toContain(name);
    } finally {
      toolRegistry.unregister(name);
      clearDeferredAnnouncements();
      for (const announcement of previousAnnouncements) forceAnnounceDeferredTool(announcement);
    }
  });
});

describe("Bash description in yolo", () => {
  it("keeps steering Opus 5.5 toward the dedicated file tools", () => {
    const bash = assembledToolDescription("Bash", {
      model: "claude-opus-5-5",
      sessionId: "bash-yolo-opus",
      permissionMode: "yolo",
    });
    expect(bash).toContain("IMPORTANT: Avoid using this tool to run");
  });
});
