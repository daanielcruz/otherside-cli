import { describe, expect, it } from "bun:test";
import { HostedSearchStream } from "@/engine/providers/xai/search/stream.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { formatToolInput } from "@/engine/session/transcript/record-format.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import { stringWidth, stripAnsi } from "@/terminal-runtime";
import { Glyph, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";

type Completion = Extract<ProviderEvent, { kind: "tool_call_complete" }>;

const OPEN_URL =
  "https://www.news.example.com/topics/first-against-second-fourth-block-final-round/";
const FIND_URL =
  "https://daily.example.org/fact-check/topics/story/2026/10/20/sample-video-first-claim.ghtml";
const PATTERN = "first claim|second claim|third claim|fourth longer claim";
const CITED_URL = "https://docs.example.com/release-notes";

/** What the provider stream records for one server-side search item. */
function hostedCompletion(item: Record<string, unknown>, response: object = {}): Completion {
  const stream = new HostedSearchStream();
  const events = [
    ...stream.observe("response.output_item.added", { item: { ...item, status: "in_progress" } }),
    ...stream.observe("response.output_item.done", { item }),
    ...stream.observe("response.completed", { response }),
  ];
  const completion = events.find(
    (event): event is Completion => event.kind === "tool_call_complete",
  );
  if (!completion?.serverResult) throw new Error("no hosted completion");
  return completion;
}

const openPage = (): Completion =>
  hostedCompletion({
    type: "web_search_call",
    id: "ws_open",
    status: "completed",
    action: { type: "open_page", url: OPEN_URL },
  });

const findInPage = (): Completion =>
  hostedCompletion({
    type: "web_search_call",
    id: "ws_find",
    status: "completed",
    action: { type: "find_in_page", url: FIND_URL, pattern: PATTERN },
  });

/** Rows a call shows while the session is live, from the entry the dispatch handlers build. */
function liveRows(call: Completion, width: number, presentation: TranscriptPresentation): string[] {
  const data = buildToolEntryData({
    id: `r_${call.id}`,
    kind: "tool",
    title: call.name,
    text: call.serverResult?.content ?? "",
    isError: call.serverResult?.isError ?? false,
    input: formatToolInput(call.input),
  });
  if (data === null) throw new Error("no tool row");
  return entryLines({ kind: "tool", data }, width, presentation).map(stripAnsi);
}

/** Rows the same call shows once the session is resumed from its records. */
function resumedRows(call: Completion, width: number, presentation: TranscriptPresentation) {
  const records: SessionRecord[] = [
    {
      type: "tool_call",
      ts: "2026-10-24T00:00:00.000Z",
      tool_name: call.name,
      args: call.input,
      call_id: call.id,
    },
    {
      type: "tool_result",
      ts: "2026-10-24T00:00:01.000Z",
      call_id: call.id,
      result: call.serverResult?.content ?? "",
      is_error: call.serverResult?.isError ?? false,
    },
  ];
  const [entry] = mapTranscriptEntries(sessionRecordsToTranscript(records));
  if (entry === undefined) throw new Error("no resumed row");
  return entryLines(entry, width, presentation).map(stripAnsi);
}

describe("server-side page actions", () => {
  it("titles a page read by its shortened address, and says it read the page", () => {
    const rows = liveRows(openPage(), 120, "compact");

    expect(rows).toEqual([
      `${Glyph.bullet} Open page(news.example.com/topics/first-against-second-fourth-block-final-round/)`,
      `${GUTTER_HEAD}Page read`,
    ]);
  });

  it("titles a search inside a page by address and quoted pattern, each cut in cells", () => {
    for (const width of [120, 72]) {
      const [title, result] = liveRows(findInPage(), width, "compact");

      expect(stringWidth(title ?? "")).toBe(width);
      expect(title).toStartWith(`${Glyph.bullet} Find in page(daily.example.org/fact-ch`);
      expect(title).toMatch(/…, "first claim\|[^"]*…"\)$/);
      expect(result).toBe(`${GUTTER_HEAD}Searched page`);
    }
  });

  it("clips a long page address to the row and still closes the title", () => {
    const [title] = liveRows(openPage(), 72, "compact");

    expect(title).toStartWith(
      `${Glyph.bullet} Open page(news.example.com/topics/first-against-second`,
    );
    expect(title).toEndWith("…)");
    expect(stringWidth(title ?? "")).toBe(72);
  });

  it("shows the whole address and pattern in the detailed view", () => {
    const rows = liveRows(findInPage(), 72, "detailed");
    const title = rows.slice(0, -1).map((row, index) => (index === 0 ? row : row.trimStart()));

    expect(title.join("")).toBe(`${Glyph.bullet} Find in page(${FIND_URL}, "${PATTERN}")`);
    expect(rows.at(-1)).toBe(`${GUTTER_HEAD}Searched page`);
  });

  it("never shows how the call ran as one of its arguments", () => {
    for (const presentation of ["compact", "detailed"] as const) {
      const text = [openPage(), findInPage()]
        .flatMap((call) => liveRows(call, 200, presentation))
        .join("\n");

      for (const field of [
        "provider",
        "xai",
        "source",
        "elapsed_ms",
        "durationSeconds",
        "hostedCall",
      ]) {
        expect(text).not.toContain(field);
      }
      expect(text).not.toContain("0 sources");
    }
  });

  it("renders a resumed call exactly as the live one", () => {
    for (const call of [openPage(), findInPage()]) {
      for (const presentation of ["compact", "detailed"] as const) {
        expect(resumedRows(call, 72, presentation)).toEqual(liveRows(call, 72, presentation));
      }
    }
  });

  it("reads the action from the fields of a call recorded without the provider's item", () => {
    const legacy = (call: Completion): Completion => {
      const { hostedCall: _item, ...fields } = call.input as Record<string, unknown>;
      return { ...call, input: fields };
    };

    expect(resumedRows(legacy(openPage()), 120, "compact")).toEqual(
      liveRows(openPage(), 120, "compact"),
    );
    expect(resumedRows(legacy(findInPage()), 120, "compact")).toEqual(
      liveRows(findInPage(), 120, "compact"),
    );
  });

  it("titles a page action the same way whichever provider recorded it", () => {
    const fieldsOnly = {
      elapsed_ms: 420,
      durationSeconds: 0.42,
      url: FIND_URL,
      pattern: PATTERN,
    };
    const [title] = formatToolLines(
      { name: "WebSearch", args: fieldsOnly, status: "ok", payload: null },
      72,
    ).map(stripAnsi);

    expect(title).toBe(liveRows(findInPage(), 72, "compact")[0]);
  });

  it("keeps a failed page action an error, naming what failed", () => {
    const failed = hostedCompletion({
      type: "web_search_call",
      id: "ws_failed",
      status: "failed",
      action: { type: "open_page", url: OPEN_URL },
    });

    expect(failed.serverResult?.isError).toBe(true);
    expect(liveRows(failed, 120, "compact")[1]).toBe(`${GUTTER_HEAD}Open page failed`);
  });

  it("lists the citations a page action did bring back, as a search does", () => {
    const cited = hostedCompletion(
      {
        type: "web_search_call",
        id: "ws_cited",
        status: "completed",
        action: { type: "open_page", url: CITED_URL },
      },
      { citations: [{ url: CITED_URL, title: "Release notes" }] },
    );

    expect(liveRows(cited, 120, "compact").slice(1)).toEqual([
      `${GUTTER_HEAD}1 source`,
      `    1. Release notes — ${CITED_URL}`,
    ]);
  });

  it("leaves a search titled by its query", () => {
    const search = hostedCompletion(
      {
        type: "web_search_call",
        id: "ws_search",
        status: "completed",
        action: { type: "search", query: "segundo turno debate" },
      },
      { citations: [CITED_URL] },
    );

    expect(liveRows(search, 120, "compact")[0]).toBe(
      `${Glyph.bullet} Web Search("segundo turno debate")`,
    );
  });
});
