import type { LayerContext } from "@/harness/composer/injections.ts";
import type { LayerKind } from "@/harness/composer/types.ts";
import AUTONOMY_FABLE_SECTION from "@/harness/core/act-guidance/autonomy-fable.md" with {
  type: "text",
};
import AUTONOMY_HAIKU_SECTION from "@/harness/core/act-guidance/autonomy-haiku.md" with {
  type: "text",
};
import ACT_GUIDANCE_SECTION from "@/harness/core/act-guidance/section.md" with { type: "text" };
import { availableModelsLayer } from "@/harness/core/available-models-guidance.ts";
import CONTEXT_MANAGEMENT_SECTION from "@/harness/core/context-management/section.md" with {
  type: "text",
};
import DELIVERING_WORK_SECTION from "@/harness/core/delivering-work/section.md" with {
  type: "text",
};
import { envInfoLayer } from "@/harness/core/env-info.ts";
import FINISHING_WORK_SECTION from "@/harness/core/finishing-work/section.md" with { type: "text" };
import LEGITIMATE_REQUESTS_SECTION from "@/harness/core/legitimate-requests/section.md" with {
  type: "text",
};
import { memoryGuidanceLayer } from "@/harness/core/memory-guidance/memory-guidance.ts";
import MEMORY_NOTES_SECTION from "@/harness/core/memory-guidance/notes-and-feedback.md" with {
  type: "text",
};
import FABLE_5_2_IDENTITY from "@/harness/core/model-identity/fable-5-2.md" with { type: "text" };
import MYTHOS_CLASS_5_2_TRAINING from "@/harness/core/model-identity/mythos-class-5-2-training.md" with {
  type: "text",
};
import RELEASE_5_6_TRAINING from "@/harness/core/model-identity/release-5-6-training.md" with {
  type: "text",
};
import { operatorCoreLayer } from "@/harness/core/operator-core/operator-core.ts";
import ORIGINAL_GAMES_SECTION from "@/harness/core/original-games/section.md" with { type: "text" };
import ORIGINAL_WORKS_SECTION from "@/harness/core/original-works/section.md" with { type: "text" };
import { outputStyleLayer } from "@/harness/core/output-style.ts";
import PARALLEL_TASKS_SECTION from "@/harness/core/parallel-tasks/section.md" with { type: "text" };
import PEOPLE_IN_IMAGES_SECTION from "@/harness/core/people-in-images/section.md" with {
  type: "text",
};
import PRODUCT_GUARDRAILS_SECTION from "@/harness/core/product-guardrails/section.md" with {
  type: "text",
};
import {
  multiproviderGuidanceLayer,
  sessionGuidanceLayer,
} from "@/harness/core/session-guidance.ts";
import { communicatingLean } from "@/harness/core/text-output/communicating-lean.ts";
import TEXT_OUTPUT_SECTION from "@/harness/core/text-output/section.md" with { type: "text" };
import TURN_UPDATES_SECTION from "@/harness/core/text-output/turn-updates.md" with { type: "text" };
import { USER_PRIVACY_NOTE } from "@/harness/core/text-output/user-privacy.ts";
import { userContextLayer } from "@/harness/core/user-context.ts";
import WRITING_FOR_THE_USER_SECTION from "@/harness/core/writing-for-the-user/section.md" with {
  type: "text",
};
import WRITING_STYLE_SECTION from "@/harness/core/writing-style/section.md" with { type: "text" };
import { agentListingLayer } from "@/harness/reminders/agent-listing.ts";
import { investigateFirstMode } from "@/harness/reminders/investigate-first/investigate-first.ts";
import INVESTIGATE_FIRST_DYNAMIC_SECTION from "@/harness/reminders/investigate-first/section.md" with {
  type: "text",
};
import { renderCurrentDateReminder, renderSkillsReminder } from "@/harness/reminders/reminders.ts";
import { bgSessionLayer, isBackgroundSession } from "@/harness/routines/bg-session.ts";
import { endConversationEnabled } from "@/kernel/config/end-conversation.ts";
import { isSessionMemoryEnabled } from "@/kernel/storage/memory/session-toggle.ts";

