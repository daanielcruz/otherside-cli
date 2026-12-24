import { join } from "node:path";
import { getPermissionResolver, type PermissionResolver } from "@/engine/agents/agent-context.ts";
import { startCommandFork } from "@/engine/background/subagents/command-fork.ts";
import {
  skillForkBusyResult,
  skillForkLaunchResult,
} from "@/engine/background/subagents/command-fork-launch.ts";
import { dispatchSkillFork } from "@/engine/background/subagents/dispatcher.ts";
import { isRootAgentRun } from "@/engine/background/subagents/fork/spawn-depth.ts";
import { recordPluginPartUse } from "@/engine/plugins/usage.ts";
import { commandInvocationHeader } from "@/engine/session/command-invocation.ts";
import { modelMayInvokeSkill } from "@/engine/skills/overrides.ts";
import {
  availableNames,
  get as getSkill,
  hasRequiredTool,
  promptBody,
  promptSegments,
  type Skill as SkillDefinition,
} from "@/engine/skills/registry.ts";
import { recordSkillUse } from "@/engine/skills/usage.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { SkillSchema } from "@/engine/tools/dynamic/Skill.ts";
import {
  MEMORY_CONSOLIDATION_RULE,
  MEMORY_DATES_RULE,
  MEMORY_FRONTMATTER_TEMPLATE,
} from "@/harness/core/memory-guidance/format.ts";
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";
import { ephemeralAwareProjectPath } from "@/kernel/std/fs/paths.ts";
import {
  hasShellPrefix,
  type PromptSegment,
  runShellCommands,
} from "@/kernel/std/proc/shell-prefix.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { getActiveRewindTurn } from "@/kernel/storage/file-history.ts";

interface SkillInput {
  skill?: unknown;
  args?: unknown;
}

export const Skill: ToolHandler = {
  schema: SkillSchema,
  // A skill hands the model instructions, so it runs without a prompt. One whose body
  // runs shell commands as it expands asks first: nothing else checks those commands.
  isPermissionFree(input: unknown): boolean {
    const name = (input as SkillInput | null)?.skill;
    const skill = typeof name === "string" ? getSkill(name) : undefined;
    return skill !== undefined && !hasShellPrefix(skill.body);
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as SkillInput;
    const name = typeof args.skill === "string" ? args.skill : null;
    if (!name) {
      return { tool_use_id: call.id, content: "missing `skill` argument", is_error: true };
    }
    if (name.length === 0 || name.includes("/") || name.includes("..")) {
      return {
        tool_use_id: call.id,
        content: `invalid skill name: ${name}`,
        is_error: true,
      };
    }
    const skill = getSkill(name);
    if (!skill || !hasRequiredTool(skill, ctx.declaredToolNames)) {
      const available = availableNames(ctx.declaredToolNames);
      return {
        tool_use_id: call.id,
        content: `unknown skill: ${name}\n\nAvailable: ${available.join(", ") || "(none registered)"}`,
        is_error: true,
      };
    }
    if (!modelMayInvokeSkill(skill)) {
      return {
        tool_use_id: call.id,
        content: `skill ${skill.name} is not available for model invocation`,
        is_error: true,
      };
    }
    recordSkillUse(skill.name);
    if (skill.source === "plugin") recordPluginPartUse(skill.name);

    const userArgs = typeof args.args === "string" ? args.args : "";
    const body = await runShellCommands(renderSegments(promptSegments(skill, userArgs, ctx)));

    if (skill.context === "fork") {
      const permissionResolver = getPermissionResolver();
      if (!permissionResolver) {
        return {
          tool_use_id: call.id,
          content: `skill ${skill.name} cannot run: no permission resolver in agent context`,
          is_error: true,
        };
      }
      // The same switch that keeps Agent calls in the foreground keeps a forked
      // skill there too; a nested agent cannot fork, and the dispatch says so.
      if (isAgentAutoBackgroundEnabled() && isRootAgentRun(ctx)) {
        return launchSkillInBackground(call.id, skill, userArgs, body, ctx, permissionResolver);
      }
      const result = await dispatchSkillFork({
        ctx,
        name: skill.name,
        body,
        args: userArgs,
        forkStart: skill.forkStart,
        conversation: ctx.parentMessages,
        permissionResolver,
      });
      const summary = renderSkillSummaryReminder(skill.name, result.output);
      return {
        tool_use_id: call.id,
        content: `${result.output}\n\n${summary}`,
        ...(result.isError ? { is_error: true } : {}),
      };
    }

    return {
      tool_use_id: call.id,
      content: `${commandInvocationHeader({ name: skill.name, args: userArgs })}${body}`,
    };
  },
};

