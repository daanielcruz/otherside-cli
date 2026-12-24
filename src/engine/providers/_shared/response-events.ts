import { parseSse } from "@/kernel/std/stream/sse.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import { type AssistantPhase, isAssistantPhase } from "@/kernel/std/types/message.ts";

interface ResponseEvent {
  name: string;
  data: Record<string, unknown>;
  rawData: string;
  itemId?: string;
  phase?: AssistantPhase;
}

export function responseTextDelta(
  event: ResponseEvent,
  text: string,
): Extract<ProviderEvent, { kind: "text_delta" }> {
  return {
    kind: "text_delta",
    text,
    ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function itemKey(item: Record<string, unknown>): string | undefined {
  if (typeof item.call_id === "string" && item.call_id.length > 0) return `call:${item.call_id}`;
  if (typeof item.id === "string" && item.id.length > 0) return `item:${item.id}`;
  return undefined;
}

export async function* readResponseEvents(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<ResponseEvent> {
  const completedItems = new Set<string>();
  const phases = new Map<string, AssistantPhase>();
  const hasPhaseUpdate = (item: Record<string, unknown>): boolean =>
    item.type === "message" &&
    typeof item.id === "string" &&
    isAssistantPhase(item.phase) &&
    phases.get(item.id) !== item.phase;
  const responseEvent = (
    name: string,
    data: Record<string, unknown>,
    rawData: string,
  ): ResponseEvent => {
    const item = isRecord(data.item) && data.item.type === "message" ? data.item : undefined;
    const id = item?.id ?? data.item_id;
    const itemId = typeof id === "string" && id.length > 0 ? id : undefined;
    if (itemId !== undefined && isAssistantPhase(item?.phase)) phases.set(itemId, item.phase);
    const phase = itemId === undefined ? undefined : phases.get(itemId);
    return {
      name,
      data,
      rawData,
      ...(itemId !== undefined ? { itemId } : {}),
      ...(phase !== undefined ? { phase } : {}),
    };
  };
  for await (const event of parseSse(raw)) {
    if (!event.data) continue;
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch {
      continue;
    }
    if (!isRecord(data)) continue;
    const name = event.event || (typeof data.type === "string" ? data.type : "");
    if (name === "response.output_item.done" && isRecord(data.item)) {
      const key = itemKey(data.item);
      if (key !== undefined) {
        if (completedItems.has(key) && !hasPhaseUpdate(data.item)) continue;
        completedItems.add(key);
      }
    }
    if (name === "response.completed" || name === "response.done") {
      const response = isRecord(data.response) ? data.response : undefined;
      const output = Array.isArray(response?.output) ? response.output : [];
      for (const item of output) {
        if (!isRecord(item)) continue;
        if (item.status !== undefined && item.status !== "completed") continue;
        const key = itemKey(item);
        if (key === undefined || (completedItems.has(key) && !hasPhaseUpdate(item))) continue;
        completedItems.add(key);
        const completion = { type: "response.output_item.done", item };
        yield responseEvent(completion.type, completion, JSON.stringify(completion));
      }
    }
    yield responseEvent(name, data, event.data);
  }
}
