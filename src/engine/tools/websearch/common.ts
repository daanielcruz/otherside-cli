import {
  bodyChunks,
  dedupeByUrl,
  filterResults,
  type WebSearchGroup,
  type WebSearchInput,
  type WebSearchPayload,
} from "@/engine/tools/common.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import type {
  ToolResult,
  WebSearchResultMeta,
  WebSearchSource,
} from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export {
  dedupeByUrl,
  filterResults,
  invalid,
  parseInput,
  type WebSearchGroup,
  type WebSearchHit,
  type WebSearchInput,
  type WebSearchPayload,
  type WebSearchSource,
} from "@/engine/tools/common.ts";

type SearchEntry = string | WebSearchGroup;

export function searchToolResult(payload: WebSearchPayload, toolUseId: string): ToolResult {
  const entries = searchEntries(payload.results);
  const resultSources = entries.flatMap((entry) =>
    typeof entry === "string" ? [] : entry.content,
  );
  const resultUrls = new Set(resultSources.map((source) => source.url));
  const additionalSources = dedupeByUrl(payload.sources ?? []).filter(
    (source) => !resultUrls.has(source.url),
  );
  if (additionalSources.length > 0) entries.push({ content: additionalSources });
  const sources = dedupeByUrl([...(payload.sources ?? []), ...resultSources]);
  const groupCount = payload.results.filter(
    (result) => isRecord(result) && Array.isArray(result.content),
  ).length;
  const meta: WebSearchResultMeta = {
    kind: "web_search",
    query: payload.query,
    provider: payload.provider,
    searchCount: payload.searchCount ?? Math.max(1, groupCount),
    durationSeconds: payload.durationSeconds,
    sources,
  };
  return { tool_use_id: toolUseId, content: formatSearchEntries(payload.query, entries), meta };
}

function searchEntries(results: WebSearchPayload["results"]): SearchEntry[] {
  const entries: SearchEntry[] = [];
  let links: WebSearchSource[] = [];
  const flushLinks = () => {
    if (links.length > 0) entries.push({ content: dedupeByUrl(links) });
    links = [];
  };
  for (const result of results) {
    if (result == null) continue;
    if (typeof result === "string") {
      flushLinks();
      entries.push(result);
      continue;
    }
    if ("content" in result && Array.isArray(result.content)) {
      flushLinks();
      entries.push({ content: dedupeByUrl(result.content.flatMap(sourceFromResult)) });
      continue;
    }
    const [source] = sourceFromResult(result);
    if (!source) continue;
    links.push(source);
    const summary = "summary" in result ? result.summary : undefined;
    if (typeof summary === "string" && summary.trim()) {
      entries.push(`${source.title}\n${summary}`);
    }
    if (source.snippet) entries.push(`${source.title}\n${source.snippet}`);
  }
  flushLinks();
  return entries;
}

function sourceFromResult(value: unknown): WebSearchSource[] {
  if (!isRecord(value) || typeof value.url !== "string" || !value.url) return [];
  return [
    {
      title: typeof value.title === "string" && value.title ? value.title : value.url,
      url: value.url,
      ...(typeof value.snippet === "string" && value.snippet ? { snippet: value.snippet } : {}),
      ...(typeof value.date === "string" && value.date ? { date: value.date } : {}),
    },
  ];
}

function formatSearchEntries(query: string, entries: SearchEntry[]): string {
  let content = `Web search results for query: "${query}"\n\n`;
  for (const entry of entries) {
    if (typeof entry === "string") content += `${entry}\n\n`;
    else if (entry.content.length > 0) {
      const links = entry.content.map(({ title, url }) => ({ title, url }));
      content += `Links: ${JSON.stringify(links)}\n\n`;
    } else content += "No links found.\n\n";
  }
  content +=
    "\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.";
  return content.trim();
}

export function messagesSearchTool(input: WebSearchInput): Record<string, unknown> {
  return {
    type: "web_search_20250305",
    name: "web_search",
    ...(input.allowedDomains.length > 0 ? { allowed_domains: input.allowedDomains } : {}),
    ...(input.blockedDomains.length > 0 ? { blocked_domains: input.blockedDomains } : {}),
    max_uses: 8,
  };
}

export async function readSearchStream(
  response: Response,
  input: WebSearchInput,
  { requireResults = false }: { requireResults?: boolean } = {},
): Promise<{
  results: SearchEntry[];
  searchCount: number;
}> {
  if (!response.body) throw new Error("Web search response had no body");
  const results: SearchEntry[] = [];
  let text = "";
  let toolCount = 0;
  let resultCount = 0;
  const searches = requireResults ? new Map<string, "pending" | "complete">() : null;
  let messageStopped = false;
  for await (const event of parseSse(bodyChunks(response.body))) {
    if (event.data === "[DONE]") break;
    if (!event.data) continue;
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch {
      if (requireResults) throw new Error("Web search returned malformed stream data");
      continue;
    }
    if (!isRecord(data)) continue;
    const type = data.type ?? event.event;
    if (requireResults && (type === "error" || data.error != null)) {
      const code = isRecord(data.error) ? data.error.type : undefined;
      throw new Error(`Web search stream error: ${typeof code === "string" ? code : "unknown"}`);
    }
    if (requireResults && type === "message_delta" && isRecord(data.delta)) {
      const reason = data.delta.stop_reason;
      if (reason != null && reason !== "end_turn") {
        throw new Error(
          `Web search did not finish: ${typeof reason === "string" ? reason : "unknown"}`,
        );
      }
    }
    if (type === "message_stop") {
      messageStopped = true;
      break;
    }
    if (type === "content_block_delta" && isRecord(data.delta)) {
      if (typeof data.delta.text === "string") text += data.delta.text;
      continue;
    }
    if (type !== "content_block_start" || !isRecord(data.content_block)) continue;
    const block = data.content_block;
    if (block.type === "server_tool_use") {
      if (searches) {
        const { name, id } = block;
        if (name !== "web_search" || typeof id !== "string" || !id.trim() || searches.has(id)) {
          throw new Error("Web search returned an invalid or duplicate server tool call");
        }
        searches.set(id, "pending");
      }
      toolCount++;
      if (text.trim()) results.push(text.trim());
      text = "";
    } else if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "web_search_tool_result") {
      if (searches) {
        const id = block.tool_use_id;
        if (typeof id !== "string" || searches.get(id) !== "pending") {
          throw new Error("Web search returned an unmatched or duplicate result");
        }
        searches.set(id, "complete");
      }
      resultCount++;
      if (!Array.isArray(block.content)) {
        const errorCode = isRecord(block.content) ? block.content.error_code : undefined;
        const message = `Web search error: ${typeof errorCode === "string" ? errorCode : "unknown"}`;
        if (requireResults) throw new Error(message);
        results.push(message);
        continue;
      }
      const hits = block.content.flatMap((value: unknown) => {
        if (!isRecord(value)) return [];
        return sourceFromResult({
          ...value,
          url: value.url ?? value.link,
          date: value.date ?? value.page_age,
        });
      });
      results.push({
        ...(typeof block.tool_use_id === "string" ? { tool_use_id: block.tool_use_id } : {}),
        content: dedupeByUrl(filterResults(hits, input.allowedDomains, input.blockedDomains)),
      });
    }
  }
  if (requireResults && (resultCount === 0 || resultCount < toolCount)) {
    throw new Error("Web search response missing a search result block");
  }
  if (requireResults && !messageStopped) {
    throw new Error("Web search stream ended before message_stop");
  }
  if (text.trim()) results.push(text.trim());
  return { results, searchCount: Math.max(toolCount, resultCount) };
}
