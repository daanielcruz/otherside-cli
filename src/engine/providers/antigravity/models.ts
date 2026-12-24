import type { EffortLevel } from "@/kernel/std/types/effort.ts";

/** A model the catalog gives a thinking level is asked for that level instead of a budget. */
export type AntigravityThinkingLevel = "LOW" | "MEDIUM" | "HIGH" | 100;

export interface AntigravityModelSpec {
  wireModel: string;
  maxOutputTokens: number;
  thinkingBudget: number;
  thinkingLevel?: AntigravityThinkingLevel;
  modelEnum: string;
  usedClaude: boolean;
}

// Spec values are copied verbatim from live fetchAvailableModels: catalog key →
// wireModel, entry `model` → modelEnum, thinkingBudget as listed (-1 = server-side
// dynamic thinking on High tiers); an entry's `thinkingLevel` 1/2/3 is LOW/MEDIUM/HIGH.
// The catalog is filtered by the declared client version, so re-read it with the
// current version before adding a family.
const NEON_4_XHIGH: AntigravityModelSpec = {
  wireModel: "gemini-4-neon-xhigh",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: 100,
  modelEnum: "MODEL_PLACEHOLDER_M535",
  usedClaude: false,
};

const NEON_4_HIGH: AntigravityModelSpec = {
  wireModel: "gemini-4-neon-high",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M532",
  usedClaude: false,
};

const NEON_4_MEDIUM: AntigravityModelSpec = {
  wireModel: "gemini-4-neon-medium",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M533",
  usedClaude: false,
};

const NEON_4_LOW: AntigravityModelSpec = {
  wireModel: "gemini-4-neon-low",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M534",
  usedClaude: false,
};

const CARBON_4_HIGH: AntigravityModelSpec = {
  wireModel: "gemini-4-carbon-high",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M427",
  usedClaude: false,
};

const CARBON_4_MEDIUM: AntigravityModelSpec = {
  wireModel: "gemini-4-carbon-medium",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M437",
  usedClaude: false,
};

const CARBON_4_LOW: AntigravityModelSpec = {
  wireModel: "gemini-4-carbon-low",
  maxOutputTokens: 262144,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M438",
  usedClaude: false,
};

const HELIUM_XHIGH: AntigravityModelSpec = {
  wireModel: "gemini-helium-xhigh",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: 100,
  modelEnum: "MODEL_PLACEHOLDER_M559",
  usedClaude: false,
};

const HELIUM_HIGH: AntigravityModelSpec = {
  wireModel: "gemini-helium-high",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M556",
  usedClaude: false,
};

const HELIUM_MEDIUM: AntigravityModelSpec = {
  wireModel: "gemini-helium-medium",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M557",
  usedClaude: false,
};

const HELIUM_LOW: AntigravityModelSpec = {
  wireModel: "gemini-helium-low",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M558",
  usedClaude: false,
};

// The service takes Hydrogen's XHigh tier as the number 100 where the other tiers are named.
const HYDROGEN_4_XHIGH: AntigravityModelSpec = {
  wireModel: "gemini-4-hydrogen-xhigh",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: 100,
  modelEnum: "MODEL_PLACEHOLDER_M528",
  usedClaude: false,
};

const HYDROGEN_4_HIGH: AntigravityModelSpec = {
  wireModel: "gemini-4-hydrogen-high",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M525",
  usedClaude: false,
};

const HYDROGEN_4_MEDIUM: AntigravityModelSpec = {
  wireModel: "gemini-4-hydrogen-medium",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M526",
  usedClaude: false,
};

const HYDROGEN_4_LOW: AntigravityModelSpec = {
  wireModel: "gemini-4-hydrogen-low",
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M527",
  usedClaude: false,
};

const CLAUDE_OPUS_55_LOW: AntigravityModelSpec = {
  wireModel: "claude-opus-5-5-low",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M400",
  usedClaude: true,
};

const CLAUDE_OPUS_55_MEDIUM: AntigravityModelSpec = {
  wireModel: "claude-opus-5-5-medium",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M401",
  usedClaude: true,
};

const CLAUDE_OPUS_55_HIGH: AntigravityModelSpec = {
  wireModel: "claude-opus-5-5-high",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M402",
  usedClaude: true,
};

const CLAUDE_SONNET_55_LOW: AntigravityModelSpec = {
  wireModel: "claude-sonnet-5-5-low",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "LOW",
  modelEnum: "MODEL_PLACEHOLDER_M403",
  usedClaude: true,
};

const CLAUDE_SONNET_55_MEDIUM: AntigravityModelSpec = {
  wireModel: "claude-sonnet-5-5-medium",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "MEDIUM",
  modelEnum: "MODEL_PLACEHOLDER_M404",
  usedClaude: true,
};

const CLAUDE_SONNET_55_HIGH: AntigravityModelSpec = {
  wireModel: "claude-sonnet-5-5-high",
  maxOutputTokens: 128000,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M405",
  usedClaude: true,
};

type ModelShape = Omit<AntigravityModelSpec, "wireModel">;

