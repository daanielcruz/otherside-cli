import type { CategorizedLayer, LayerContext } from "@/harness/composer/types.ts";

const BANG_COMMAND_BULLET =
  "If you need the user to run a shell command themselves (e.g., an interactive login like `gcloud auth login`), suggest they type `! <command>` in the prompt — the `!` prefix runs the command in this session so its output lands directly in the conversation.";

const SKILL_BULLET =
  "When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.";

const AGENT_DELEGATION_BULLET =
  "Use the Agent tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing - if you delegate research to a subagent, do not also perform the same searches yourself.";

const EXPLORE_BULLET =
  "For broad codebase exploration or research that'll take more than 3 queries, spawn Agent with subagent_type=Explore. Otherwise use `find` or `grep` via the Bash tool directly.";

const FORK_BULLET =
  'Calling Agent with subagent_type: "fork" creates a fork — it inherits your full conversation context, runs in the background, and keeps its tool output out of your context — so you can keep chatting with the user while it works. Reach for it when research or multi-step implementation work would otherwise fill your context with raw output you won\'t need again. Other subagent_type values (or omitting it) start fresh agents with no context. **If you ARE the fork** — execute directly; do not re-delegate.';

function buildSessionGuidance(lean: boolean, sonnet: boolean): string {
  const bullets = [BANG_COMMAND_BULLET];
  if (!lean) {
    bullets.push(AGENT_DELEGATION_BULLET, EXPLORE_BULLET);
    if (sonnet) bullets.push(FORK_BULLET);
  }
  bullets.push(SKILL_BULLET);
  return ["# Session-specific guidance", ...bullets.map((b) => ` - ${b}`)].join("\n");
}

export const sessionGuidanceLayer: CategorizedLayer = {
  name: "session-guidance",
  kind: "system",
  cache: "1h",
  phase: "dynamic",
  render(ctx: LayerContext) {
    return buildSessionGuidance(!!ctx.lean, ctx.modelFamily === "sonnet");
  },
};

const MULTI_PROVIDER_GUIDANCE =
  "Multi-provider orchestration is active in Default mode. Choose concrete provider/model pairs from # Available models for delegated Agent and Workflow calls; omit overrides to inherit the current route. A spawned agent can later move to another pair, keeping its conversation, through SendMessage `routing`. Explicit pins are literal: if unavailable, report the failure instead of substituting another route.";

export const multiproviderGuidanceLayer: CategorizedLayer = {
  name: "multiprovider-guidance",
  kind: "system",
  cache: "1h",
  phase: "dynamic",
  render(ctx: LayerContext) {
    if (ctx.multiProvider !== true) return null;
    return ["# Multi-provider orchestration", ` - ${MULTI_PROVIDER_GUIDANCE}`].join("\n");
  },
};
