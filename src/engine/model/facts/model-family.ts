// Model-family predicate SoT. The boolean "is this model in family X / does it
// support Y" checks that several layers each need (wire fingerprint, harness
// assembly, request envelope). Co-located here so adding a model to a family is
// one edit, not a hunt across scattered base.includes(...) checks — the flagship
// predicate alone was duplicated byte-for-byte in fingerprint betas and harness
// mid-system gating. The future model registry derives these from per-model
// descriptor flags. Operates on the parsed base id (no [1m] suffix).

import { baseModelId } from "@/engine/model/facts/base-model-id.ts";

export function isDeepseekV4(base: string): boolean {
  return ["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash"].includes(base);
}

export function isGlm54(model: string): boolean {
  return baseModelId(model).toLowerCase() === "glm-5.4";
}

export function isHaikuFamily(base: string): boolean {
  return base.includes("haiku");
}

// Haiku before 5.5: no effort control, no adaptive thinking, and no
// mid-conversation system role. Haiku 5.5 follows the 5.5 family rules.
export function isEffortlessHaiku(base: string): boolean {
  return isHaikuFamily(base) && !base.includes("haiku-5");
}

// These models do not support disabling thinking.
const THINKING_ALWAYS_ON: ReadonlySet<string> = new Set([
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5",
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "glm-5.4",
  "glm-5.3",
  "glm-5.3-flash",
  "kimi-k3.1-pro",
  "kimi-k3",
]);

export function modelKeepsThinkingOn(base: string): boolean {
  return THINKING_ALWAYS_ON.has(base.toLowerCase());
}

export function isFableModel(base: string): boolean {
  return base.includes("claude-fable-5");
}

/** Fable and Mythos are one underlying model per release, so request rules hold for both. */
export function isMythosClassModel(base: string): boolean {
  return isFableModel(base) || base.includes("claude-mythos-5");
}

export function isSonnetModel(base: string): boolean {
  return base.includes("sonnet");
}

// Opus before 4.8 and Haiku before 5.5 reject system roles inside conversation history.
const REJECTS_MID_CONVERSATION_SYSTEM: ReadonlySet<string> = new Set([
  "claude-opus-4-6",
  "claude-opus-4-7",
]);

export function modelAcceptsSystemTurns(base: string): boolean {
  return !REJECTS_MID_CONVERSATION_SYSTEM.has(base) && !isEffortlessHaiku(base);
}

// Only these models receive promoted reminders without the wrapper.
const MID_CONVERSATION_SYSTEM_SUPPORTED: ReadonlySet<string> = new Set([
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-fable-5",
  "claude-fable-5-2",
  "claude-mythos-5-2",
]);

export function modelSupportsMidConversationSystem(base: string): boolean {
  return MID_CONVERSATION_SYSTEM_SUPPORTED.has(base);
}

// These models receive reminders unwrapped but are still told about the reminder tags.
const TOLD_OF_REMINDER_TAGS: ReadonlySet<string> = new Set(["claude-opus-4-8"]);

/** Whether the system prompt tells the model about mid-conversation system turns. */
export function modelIsToldOfSystemTurns(base: string): boolean {
  return modelSupportsMidConversationSystem(base) && !TOLD_OF_REMINDER_TAGS.has(base);
}

// Haiku main turns clear thinking, too; eligibility is family-scoped.
export function modelHasContextManagement(base: string): boolean {
  return (
    isMythosClassModel(base) ||
    base.includes("claude-opus-4") ||
    base.includes("claude-sonnet-4") ||
    base.includes("claude-sonnet-5") ||
    base.includes("claude-haiku-4") ||
    base.includes("claude-haiku-5") ||
    base.includes("claude-opus-5")
  );
}
