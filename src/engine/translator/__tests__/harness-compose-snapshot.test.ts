import { describe, expect, it } from "bun:test";
import { type LayerContext } from "@/harness/composer/injections.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { compose, defaultStack } from "@/harness/composer.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";

function sampleContext(): LayerContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "sess-fixture",
    cwd: "/tmp/fixture",
    config: DEFAULT_CONFIG,
    outputStyle: null,
    multiProvider: false,
    injections: makeQueue(),
    emitAgentListing: true,
    promoteMidSystem: true,
    supportsMidSystem: true,
    midSystemWording: true,
    lean: false,
    modelFamily: "other" as const,
    modelSections: [],
    confirmsRiskyActions: true,
    currentDate: "2026-06-22",
    gitStatus: "On branch main",
    modelDisplayName: "Opus 5.5",
    availableModels: [],
    knowledgeCutoff: "June 2026",
    agentRows: [
      {
        agentType: "Explore",
        whenToUse: "Read-only search agent",
        whenToUseLean: "Search agent",
        toolsLabel: "Read, Grep",
      },
      { agentType: "Plan", whenToUse: "Architect agent", toolsLabel: "*" },
    ],
    memorySection: "# otherside\nProject instructions here.",
    projectMemorySection: "# otherside\nProject instructions here.",
    skillListing: [
      { name: "verify", description: "Verify a change works.", builtin: true },
      { name: "loop", description: "Run a prompt on an interval.", builtin: false },
    ],
  };
}

function blockText(blocks: { text: string }[], match: string): string | undefined {
  return blocks.find((b) => b.text.includes(match))?.text;
}

describe("harness compose snapshot", () => {
  const ctx = sampleContext();
  const harness = compose(defaultStack(), ctx);
  const allBlocks = [
    ...harness.systemBlocks,
    ...(harness.midSystemBlocks ?? []),
    ...harness.userPrepend,
  ];

  it("env-info renders model description and cutoff without tier doctrine", () => {
    const env = blockText(harness.systemBlocks, "# Environment");
    expect(env).toBeDefined();
    expect(env).toContain(
      " - You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.",
    );
    expect(env).toContain(" - Assistant knowledge cutoff is June 2026.");
    expect(env).not.toContain("Models on this provider, by tier");
    expect(env).toContain(
      " - otherside is available as a CLI in the terminal, with a companion mobile app (iOS/Android) for remote pairing and steering sessions on the go.",
    );
  });

  it("agent-listing renders ctx rows verbatim", () => {
    // The rig promotes with the unwrap set on, so promoted blocks carry the
    // reminder content bare — the composer resolved the wrapper.
    const agents = blockText(allBlocks, "Available agent types for the Agent tool:");
    expect(agents).toBe(
      "Available agent types for the Agent tool:\n- Explore: Read-only search agent (Tools: Read, Grep)\n- Plan: Architect agent (Tools: *)\n\nWhen you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently.",
    );
  });

  it("skills reminder renders ctx skill listing", () => {
    const skills = blockText(allBlocks, "The following skills are available");
    expect(skills).toBe(
      "The following skills are available for use with the Skill tool:\n\n- verify: Verify a change works.\n- loop: Run a prompt on an interval.",
    );
  });

  it("loadable tools and server instructions stay out of the harness", () => {
    // They reach the model as notices at the end of the conversation, so a
    // catalog change never rewrites the opening of a request.
    expect(blockText(allBlocks, "deferred tools are now available")).toBeUndefined();
    expect(blockText(allBlocks, "MCP Server Instructions")).toBeUndefined();
    expect(harness.layers.map((layer) => layer.name)).not.toContain("deferred-tools");
  });

  it("user-context renders memory and git status from ctx", () => {
    const user = blockText(harness.userPrepend, "# gitStatus");
    expect(user).toBe("# otherside\nProject instructions here.\n# gitStatus\nOn branch main");
  });

  it("git status stays out of the system prompt", () => {
    expect(blockText(harness.systemBlocks, "gitStatus")).toBeUndefined();
  });

  it("the date is announced on its own, after the other reminders", () => {
    expect(harness.midSystemBlocks?.at(-1)?.text).toBe("Today's date is 2026-06-22.");
    expect(blockText(harness.userPrepend, "currentDate")).toBeUndefined();
  });
});
