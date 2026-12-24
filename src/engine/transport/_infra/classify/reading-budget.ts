import { findModel } from "@/engine/model/catalog.ts";
import {
  configuredCompactWindow,
  modelAutoCompactTrigger,
} from "@/engine/session/compact/index.ts";
import {
  countTokensWithEstimates,
  estimateTokensFromChars,
  hasAuthoritativeUsage,
} from "@/engine/session/compact/token-count.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

// The conversation a tool loop may build before its model must answer: the
// point at which an agent session would compact, so the answer still has room.
export class ReadingBudget {
  private constructor(
    readonly limit: number,
    private readonly declarationTokens: number,
  ) {}

  /** Null when the route's context window is unknown. */
  static of(
    route: ProviderModelRoute,
    declarations: readonly unknown[],
    maxOutputTokens?: number,
  ): ReadingBudget | null {
    const model = findModel(route);
    if (model === undefined) return null;
    const limit = modelAutoCompactTrigger({
      model,
      window: configuredCompactWindow(model.contextWindow).window,
      provider: route.provider,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    });
    return new ReadingBudget(limit, estimateTokensFromChars(JSON.stringify(declarations)));
  }

  // A reported usage already counts the declarations; an estimate adds them.
  fits(messages: readonly Message[]): boolean {
    const declared = hasAuthoritativeUsage(messages, null) ? 0 : this.declarationTokens;
    return countTokensWithEstimates(messages, null) + declared <= this.limit;
  }
}
