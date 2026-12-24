import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { registerBundledSkills } from "@/engine/corpus.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import * as skills from "@/engine/skills/registry.ts";
import { INLINE_OUTPUT_CHARACTER_LIMIT } from "@/engine/tool-output-archive/contract.ts";
import { Skill } from "@/engine/tools/builtins/skill.ts";
import workflowTool from "@/harness/tools/Workflow/tool.json" with { type: "json" };
import { buildWorkflowDescription, workflowSizeGuidelineGuidance } from "../Workflow.ts";

describe("buildWorkflowDescription", () => {
  it("keeps consent, script metadata and the authoring entry point without the manual", () => {
    const description = buildWorkflowDescription();
    expect(description).toContain("ONLY call this tool when the user has explicitly opted");
    expect(description).not.toContain('"ultracode"');
    expect(description).toContain('Skill({skill: "workflow-authoring"})');
    expect(description).toContain("export const meta = {...}");
    expect(description).toContain("PURE LITERAL");
    expect(description).toContain("Required fields: `name`, `description`");
    expect(description).toContain("Add `model`");
    expect(description).not.toContain("Script body hooks:");
    expect(description).not.toContain("agent(prompt: string");
    expect(description).not.toContain("## Resume");
    expect(description).not.toContain("## Multi-provider orchestration");
    expect(Buffer.byteLength(description)).toBeLessThan(5_000);
  });

  it("describes the supported workflow scopes and arguments", () => {
    const properties = workflowTool.inputSchema.properties;

    expect(properties.script.description).toBe(
      "Self-contained workflow script. Must begin with `export const meta = { name, description, phases }` (pure literal, no computed values) followed by the script body using agent()/parallel()/pipeline()/phase().",
    );
    expect(properties.name.description).toBe(
      "Name of a predefined workflow (built-in, user, project, or plugin). Resolves to a self-contained script.",
    );
    expect(properties.args.description).toContain("parameterized named workflows");
    expect(properties.scriptPath.description).toContain(
      "Every Workflow invocation persists its script",
    );
    expect(properties.resumeFromRunId.description).toContain("including from another session");
  });

  it("appends configured-size guidance", () => {
    for (const [guideline, limit] of [
      ["small", 5],
      ["medium", 10],
      ["large", 50],
    ] as const) {
      const description = buildWorkflowDescription(guideline);
      expect(description).toContain(
        `A workflow size guideline is configured for this session: ${guideline} — keep workflows under ${limit} agents.`,
      );
      expect(description).toContain("This is a guideline, not a hard limit");
    }
  });

  it("renders the default medium guidance when the guideline is absent or invalid", () => {
    for (const value of [undefined, "invalid"]) {
      const guidance = workflowSizeGuidelineGuidance(value);
      expect(guidance).toContain(
        "This session has the default workflow size guideline: medium — keep workflows under 10 agents.",
      );
      expect(guidance).toContain(
        'The user can raise or remove it with "Dynamic workflow size" in /config.',
      );
    }
  });

  it("adds nothing for an unrestricted guideline", () => {
    expect(workflowSizeGuidelineGuidance("unrestricted")).toBe("");
  });
});

describe("workflow-authoring", () => {
  let previous: skills.SkillRegistrySnapshot;

  beforeEach(() => {
    previous = skills.snapshot();
    skills.clear();
    registerBundledSkills();
    setCredentialsLoaderForTests(() => null);
  });

  afterEach(() => {
    skills.replaceSnapshot(previous);
    setCredentialsLoaderForTests(null);
  });

  function invoke(multiProvider: boolean, declaredToolNames?: ReadonlySet<string>) {
    return Skill.run(
      { id: "guide", name: "Skill", input: { skill: "workflow-authoring" } },
      {
        sessionId: "guide-test",
        cwd: process.cwd(),
        provider: "codex",
        model: "test-model",
        effort: null,
        permissionMode: "default",
        multiProvider,
        ...(declaredToolNames ? { declaredToolNames } : {}),
      },
    );
  }

  async function guideFor(multiProvider: boolean): Promise<string> {
    const result = await invoke(multiProvider, new Set(["Skill", "Workflow"]));
    expect(result.is_error).toBeUndefined();
    const guide = String(result.content);
    expect(guide.length).toBeLessThanOrEqual(INLINE_OUTPUT_CHARACTER_LIMIT);
    expect(guide).not.toContain("{{WORKFLOW_");
    return guide;
  }

  it("loads inline only on requests that declare Workflow, even across consecutive turns", async () => {
    expect(skills.get("workflow-authoring")).toMatchObject({
      builtin: true,
      context: "inline",
      userInvocable: false,
      modelInvocable: true,
      requiresTool: "Workflow",
    });
    expect((await invoke(false)).is_error).toBe(true);
    expect(await guideFor(false)).toContain("Script body hooks:");
    const denied = await invoke(false, new Set(["Skill"]));
    expect(denied.is_error).toBe(true);
    expect(denied.content).not.toContain("Script body hooks:");
    expect(skills.availableNames(new Set(["Skill"]))).not.toContain("workflow-authoring");
  });

  it("includes the script API, worked examples and the full resume contract", async () => {
    const guide = await guideFor(false);
    expect(guide).toContain("pipeline(items, stage1, stage2, ...)");
    expect(guide).toContain("parallel(thunks:");
    expect(guide).toContain("budget.remaining()");
    expect(guide).toContain("workflow(nameOrRef:");
    expect(guide).toContain("name: 'review-changes'");
    expect(guide).toContain("opts.effort overrides the reasoning effort");
    expect(guide).toContain("(e.g. 'general-purpose', 'code-reviewer')");
    expect(guide).toContain("othersidecli.com");
    expect(guide).toContain("## Resume");
    expect(guide).toContain(
      "Every agent() independently reuses its first committed compatible success BEFORE routing",
    );
    expect(guide).toContain("Do not hand-edit digests to force reuse.");
  });

  it("keeps concrete pins on the current provider while Multi-provider is off", async () => {
    const guide = await guideFor(false);
    expect(guide).toContain("model?: string, effort?: string");
    expect(guide).toContain("opts.model selects a concrete model from the current provider");
    expect(guide).not.toContain("opts.provider");
    expect(guide).not.toContain("provider?: string");
  });

  it("adds literal provider/model guidance while Multi-provider is on", async () => {
    const guide = await guideFor(true);
    expect(guide).toContain("provider?: string");
    expect(guide).toContain("model?: string");
    expect(guide).toContain("Explicit pins are literal");
  });
});
