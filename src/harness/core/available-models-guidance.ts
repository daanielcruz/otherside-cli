import type { CategorizedLayer, LayerContext } from "@/harness/composer/types.ts";
import type { ListedModel, ListedProvider } from "@/kernel/std/types/model-listing.ts";

function formatModelLine(model: ListedModel): string {
  if (model.display === model.id) return `- ${model.id}`;
  return `- ${model.id} (${model.display})`;
}

export function listedProviderSection(row: ListedProvider): string {
  const defaults = row.models.filter((model) => model.onDemand !== true);
  const onDemand = row.models.filter((model) => model.onDemand === true);
  const lines = [`## ${row.provider}`];
  if (defaults.length > 0) lines.push("### Default", ...defaults.map(formatModelLine));
  if (onDemand.length > 0) lines.push("### On-demand", ...onDemand.map(formatModelLine));
  return lines.join("\n");
}

const CURRENT_PROVIDER_HEADER = [
  "# Available models",
  "Models available for delegated agents on the current provider. Use the Agent/Workflow `model` override to select one.",
  "Providers or models without remaining quota are omitted.",
].join("\n");

const MULTI_PROVIDER_HEADER = [
  "# Available models",
  "Models available for delegated agents (Agent/Workflow `provider` + `model`). Within each provider, models are listed strongest first — but strongest is not always the best fit: match the model to the task shape (fast iterators often beat heavier models on mechanical or iterative work). Providers or models without remaining quota are omitted.",
  "Default models form the normal routing pool. On-demand models are used only when explicitly requested or when a task specifically calls for their capability.",
].join("\n");

export const availableModelsLayer: CategorizedLayer = {
  name: "available-models",
  kind: "system",
  cache: "1h",
  phase: "dynamic",
  render(ctx: LayerContext) {
    const rows = ctx.availableModels ?? [];
    if (rows.length === 0) return null;
    const header = ctx.multiProvider === true ? MULTI_PROVIDER_HEADER : CURRENT_PROVIDER_HEADER;
    return [header, ...rows.map(listedProviderSection)].join("\n\n");
  },
};
