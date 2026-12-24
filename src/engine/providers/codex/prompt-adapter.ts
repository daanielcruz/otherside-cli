import type { ProviderPromptAdapter } from "@/engine/contract/prompt-adapter.ts";
import { BRIEF_COMPACT_SUMMARY_PROMPT } from "@/harness/routines/compact/index.ts";

export const codexPromptAdapter: ProviderPromptAdapter = {
  compactSummaryPrompt: BRIEF_COMPACT_SUMMARY_PROMPT,
};
