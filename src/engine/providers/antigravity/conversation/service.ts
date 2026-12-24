import { isRecord } from "@/kernel/std/value-guards.ts";
import { backendHost } from "../fingerprint.ts";
import { callCodeAssist, replyJson } from "../rpc.ts";
import type { CatalogModel, ModelCatalog } from "./tunnel-wire.ts";
import { modelNumber } from "./wire.ts";

const VOICE_FLAG = "enable-voice-relay";
const EXPERIMENTS_PATH = "/v1internal:listExperiments";
const MODELS_PATH = "/v1internal:fetchAvailableModels";

/** What the service says about voice for this sign-in, read as this client. */
export interface VoiceFacts {
  /** Whether the service turns spoken conversation on for this account; absent reads as off. */
  enabled: boolean;
  catalog: ModelCatalog;
  /** The model of the transcription stream; null when the account lists none. */
  transcriptionModel: string | null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Whether the experiment list turns the voice flag on. */
export function voiceEnabled(experiments: unknown): boolean {
  if (!isRecord(experiments) || !Array.isArray(experiments.flags)) return false;
  return experiments.flags.some(
    (flag) => isRecord(flag) && flag.name === VOICE_FLAG && flag.boolValue === true,
  );
}

function catalogModel(modelId: string, entry: unknown): CatalogModel | null {
  if (!isRecord(entry)) return null;
  const number = modelNumber(text(entry.model));
  const label = text(entry.displayName);
  if (number === null || label === "") return null;
  const quota = isRecord(entry.quotaInfo) ? entry.quotaInfo : null;
  const resetSeconds = quota ? Math.floor(Date.parse(text(quota.resetTime)) / 1000) : Number.NaN;
  const mimeTypes = isRecord(entry.supportedMimeTypes) ? entry.supportedMimeTypes : {};
  return {
    label,
    modelNumber: number,
    supportsImages: entry.supportsImages === true,
    quota:
      quota && Number.isFinite(resetSeconds)
        ? {
            remainingFraction:
              typeof quota.remainingFraction === "number" ? quota.remainingFraction : 0,
            resetSeconds,
          }
        : null,
    tagTitle: text(entry.tagTitle),
    tagDescription: text(entry.tagDescription),
    mimeTypes: Object.keys(mimeTypes).filter((mime) => mimeTypes[mime] === true),
    modelId,
  };
}

/** The account's agent models, in the order and groups the model list gives them. */
export function modelCatalogFrom(models: unknown): ModelCatalog {
  const listed = isRecord(models) && isRecord(models.models) ? models.models : {};
  const sorts =
    isRecord(models) && Array.isArray(models.agentModelSorts) ? models.agentModelSorts : [];
  const byId = new Map<string, CatalogModel>();
  const groupsOf = (sort: unknown): string[][] =>
    isRecord(sort) && Array.isArray(sort.groups)
      ? sort.groups.map((group) =>
          isRecord(group) && Array.isArray(group.modelIds) ? group.modelIds.map(text) : [],
        )
      : [];
  for (const modelId of sorts.flatMap(groupsOf).flat()) {
    const model = byId.has(modelId) ? null : catalogModel(modelId, listed[modelId]);
    if (model) byId.set(modelId, model);
  }
  const defaultEntry = isRecord(models) ? listed[text(models.defaultAgentModelId)] : undefined;
  return {
    models: [...byId.values()],
    sorts: sorts.map((sort) => ({
      name: isRecord(sort) ? text(sort.displayName) : "",
      groups: groupsOf(sort).map((ids) =>
        ids.flatMap((id) => {
          const model = byId.get(id);
          return model ? [model.label] : [];
        }),
      ),
    })),
    defaultModelNumber: isRecord(defaultEntry) ? modelNumber(text(defaultEntry.model)) : null,
  };
}

function transcriptionModelFrom(models: unknown): string | null {
  const ids = isRecord(models) ? models.audioTranscriptionModelIds : undefined;
  const first = Array.isArray(ids) ? ids.find((id) => typeof id === "string" && id !== "") : null;
  return typeof first === "string" ? first : null;
}

export function voiceFactsFrom(experiments: unknown, models: unknown): VoiceFacts {
  return {
    enabled: voiceEnabled(experiments),
    catalog: modelCatalogFrom(models),
    transcriptionModel: transcriptionModelFrom(models),
  };
}

/** Asks the service, as this client, whether voice is on and which models the account has. */
export async function readVoiceFacts(
  accessToken: string,
  project: string,
  signal: AbortSignal,
): Promise<VoiceFacts> {
  const ask = (path: string) =>
    callCodeAssist({ url: `${backendHost()}${path}`, accessToken, body: { project }, signal });
  const [experiments, models] = await Promise.all([ask(EXPERIMENTS_PATH), ask(MODELS_PATH)]);
  return voiceFactsFrom(
    experiments.ok ? replyJson(experiments) : null,
    models.ok ? replyJson(models) : null,
  );
}
