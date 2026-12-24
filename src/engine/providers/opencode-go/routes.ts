import type { EffortLevel } from "@/kernel/std/types/effort.ts";

/** Published model capabilities for an OpenCode Go route. */
export interface GoRouteFacts {
  /** Bare wire model id sent in the `model` field. */
  readonly id: string;
  readonly displayName: string;
  readonly contextWindow: number;
  /** Output token ceiling for `max_completion_tokens`. */
  readonly outputLimit: number;
  /** Whether the model natively reads image inputs (`image_url`). */
  readonly vision: boolean;
  /** Effort levels accepted as `reasoning_effort`; empty means omit the field. */
  readonly efforts: readonly EffortLevel[];
  readonly defaultEffort: EffortLevel | null;
  /** Models whose reasoning cannot be disabled even on auxiliary requests. */
  readonly alwaysReasoning?: true;
  /** Models that reject `temperature` and `top_p` sampling parameters. */
  readonly omitSamplingParams?: true;
}

const THREE_TIER_EFFORTS: readonly EffortLevel[] = ["low", "high", "max"];
const FULL_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const BINARY_EFFORTS: readonly EffortLevel[] = ["low", "high"];

export const DEFAULT_MODEL_ID = "kimi-k3.1-pro";
export const CHEAPEST_MODEL_ID = "hy4-flash";
export const STRONGEST_MODEL_ID = "kimi-k3.1-pro";

const PASSTHROUGH_CONTEXT_WINDOW = 200_000;
const PASSTHROUGH_OUTPUT_LIMIT = 65_536;

/** Verified OpenCode Go catalog, with flagship Kimi and DeepSeek routes first. */
export const ROUTES = [
  {
    id: "kimi-k3.1-pro",
    displayName: "Kimi K3.1 Pro",
    contextWindow: 1_048_576,
    outputLimit: 65_536,
    vision: true,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
    alwaysReasoning: true,
    omitSamplingParams: true,
  },
  {
    id: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "deepseek-v4.1-flash-fast",
    displayName: "DeepSeek V4.1 Flash Fast",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: false,
    efforts: ["high", "max"],
    defaultEffort: "high",
  },
  {
    id: "kimi-k3",
    displayName: "Kimi K3",
    contextWindow: 1_048_576,
    outputLimit: 65_536,
    vision: true,
    efforts: ["max"],
    defaultEffort: "max",
    alwaysReasoning: true,
    omitSamplingParams: true,
  },
  {
    id: "glm-5.3",
    displayName: "GLM-5.3",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: false,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "glm-5.4",
    displayName: "GLM-5.4",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "glm-5.3-flash",
    displayName: "GLM-5.3-Flash",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: THREE_TIER_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "minimax-m4",
    displayName: "MiniMax M4",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
    omitSamplingParams: true,
  },
  {
    id: "minimax-m3.1-flash",
    displayName: "MiniMax M3.1 Flash",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "step-5",
    displayName: "Step 5",
    contextWindow: 1_000_000,
    outputLimit: 65_536,
    vision: true,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "hy4-flash",
    displayName: "Hy4 Flash",
    contextWindow: 1_048_576,
    outputLimit: 65_536,
    vision: true,
    efforts: BINARY_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "hy4",
    displayName: "Hy4",
    contextWindow: 1_048_576,
    outputLimit: 65_536,
    vision: true,
    efforts: BINARY_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "qwen4-max",
    displayName: "Qwen4 Max",
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    vision: true,
    efforts: ["low", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "claude-haiku-5-5",
    displayName: "Claude Haiku 5.5",
    contextWindow: 1_000_000,
    outputLimit: 128_000,
    vision: true,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    contextWindow: 1_050_000,
    outputLimit: 128_000,
    vision: true,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "grok-4.7",
    displayName: "Grok 4.7",
    contextWindow: 500_000,
    outputLimit: 131_072,
    vision: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-argon",
    displayName: "Gemini 4 Argon",
    contextWindow: 1_048_576,
    outputLimit: 65_536,
    vision: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
] as const satisfies readonly GoRouteFacts[];

export type GoWireModelId = (typeof ROUTES)[number]["id"];

export const WIRE_MODEL_IDS: readonly GoWireModelId[] = ROUTES.map((route) => route.id);

/** Derived vision allowlist so `capabilities.ts` stays synchronized with the route SoT. */
export const VISION_MODEL_IDS: readonly string[] = ROUTES.filter((route) => route.vision).map(
  (route) => route.id,
);

const ROUTE_BY_WIRE_ID: ReadonlyMap<string, GoRouteFacts> = new Map(
  ROUTES.map((route) => [route.id, route]),
);

export function findRoute(wireModelId: string): GoRouteFacts | undefined {
  return ROUTE_BY_WIRE_ID.get(wireModelId);
}

/** Resolves a known route or synthesizes a conservative passthrough descriptor for custom `--model` ids. */
export function resolveRoute(wireModelId: string): GoRouteFacts {
  return (
    findRoute(wireModelId) ?? {
      id: wireModelId,
      displayName: wireModelId,
      contextWindow: PASSTHROUGH_CONTEXT_WINDOW,
      outputLimit: PASSTHROUGH_OUTPUT_LIMIT,
      vision: true,
      efforts: FULL_EFFORTS,
      defaultEffort: null,
    }
  );
}