interface LayerDescriptorBase {
  name: string;
  kind: LayerKind;
  cache?: "1h" | "5m" | "global-1h";
  phase?: "static" | "dynamic";
  bundleKey?: string;
  // The FULL inclusion gate, hoisted out of render bodies. compose() skips the
  // layer when false. Absent = always considered (render may still return null).
  when?: (ctx: LayerContext) => boolean;
}

// Static layer: body is a build-time-embedded string (md asset import or const).
// NEVER an fs read at runtime. Optional {{token}} interpolation via applyTokens
// (same split/join mechanism as harness/tools — one interpolation SoT).
export interface StaticLayerDescriptor extends LayerDescriptorBase {
  prompt: string;
  tokens?: (ctx: LayerContext) => Record<string, string>;
  render?: never;
}

export interface DynamicLayerDescriptor extends LayerDescriptorBase {
  render: (ctx: LayerContext) => string | null;
  prompt?: never;
  tokens?: never;
}

export type LayerDescriptor = StaticLayerDescriptor | DynamicLayerDescriptor;

export const HARNESS_MANIFEST: readonly LayerDescriptor[] = [
  // 1
  {
    name: "operator-core",
    kind: "system",
    cache: "global-1h",
    phase: "static",
    render: operatorCoreLayer.render,
  },
  // 2
  {
    name: "product-guardrails",
    kind: "system",
    cache: "1h",
    phase: "static",
    prompt: PRODUCT_GUARDRAILS_SECTION,
  },
  // 3
  {
    name: "turn-updates",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("turn-updates"),
    prompt: TURN_UPDATES_SECTION,
  },
  {
    name: "text-output",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    render: (ctx) =>
      ctx.lean
        ? `${communicatingLean(ctx.confirmsRiskyActions)}\n\n${USER_PRIVACY_NOTE}`
        : TEXT_OUTPUT_SECTION.trimEnd(),
  },
  {
    name: "fable-5-2-identity",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("fable-5-2-identity"),
    prompt: FABLE_5_2_IDENTITY,
  },
  {
    name: "mythos-class-5-2-training",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("mythos-class-5-2-training"),
    prompt: MYTHOS_CLASS_5_2_TRAINING,
  },
  {
    name: "release-5-6-training",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("release-5-6-training"),
    prompt: RELEASE_5_6_TRAINING,
    tokens: (ctx) => ({
      "{{release}}": ctx.modelFamily === "sonnet" ? "Sonnet 5.6" : "Opus 5.6",
    }),
  },
  {
    name: "writing-style",
    kind: "system",
    cache: "1h",
    phase: "static",
    prompt: WRITING_STYLE_SECTION,
  },
  // 5
  {
    name: "investigate-first",
    kind: "system",
    cache: "1h",
    phase: "static",
    when: (ctx) => investigateFirstMode(ctx.model) !== "off",
    prompt: INVESTIGATE_FIRST_DYNAMIC_SECTION,
  },
  // 6
  {
    name: "session-guidance",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    render: sessionGuidanceLayer.render,
  },
  {
    name: "multiprovider-guidance",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    render: multiproviderGuidanceLayer.render,
  },
  {
    name: "parallel-tasks",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.config?.parallelTasks === true,
    prompt: PARALLEL_TASKS_SECTION,
  },
  // 7
  {
    name: "available-models",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    render: availableModelsLayer.render,
  },
  // 8
  {
    name: "memory-guidance",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: () => isSessionMemoryEnabled(),
    render: memoryGuidanceLayer.render,
  },
  // 9
  {
    name: "env-info",
    kind: "system",
    phase: "dynamic",
    render: envInfoLayer.render,
  },
  // 10
  {
    name: "language",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => !!ctx.config?.language?.trim(),
    prompt:
      '# Language\nAlways respond in {{language}}. Use {{language}} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.\nMaintain full orthographic correctness for {{language}}, including all required diacritical marks, accents, and special characters. Never substitute accented characters with their ASCII equivalents (e.g., never write "nao" for "não", "fur" for "für", or "loeschen" for "löschen").',
    tokens: (ctx) => ({ "{{language}}": ctx.config.language?.trim() ?? "" }),
  },
  // 11
  {
    name: "output-style",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.outputStyle !== null,
    render: outputStyleLayer.render,
  },
  {
    name: "client-context",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => !!ctx.clientContext,
    render: (ctx) => ctx.clientContext ?? null,
  },
  // 12
  {
    name: "bg-session",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: () => isBackgroundSession() && !!process.env.OTHERSIDE_JOB_DIR,
    render: bgSessionLayer.render,
  },
  // 14
  {
    name: "context-management",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    prompt: CONTEXT_MANAGEMENT_SECTION,
  },
  // 15
  {
    name: "act-guidance",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    prompt: ACT_GUIDANCE_SECTION,
  },
  {
    name: "original-games",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("original-games"),
    prompt: ORIGINAL_GAMES_SECTION,
  },
  {
    name: "original-works",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("original-works"),
    prompt: ORIGINAL_WORKS_SECTION,
  },
  {
    name: "people-in-images",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("people-in-images"),
    prompt: PEOPLE_IN_IMAGES_SECTION,
  },
  {
    name: "legitimate-requests",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("legitimate-requests"),
    prompt: LEGITIMATE_REQUESTS_SECTION,
  },
  {
    name: "delivering-work",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("delivering-work"),
    prompt: DELIVERING_WORK_SECTION,
  },
  {
    name: "writing-for-the-user",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("writing-for-the-user"),
    prompt: WRITING_FOR_THE_USER_SECTION,
  },
  {
    name: "autonomy",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("autonomy") || ctx.modelFamily === "haiku",
    render: (ctx) =>
      ctx.modelFamily === "haiku" ? AUTONOMY_HAIKU_SECTION : AUTONOMY_FABLE_SECTION,
  },
  {
    name: "finishing-work",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("finishing-work"),
    prompt: FINISHING_WORK_SECTION,
  },
  {
    name: "memory-notes",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => ctx.modelSections.includes("memory-notes"),
    prompt: MEMORY_NOTES_SECTION,
  },
  {
    name: "end-conversation",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    when: (ctx) => endConversationEnabled(ctx.model),
    prompt:
      'EndConversation (deferred tool): use only for sustained user abuse directed at the assistant, or when the user explicitly asks to see it demonstrated. Load the full guidance via ToolSearch("select:EndConversation") before using it.',
  },
  {
    name: "web-search-mode",
    kind: "system",
    cache: "1h",
    phase: "dynamic",
    prompt:
      'WebSearch takes a `mode`. Use "standard" by default: it is the normal search, quick and cheap. Use "extended" only when a "standard" result comes back thin, off-target or possibly outdated, or from the start for hard-to-find or niche facts, very recent events, prices and availability, and multi-step research: it is thorough and fresh but several times the cost. When you plan several searches, send them in the same turn.',
  },
  // 18
  {
    name: "agent-listing",
    kind: "mid-system",
    when: (ctx) => !!ctx.emitAgentListing && (ctx.agentRows ?? []).length > 0,
    render: agentListingLayer.render,
  },
  // 19
  {
    name: "skills",
    kind: "mid-system",
    when: (ctx) => (ctx.skillListing ?? []).length > 0,
    render: (ctx) => renderSkillsReminder(ctx.skillListing ?? []).trim(),
  },
  {
    name: "current-date",
    kind: "mid-system",
    when: (ctx) => !!ctx.currentDate,
    render: (ctx) => renderCurrentDateReminder(ctx.currentDate ?? ""),
  },
  // 21
  {
    name: "user-context",
    kind: "user",
    bundleKey: "user-context",
    when: (ctx) => !!ctx.gitStatus || (ctx.memorySection ?? null) !== null,
    render: userContextLayer.render,
  },
  // 22
  {
    name: "injections",
    kind: "system",
    phase: "dynamic",
    when: (ctx) => ctx.injections.peek().length > 0,
    render: (ctx) => ctx.injections.drain().join("\n\n"),
  },
];
