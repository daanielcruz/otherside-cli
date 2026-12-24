import {
  availableModelsForProvider,
  effortLevelsForModel,
  settleEffortForModel,
} from "@/engine/model/catalog.ts";
import { shortTextRoute } from "@/engine/model/facts/cheapest-strongest.ts";
import { EFFORT_LEVEL_VALUES, type EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

/** A route a request runs on, with the effort it asks for; null asks for none. */
export interface EffortRoute extends ProviderModelRoute {
  effort: EffortLevel | null;
}

/**
 * How a provider's goal checks pick their evaluator: its dedicated cheap model,
 * asked for no effort like any short text unless an effort is named (one the model
 * does not offer falls back to its default); or one model at the lowest effort it
 * offers, either a named frontier model, a catalog pattern match, or the session's own.
 */
type GoalEvaluatorChoice =
  | { kind: "cheapest"; effort?: EffortLevel }
  | { kind: "lowest_effort"; model?: string; preferPattern?: RegExp };

const CHEAPEST_MODEL: GoalEvaluatorChoice = { kind: "cheapest" };
const SESSION_MODEL_AT_LOWEST_EFFORT: GoalEvaluatorChoice = { kind: "lowest_effort" };

const GOAL_EVALUATOR: Record<ProviderId, GoalEvaluatorChoice> = {
  anthropic: CHEAPEST_MODEL,
  antigravity: CHEAPEST_MODEL,
  // Asked for no effort, its cheap model stopped at its output limit or misjudged in live
  // checks; at high effort it judged them all.
  codex: { kind: "cheapest", effort: "high" },
  deepseek: CHEAPEST_MODEL,
  zai: CHEAPEST_MODEL,
  kimi: CHEAPEST_MODEL,
  minimax: CHEAPEST_MODEL,
  xai: { kind: "lowest_effort", model: "grok-4.7" },
  openai: SESSION_MODEL_AT_LOWEST_EFFORT,
  "opencode-go": CHEAPEST_MODEL,
  "google-cloud": { kind: "lowest_effort", preferPattern: /^gemini-3\.5-flash$/i },
  "aws-bedrock": { kind: "lowest_effort", preferPattern: /amazon\.ergo/i },
};

/** The route that judges a session's goal. Other short text keeps `shortTextRoute`. */
export function goalEvaluatorRoute(session: ProviderModelRoute): EffortRoute {
  const choice = GOAL_EVALUATOR[session.provider];
  if (choice.kind === "cheapest") {
    const route = shortTextRoute(session);
    const effort = choice.effort === undefined ? null : settleEffortForModel(route, choice.effort);
    return { ...route, effort };
  }
  const preferred =
    choice.preferPattern !== undefined
      ? availableModelsForProvider(session.provider).find((entry) =>
          choice.preferPattern!.test(entry.id),
        )?.id
      : undefined;
  const route = { provider: session.provider, model: choice.model ?? preferred ?? session.model };
  return { ...route, effort: lowestEffort(effortLevelsForModel(route)) };
}

/** `low` when offered, else the lowest level listed; none for a model without effort control. */
function lowestEffort(levels: readonly EffortLevel[]): EffortLevel | null {
  return EFFORT_LEVEL_VALUES.find((level) => levels.includes(level)) ?? null;
}