/**
 * The skill runs as a background agent labelled with its name, through the same
 * launch a user's slash command takes, and the call returns at once with its
 * agent id; the outcome arrives later as the agent's task notification.
 */
function launchSkillInBackground(
  callId: string,
  skill: SkillDefinition,
  args: string,
  body: string,
  ctx: RequestContext,
  permissionResolver: PermissionResolver,
): ToolResult {
  const started = startCommandFork({
    commandName: skill.name,
    args,
    body,
    forkStart: skill.forkStart,
    // The run outlives this call, so it takes the conversation as it stands now.
    conversation: [...(ctx.parentMessages ?? [])],
    ctx: detachedSkillContext(ctx),
    permissionResolver,
    callId,
  });
  if (!started.started) {
    return { tool_use_id: callId, content: skillForkBusyResult(started.running), is_error: true };
  }
  return { tool_use_id: callId, content: skillForkLaunchResult(started.launch) };
}

/**
 * The run outlives this call, so it keeps the session's settings but none of the
 * call's own plumbing: its stop signal, its event stream, its task row, its read
 * budget. Its file changes stay with the turn that ran the skill.
 */
function detachedSkillContext(ctx: RequestContext): RequestContext {
  const {
    abortSignal: _abortSignal,
    eventSink: _eventSink,
    progressSink: _progressSink,
    backgroundController: _backgroundController,
    bgTaskId: _bgTaskId,
    childTaskIdMap: _childTaskIdMap,
    parentMessages: _parentMessages,
    contextRoom: _contextRoom,
    declaredToolNames: _declaredToolNames,
    responseRequestId: _responseRequestId,
    ...session
  } = ctx;
  const rewindTurnId = ctx.rewindTurnId ?? getActiveRewindTurn(ctx.sessionId);
  return { ...session, ...(rewindTurnId !== undefined ? { rewindTurnId } : {}) };
}

export function renderSkillSummaryReminder(skillName: string, output: string): string {
  const reportMatch = output.match(/Report:\s*(\/[^\s\n)]+)/);
  const reportPath = reportMatch ? reportMatch[1] : null;
  if (!reportPath) {
    return `<system-reminder>\nThe skill fork (${skillName}) finished. Your next assistant reply must be a single concise line summarizing the outcome for the user. If the fork emitted findings, include the severity tally and any artifact paths. Do not add prose before or after the summary line.\n</system-reminder>`;
  }
  return `<system-reminder>\nThe skill fork (${skillName}) finished and wrote a report to ${reportPath}.\n\nYour next assistant reply MUST be a single concise line in this exact shape (no prose before or after):\n\nDone · ${skillName} · <severity counts read from fork output> · Report: ${reportPath}\n\nUse the severity tally from the fork output verbatim (e.g. "1 critical · 2 high · 4 medium · 3 low"). Do not rephrase, expand, or add commentary.\n</system-reminder>`;
}

/** A skill's instructions for the arguments it was invoked with, placeholders filled. */
export function skillInstructions(skill: SkillDefinition, args: string): string {
  return renderSkillBody(promptBody(skill, args));
}

export function renderSkillBody(body: string): string {
  return skillBodyRenderer()(body);
}

/** Every segment rendered with the same paths and timestamp, as one body would be. */
function renderSegments(segments: readonly PromptSegment[]): PromptSegment[] {
  const render = skillBodyRenderer();
  return segments.map((segment) =>
    segment.kind === "text"
      ? { kind: "text", text: render(segment.text) }
      : { ...segment, command: render(segment.command) },
  );
}

function skillBodyRenderer(): (body: string) => string {
  const project = ephemeralAwareProjectPath(process.cwd());
  const memoryDir = join(project, "memory");
  const transcriptDir = project;
  const reportsDir = join(project, "reports");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return (body) => {
    return body
      .replaceAll("{{MEMORY_ROOT}}", memoryDir)
      .replaceAll("{{TRANSCRIPT_DIR}}", transcriptDir)
      .replaceAll("{{REPORTS_DIR}}", reportsDir)
      .replaceAll("{{REPORT_TIMESTAMP}}", timestamp)
      .replaceAll("{{MEMORY_FORMAT}}", MEMORY_FRONTMATTER_TEMPLATE)
      .replaceAll("{{MEMORY_DATES_RULE}}", MEMORY_DATES_RULE)
      .replaceAll("{{MEMORY_CONSOLIDATION_RULE}}", MEMORY_CONSOLIDATION_RULE);
  };
}
