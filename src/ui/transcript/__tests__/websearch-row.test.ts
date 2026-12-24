import { describe, expect, it } from "bun:test";
import type { WebSearchResultMeta } from "@/kernel/std/types/message.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";
import {
  payloadFromMeta,
  payloadFromResult,
  webSearchPreview,
} from "@/ui/transcript/tool-render/payload.ts";

const links = Array.from({ length: 8 }, (_, index) => ({
  title: `Page ${index}`,
  url: `https://example.com/${index}`,
}));
const meta: WebSearchResultMeta = {
  kind: "web_search",
  query: "fixture query",
  provider: "anthropic",
  searchCount: 1,
  durationSeconds: 2,
  sources: links,
};

describe("local web search transcript", () => {
  it("reads the search count and duration from UI metadata", () => {
    expect(payloadFromMeta(meta)).toEqual({ kind: "preview", text: "Did 1 search in 2s" });
  });

  it("uses metadata instead of exposing formatted result text in a completed row", () => {
    const entry = buildToolEntryData({
      id: "r_search_1",
      kind: "tool",
      title: "WebSearch",
      input: JSON.stringify({ query: "fixture query" }),
      text: 'Web search results for query: "fixture query"\n\nSummary\n\nLinks: []',
      resultMeta: meta,
    });
    expect(entry?.payload).toEqual({ kind: "preview", text: "Did 1 search in 2s" });
  });

  it("does not display sources or result text in the local search row", () => {
    const lines = formatToolLines(
      {
        name: "WebSearch",
        args: { query: "fixture query" },
        status: "ok",
        payload: payloadFromMeta(meta),
      },
      80,
    ).map(stripAnsi);
    expect(lines.join("\n")).toContain("Did 1 search in 2s");
    expect(lines.join("\n")).not.toContain("Sources:");
    expect(lines.join("\n")).not.toContain("example.com");
    expect(lines).toHaveLength(2);
  });

  it("summarizes a saved result that kept only its model-facing text", () => {
    const text = (linkLines: number) =>
      [
        'Web search results for query: "fixture query"',
        "A **bold** summary that the row must not show.",
        ...Array.from({ length: linkLines }, () => `Links: ${JSON.stringify(links)}`),
        "REMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.",
      ].join("\n\n");
    const row = (content: string) =>
      buildToolEntryData({
        id: "r_search_saved",
        kind: "tool",
        title: "WebSearch",
        input: JSON.stringify({ query: "fixture query" }),
        text: content,
      })?.payload;
    expect(row(text(1))).toEqual({ kind: "preview", text: "Did 1 search" });
    expect(row(text(0))).toEqual({ kind: "preview", text: "Did 1 search" });
    expect(row(text(2))).toEqual({ kind: "preview", text: "Did 2 searches" });
  });

  it("summarizes a fetch or an image read saved without display metadata", () => {
    const row = (title: string, input: object, text: string) =>
      buildToolEntryData({
        id: "r_saved",
        kind: "tool",
        title,
        input: JSON.stringify(input),
        text,
      })?.payload;
    const fetch = { url: "https://example.com", prompt: "summarize" };
    expect(row("WebFetch", fetch, "# Page\n\nSome **bold** page text.")).toEqual({
      kind: "preview",
      text: "Received the page",
    });
    expect(row("WebFetch", fetch, JSON.stringify({ items: [1, 2] }))).toEqual({
      kind: "preview",
      text: "Received the page",
    });
    expect(
      row("WebFetch", fetch, JSON.stringify({ bytes: 2048, code: 200, codeText: "OK" })),
    ).toEqual({ kind: "preview", text: "Received 2.0 KB (200 OK)" });
    const image = JSON.stringify([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    expect(row("Read", { file_path: "/fixture/pic.png" }, image)).toEqual({
      kind: "preview",
      text: "Read image",
    });
  });

  it("counts a legacy summary plus eight hits as one search, not nine", () => {
    expect(webSearchPreview({ results: ["Summary", ...links], durationSeconds: 2 })).toEqual({
      kind: "preview",
      text: "Did 1 search in 2s",
    });
  });

  it("keeps legacy persisted JSON results readable", () => {
    expect(
      payloadFromResult({
        name: "WebSearch",
        args: {},
        content: JSON.stringify({ results: links, durationSeconds: 0.123 }),
      }),
    ).toEqual({ kind: "preview", text: "Did 1 search in 123ms" });
  });

  it("counts groups rather than commentary in legacy grouped results", () => {
    expect(
      webSearchPreview({
        results: ["Intro", { content: links }, "Between", { content: [] }, "Summary"],
        durationSeconds: 1.6,
      }),
    ).toEqual({ kind: "preview", text: "Did 2 searches in 2s" });
  });

  it("respects explicit zero and multi-search counts", () => {
    expect(webSearchPreview({ searchCount: 0, durationSeconds: 0 })).toEqual({
      kind: "preview",
      text: "Did 0 searches in 0ms",
    });
    expect(webSearchPreview({ searchCount: 3, results: links, durationSeconds: 1 })).toEqual({
      kind: "preview",
      text: "Did 3 searches in 1s",
    });
  });

  it("keeps unavailable markers and empty historical results distinct", () => {
    expect(webSearchPreview({ results: ["web_search_unavailable: fixture"] })).toEqual({
      kind: "preview",
      text: "web_search_unavailable: fixture",
    });
    expect(webSearchPreview({ results: [null, ""] })).toEqual({
      kind: "preview",
      text: "Did 0 searches in 0ms",
    });
  });
});
