import { streamErrorToHttpError } from "@/engine/providers/_shared/retry.ts";
import { toolArgumentsObject } from "@/engine/providers/_shared/streaming-json-repair.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { HostedToolCompletion } from "@/kernel/std/types/message.ts";
import type { HostedSearchSource } from "@/kernel/std/types/search.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const X_SEARCH_FUNCTIONS: ReadonlySet<string> = new Set([
  "x_search",
  "x_keyword_search",
  "x_semantic_search",
  "x_user_search",
  "x_thread_fetch",
]);
interface SearchCall {
  id: string;
  source: HostedSearchSource;
  startedAt: number;
  elapsed: number;
  item: Record<string, unknown>;
  buffer: string;
  initialFields?: Record<string, unknown>;
  completed: boolean;
}
interface SearchCitation {
  url: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

function searchSource(item: Record<string, unknown>): HostedSearchSource | null {
  if (item.type === "web_search_call") return "web";
  if (item.type === "x_search_call") return "x";
  if (
    item.type === "custom_tool_call" &&
    typeof item.name === "string" &&
    X_SEARCH_FUNCTIONS.has(item.name)
  )
    return "x";
  return null;
}

export function hostedSearchReplay(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input) || input.provider !== "xai" || !isRecord(input.hostedCall)) return null;
  return searchSource(input.hostedCall) ? input.hostedCall : null;
}

function citation(value: unknown): SearchCitation | null {
  const record = typeof value === "string" ? { url: value } : value;
  if (!isRecord(record) || typeof record.url !== "string") return null;
  try {
    const url = new URL(record.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  } catch {
    return null;
  }
  return {
    url: record.url,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof record.start_index === "number" ? { start_index: record.start_index } : {}),
    ...(typeof record.end_index === "number" ? { end_index: record.end_index } : {}),
  };
}

function citationSource(url: string): HostedSearchSource {
  const host = new URL(url).hostname.toLowerCase();
  return host === "x.com" ||
    host.endsWith(".x.com") ||
    host === "twitter.com" ||
    host.endsWith(".twitter.com")
    ? "x"
    : "web";
}

function actionFields(call: SearchCall): Record<string, unknown> {
  const item = call.item;
  const parsedInput = typeof item.input === "string" ? toolArgumentsObject(item.input) : item.input;
  const action = isRecord(item.action) ? item.action : {};
  const input = isRecord(parsedInput) ? parsedInput : (toolArgumentsObject(call.buffer) ?? {});
  const fields = {
    ...call.initialFields,
    ...(call.source === "x" ? { ...input, ...action } : action),
  };
  if (fields.type === "open_page") return { url: fields.url ?? "" };
  if (fields.type === "find_in_page" || fields.type === "find")
    return { url: fields.url ?? "", pattern: fields.pattern ?? "" };
  let query = typeof fields.query === "string" ? fields.query : "";
  if (!query && Array.isArray(fields.queries))
    query = fields.queries.filter((value): value is string => typeof value === "string").join("; ");
  if (!query && typeof fields.url === "string") query = fields.url;
  return { ...input, query };
}

function searchErrorBody(error: unknown, source: HostedSearchSource): string {
  const details = isRecord(error) ? error : { message: String(error) };
  const message =
    typeof details.message === "string" ? details.message : String(details.code ?? "Search failed");
  const label = source === "x" ? "X search" : "Web search";
  return JSON.stringify({ error: { ...details, message: `${label}: ${message}` } });
}

/** Collects provider-owned searches until their response supplies the citation ledger. */
export class HostedSearchStream {
  private readonly calls = new Map<string, SearchCall>();
  private readonly citations = new Map<string, SearchCitation>();

