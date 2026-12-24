import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { backendHost } from "./fingerprint.ts";
import { callCodeAssist, replyJson } from "./rpc.ts";

interface CatalogRequest {
  accessToken: string;
  project: string;
  signal?: AbortSignal;
}

export async function fetchWebSearchModels(request: CatalogRequest): Promise<string[]> {
  request.signal?.throwIfAborted();
  const reply = await callCodeAssist({
    url: `${backendHost()}/v1internal:fetchAvailableModels`,
    accessToken: request.accessToken,
    body: { project: request.project },
    ...(request.signal ? { signal: request.signal } : {}),
  });
  if (!reply.ok) {
    throw new ProviderHttpError({
      provider: "Gemini model discovery",
      status: reply.status,
      body: reply.text,
      headers: Object.fromEntries(reply.headers),
    });
  }
  const catalog = replyJson(reply);
  if (!isRecord(catalog)) throw new Error("Gemini model catalog returned an invalid response");
  const models = catalog.webSearchModelIds;
  if (models === undefined) return [];
  if (
    !Array.isArray(models) ||
    !models.every((model): model is string => typeof model === "string" && model.trim().length > 0)
  ) {
    throw new Error("Gemini model catalog returned invalid web search model ids");
  }
  return models;
}
