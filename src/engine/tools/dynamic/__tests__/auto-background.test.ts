import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AGENT_INPUT_SCHEMA_SHARED,
  AgentSchema,
  buildAgentInputSchema,
} from "@/engine/tools/dynamic/Agent.ts";
import { buildAgentDescription } from "@/harness/tools/Agent/description.ts";
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";

const FOREGROUND_PARAM_TEXT =
  "Set to true to run this agent in the background. You will be automatically notified when it completes — do not poll or sleep waiting on it. Defaults to false (foreground): the tool returns the agent's result inline so you can use it immediately.";

const ENV_KEYS = ["OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND"] as const;

const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe("isAgentAutoBackgroundEnabled", () => {
  test("defaults to enabled", () => {
    expect(isAgentAutoBackgroundEnabled()).toBe(true);
  });

  test("OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND=1 disables", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    expect(isAgentAutoBackgroundEnabled()).toBe(false);
  });
});

describe("Agent description background default", () => {
  test("swaps the section to background semantics when env is unset", () => {
    const description = buildAgentDescription();
    expect(description).toContain("## Background execution");
    expect(description).toContain("always run in the **background**");
    expect(description).toContain("only a receipt");
    expect(description).not.toContain("## Foreground vs background");
    expect(description).not.toContain("By default an agent runs in the **foreground**");
  });

  test("never names run_in_background while the schema omits it", () => {
    for (const lean of [true, false]) {
      for (const mainAgent of [true, false]) {
        expect(buildAgentDescription({ lean, mainAgent })).not.toContain("run_in_background");
      }
    }
  });

  test("the lean description keeps the parameter when auto-background is disabled", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    expect(buildAgentDescription({ lean: true })).toContain("`run_in_background: true`");
  });

  test("full-tier usage bullet is swapped too", () => {
    const description = buildAgentDescription({ lean: false });
    expect(description).toContain("- **Background execution**:");
    expect(description).not.toContain("Use foreground (default)");
  });

  test("keeps foreground text when auto-background is disabled", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    const description = buildAgentDescription();
    expect(description).toContain("## Foreground vs background");
    expect(description).toContain("By default an agent runs in the **foreground**");
    expect(description).not.toContain("## Background execution");
  });

  test("disabled path is byte-identical for the full-tier bullet", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    const description = buildAgentDescription({ lean: false });
    expect(description).toContain("Use foreground (default)");
    expect(description).not.toContain("- **Background execution**:");
  });

  test("subagent filtering preserves the generic foreground section", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    const description = buildAgentDescription({ mainAgent: false });
    expect(description).toContain("## Foreground vs background");
    expect(description).toContain("## Writing the prompt");
    expect(description).not.toContain("## When to fork");
    expect(description).not.toContain("Don't peek");
    expect(description).not.toContain("Don't race");
    expect(description).not.toContain("Writing a fork prompt");
  });
});

function agentDescriptions(mainAgent: boolean) {
  return [
    buildAgentDescription({ mainAgent }),
    buildAgentDescription({ mainAgent, delegationCostFirst: true }),
    buildAgentDescription({ mainAgent, lean: false }),
  ];
}

describe("Agent delegation guide", () => {
  test.each([true, false])("includes one guide and a background example (main: %p)", (main) => {
    for (const text of agentDescriptions(main)) {
      expect(text.match(/## Writing the prompt/g)).toHaveLength(1);
      expect(text.match(/Example usage:/g)).toHaveLength(1);
      expect(text.includes("## When to fork")).toBe(main);
      expect(text).not.toContain("{{");
      expect(text).not.toContain("run_in_background");
      expect(text).not.toMatch(/(?:returned to you|comes back) as the tool result/);
      expect(text).toContain("only a receipt");
      expect(text).toMatch(
        /audit running\.[\s\S]*later turn — completion notification.*\nassistant: Audit's back/,
      );
    }
  });

  test("the audit explicitly opts into notifications when foreground is the default", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    for (const text of agentDescriptions(true)) {
      expect(text).toContain("returns the agent's result inline");
      expect(text).toContain("only a launch receipt");
      expect(text).toContain(
        'run_in_background: true,\n  description: "Branch ship-readiness audit"',
      );
    }
  });
});

test("the shared Agent schema keeps default model guidance and the full option set", () => {
  expect(AgentSchema.inputSchema).toBe(AGENT_INPUT_SCHEMA_SHARED);
  const { properties } = AgentSchema.inputSchema;
  expect(properties).toHaveProperty("run_in_background");
  expect(properties.model.description.match(/more expensive model/g)).toHaveLength(1);
  expect(buildAgentInputSchema("anthropic", true)).toHaveProperty(
    "properties.model",
    properties.model,
  );
});

test.each([
  false,
  true,
])("Agent.model explains cost and routing with Multi-provider on: %p", (multiProvider) => {
  const routing = multiProvider
    ? /bare model id never routes cross-provider.*user approves the extra cost/
    : /current provider.*Not valid for subagent_type: "fork"/;
  const schema = buildAgentInputSchema("anthropic", multiProvider);
  const cost =
    /more expensive model only when explicitly requested by the user, an applicable instruction, or a skill/;
  expect(schema).toHaveProperty("properties.model.type", "string");
  expect(schema).toHaveProperty("properties.model.description", expect.stringMatching(cost));
  expect(schema).toHaveProperty("properties.model.description", expect.stringMatching(routing));
});

describe("run_in_background wire schema", () => {
  test("omits the field while auto-background is enabled", () => {
    const schema = buildAgentInputSchema();
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.run_in_background).toBeUndefined();
  });

  test("restores the normal field when auto-background is disabled", () => {
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    const schema = buildAgentInputSchema();
    const properties = schema.properties as Record<string, { description?: string }>;
    expect(properties.run_in_background?.description).toBe(FOREGROUND_PARAM_TEXT);
  });
});