// An id the snapshot does not list goes out as typed, in the request shape of its
// family: a Claude id needs the Claude labels, schema flattening and a positive
// thinking budget, which the Gemini shape would not give it.
const UNLISTED_CLAUDE_SHAPE: ModelShape = {
  maxOutputTokens: 64000,
  thinkingBudget: 1024,
  modelEnum: "MODEL_PLACEHOLDER_M35",
  usedClaude: true,
};

const UNLISTED_GEMINI_SHAPE: ModelShape = {
  maxOutputTokens: 65536,
  thinkingBudget: -1,
  thinkingLevel: "HIGH",
  modelEnum: "MODEL_PLACEHOLDER_M318",
  usedClaude: false,
};

const CLAUDE_MODEL_PREFIX = "claude-";

const SPECS: Record<string, AntigravityModelSpec> = {
  "gemini-4-neon": NEON_4_MEDIUM,
  "gemini-4-neon-xhigh": NEON_4_XHIGH,
  "gemini-4-neon-high": NEON_4_HIGH,
  "gemini-4-neon-medium": NEON_4_MEDIUM,
  "gemini-4-neon-low": NEON_4_LOW,
  "gemini-4-carbon": CARBON_4_MEDIUM,
  "gemini-4-carbon-high": CARBON_4_HIGH,
  "gemini-4-carbon-medium": CARBON_4_MEDIUM,
  "gemini-4-carbon-low": CARBON_4_LOW,
  "gemini-helium": HELIUM_MEDIUM,
  "gemini-helium-xhigh": HELIUM_XHIGH,
  "gemini-helium-high": HELIUM_HIGH,
  "gemini-helium-medium": HELIUM_MEDIUM,
  "gemini-helium-low": HELIUM_LOW,
  "gemini-4-hydrogen": HYDROGEN_4_MEDIUM,
  "gemini-4-hydrogen-xhigh": HYDROGEN_4_XHIGH,
  "gemini-4-hydrogen-high": HYDROGEN_4_HIGH,
  "gemini-4-hydrogen-medium": HYDROGEN_4_MEDIUM,
  "gemini-4-hydrogen-low": HYDROGEN_4_LOW,
  "claude-opus-5-5": CLAUDE_OPUS_55_HIGH,
  "claude-opus-5-5-low": CLAUDE_OPUS_55_LOW,
  "claude-opus-5-5-medium": CLAUDE_OPUS_55_MEDIUM,
  "claude-opus-5-5-high": CLAUDE_OPUS_55_HIGH,
  "claude-sonnet-5-5": CLAUDE_SONNET_55_HIGH,
  "claude-sonnet-5-5-low": CLAUDE_SONNET_55_LOW,
  "claude-sonnet-5-5-medium": CLAUDE_SONNET_55_MEDIUM,
  "claude-sonnet-5-5-high": CLAUDE_SONNET_55_HIGH,
};

const CARBON_4_SPECS: ReadonlySet<AntigravityModelSpec> = new Set([
  CARBON_4_HIGH,
  CARBON_4_MEDIUM,
  CARBON_4_LOW,
]);

/** Every listed model id served by a Gemini 4 Carbon spec. */
export const CARBON_4_MODEL_IDS: readonly string[] = Object.entries(SPECS)
  .filter(([, spec]) => CARBON_4_SPECS.has(spec))
  .map(([id]) => id);

export function resolveAntigravityModel(
  modelId: string,
  effort?: EffortLevel | null,
): AntigravityModelSpec {
  if (modelId === "gemini-4-neon") {
    if (effort === "low") return NEON_4_LOW;
    if (effort === "high") return NEON_4_HIGH;
    if (effort === "xhigh") return NEON_4_XHIGH;
    return NEON_4_MEDIUM;
  }

  if (modelId === "gemini-4-carbon") {
    if (effort === "low") return CARBON_4_LOW;
    if (effort === "high") return CARBON_4_HIGH;
    return CARBON_4_MEDIUM;
  }

  if (modelId === "gemini-helium") {
    if (effort === "low") return HELIUM_LOW;
    if (effort === "high") return HELIUM_HIGH;
    if (effort === "xhigh") return HELIUM_XHIGH;
    return HELIUM_MEDIUM;
  }

  if (modelId === "gemini-4-hydrogen") {
    if (effort === "low") return HYDROGEN_4_LOW;
    if (effort === "high") return HYDROGEN_4_HIGH;
    if (effort === "xhigh") return HYDROGEN_4_XHIGH;
    return HYDROGEN_4_MEDIUM;
  }

  const eff = effort ?? "high";

  if (modelId === "claude-opus-5-5") {
    if (eff === "low") return CLAUDE_OPUS_55_LOW;
    if (eff === "medium") return CLAUDE_OPUS_55_MEDIUM;
    return CLAUDE_OPUS_55_HIGH;
  }

  if (modelId === "claude-sonnet-5-5") {
    if (eff === "low") return CLAUDE_SONNET_55_LOW;
    if (eff === "medium") return CLAUDE_SONNET_55_MEDIUM;
    return CLAUDE_SONNET_55_HIGH;
  }

  const spec = SPECS[modelId];
  if (spec) return spec;
  const familyShape = modelId.startsWith(CLAUDE_MODEL_PREFIX)
    ? UNLISTED_CLAUDE_SHAPE
    : UNLISTED_GEMINI_SHAPE;
  return { ...familyShape, wireModel: modelId };
}