  *observe(name: string, data: Record<string, unknown>): Generator<ProviderEvent> {
    const progressType = name.startsWith("response.web_search_call.")
      ? "web_search_call"
      : name.startsWith("response.x_search_call.")
        ? "x_search_call"
        : null;
    if (progressType && typeof data.item_id === "string" && !this.calls.has(data.item_id)) {
      yield* this.observe("response.output_item.added", {
        item: { id: data.item_id, type: progressType },
      });
    }
    if (
      (name === "response.output_item.added" || name === "response.output_item.done") &&
      isRecord(data.item)
    ) {
      const item = data.item;
      const source = searchSource(item);
      if (source) {
        const id = typeof item.id === "string" ? item.id : "";
        if (!id) return;
        let call = this.calls.get(id);
        if (!call) {
          call = {
            id,
            source,
            item,
            startedAt: Date.now(),
            elapsed: 0,
            buffer: "",
            completed: false,
          };
          call.initialFields = actionFields(call);
          this.calls.set(id, call);
          yield {
            kind: "tool_call_start",
            id,
            name: "WebSearch",
            serverHandled: true,
            input: this.completion(call, []).input,
          };
        }
        call.item = item;
        if (name === "response.output_item.done") {
          if (!call.completed) {
            call.elapsed = Date.now() - call.startedAt;
            call.completed = true;
            const complete = this.completion(call, []);
            yield {
              kind: "tool_call_input_delta",
              id,
              partial: "",
              provisional: { input: complete.input, result: complete.serverResult },
            };
          }
          if (item.error) {
            const rawBody = searchErrorBody(item.error, source);
            throw streamErrorToHttpError({
              provider: "xai/responses",
              rawBody,
              fallbackStatus: 403,
            });
          }
        }
      }
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isRecord(block)) this.addCitations(block.annotations);
        }
      }
    }
    if (
      name === "response.custom_tool_call_input.delta" ||
      name === "response.custom_tool_call_input.done"
    ) {
      const call = typeof data.item_id === "string" ? this.calls.get(data.item_id) : undefined;
      if (call) {
        if (typeof data.delta === "string") call.buffer += data.delta;
        if (typeof data.input === "string") call.buffer = data.input;
        yield {
          kind: "tool_call_input_delta",
          id: call.id,
          partial: typeof data.delta === "string" ? data.delta : "",
          provisional: { input: this.completion(call, []).input },
        };
      }
    }
    if (name === "response.output_text.annotation.added") this.addCitations([data.annotation]);
    if (
      name === "response.completed" ||
      name === "response.done" ||
      name === "response.incomplete"
    ) {
      const response = isRecord(data.response) ? data.response : {};
      this.addCitations(response.citations);
      if (Array.isArray(response.output)) {
        for (const item of response.output) {
          if (!isRecord(item)) continue;
          if (
            searchSource(item) &&
            (item.status === undefined || item.status === "completed" || item.status === "failed")
          ) {
            yield* this.observe("response.output_item.done", { item });
          }
          if (item.type === "message" && Array.isArray(item.content)) {
            for (const block of item.content)
              if (isRecord(block)) this.addCitations(block.annotations);
          }
        }
      }
      yield* this.finish();
    }
  }

  private addCitations(values: unknown): void {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      const entry = citation(value);
      if (entry) this.citations.set(entry.url, { ...this.citations.get(entry.url), ...entry });
    }
  }

  private *finish(): Generator<ProviderEvent> {
    const calls = [...this.calls.values()].filter((call) => call.completed);
    for (const call of calls) yield this.completion(call, calls);
    this.calls.clear();
  }

  private completion(
    call: SearchCall,
    calls: SearchCall[],
  ): Extract<ProviderEvent, { kind: "tool_call_complete" }> & {
    serverResult: HostedToolCompletion["result"];
  } {
    const action = isRecord(call.item.action) ? call.item.action : {};
    const rawSources = Array.isArray(action.sources) ? action.sources : call.item.results;
    const results = Array.isArray(rawSources)
      ? rawSources.map(citation).filter((value) => value !== null)
      : [];
    const sources = new Map(results.map((entry) => [entry.url, entry]));
    // Response-wide citations belong to the source, not to every query in it.
    const lastForSource = calls.findLast((other) => other.source === call.source) === call;
    if (lastForSource) {
      for (const entry of this.citations.values()) {
        const source = citationSource(entry.url);
        const belongsHere =
          source === call.source ||
          (!calls.some((other) => other.source === source) && call === calls.at(-1));
        if (belongsHere) sources.set(entry.url, { ...sources.get(entry.url), ...entry });
      }
    }
    const citations = [...sources.values()];
    const input = {
      ...actionFields(call),
      provider: "xai",
      source: call.source,
      elapsed_ms: call.elapsed,
      durationSeconds: call.elapsed / 1000,
      hostedCall: call.item,
    };
    const result = {
      provider: "xai",
      source: call.source,
      ...actionFields(call),
      results: citations,
      citations,
      // A citation ledger counts sources, not undisclosed fetched posts.
      ...(Array.isArray(rawSources) ? { resultCount: rawSources.length } : {}),
      durationSeconds: call.elapsed / 1000,
      ...(call.item.error ? { error: call.item.error } : {}),
    };
    return {
      kind: "tool_call_complete",
      id: call.id,
      name: "WebSearch",
      input,
      serverHandled: true,
      serverResult: {
        content: JSON.stringify(result),
        isError: call.item.status === "failed" || !!call.item.error,
      },
    };
  }
}
