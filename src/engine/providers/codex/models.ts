import type { CatalogModel } from "@/engine/model/catalog.ts";

/** Treatment a ChatGPT-signed turn requests; the account's model catalog decides which ones it accepts. */
export type CodexAccessProgram = "standard" | "daybreak_blue";

export type CodexModelAugment = {
  useResponsesLite?: boolean;
  serviceTiers?: string[];
  defaultVerbosity?: "low" | "medium" | "high";
  /** The id the service knows, when this entry is one model under a different access program. */
  serviceModel?: string;
  /** Every roster entry requests `standard` unless it names another program. */
  accessProgram?: CodexAccessProgram;
};

export const MODELS: readonly CatalogModel<CodexModelAugment>[] = [
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6-sol-daybreak",
    aliases: ["gpt-daybreak-blue-latest"],
    displayName: "GPT-6 Sol Daybreak",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
      serviceModel: "gpt-6-sol",
      accessProgram: "daybreak_blue",
    },
  },
  {
    id: "gpt-6.1-terra",
    aliases: ["gpt-5.6-terra"],
    displayName: "GPT-6.1 Terra",
    contextWindow: 872_000,
    autoCompactTokenLimit: 784_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    contextWindow: 372_000,
    autoCompactTokenLimit: 334_800,
    provider: "codex",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    augment: {
      useResponsesLite: true,
      serviceTiers: ["priority"],
      defaultVerbosity: "low",
    },
  },
];

/** The roster entry `id` names, directly or as a saved alias. */
export function codexModel(id: unknown): CatalogModel<CodexModelAugment> | undefined {
  if (typeof id !== "string") return undefined;
  return MODELS.find((model) => model.id === id) ?? MODELS.find((m) => m.aliases?.includes(id));
}

/** The model id the service receives for `id`; an id outside the roster passes through. */
export function codexServiceModel(id: string): string {
  const model = codexModel(id);
  return model?.augment?.serviceModel ?? model?.id ?? id;
}

/** The access program `id` requests; a model outside the roster requests none. */
export function codexAccessProgram(id: string): CodexAccessProgram | undefined {
  const model = codexModel(id);
  return model && (model.augment?.accessProgram ?? "standard");
}
