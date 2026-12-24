import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateResponseGrok } from "@/engine/providers/xai/translate.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { stringWidth, stripAnsi } from "@/terminal-runtime";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";
import { displayNameFor } from "@/ui/transcript/tool-render/args.ts";
import { webSearchPreview } from "@/ui/transcript/tool-render/payload.ts";

const xUrl = "https://x.com/example/status/12345";
const webUrl = "https://docs.example.com/search";
const twoSources = [
  { title: "Release notes", url: webUrl },
  { title: "Post", url: xUrl },
];

describe("hosted search row", () => {
  test("anchors, settles and enriches a hosted row above the answer with one durable result", async () => {
    const root = mkdtempSync(join(tmpdir(), "hosted-row-"));
    const prior = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const broker: BrokerHandle = {
        read: () => ({
          provider: "xai",
          model: "grok-4.7",
          effort: "high",
          fastMode: false,
          permissionMode: "default",
          multiProvider: false,
        }),
        dispatch: () => {},
      };
      const session = new Session("hosted-row", root);
      let entries: readonly TranscriptEntry[] = [];
      const handle = makeTuiTurnObserver(
        makeTuiObserverDeps(
          { session, broker, turnState: broker.read() },
          {
            setTranscript: (value) => {
              entries = typeof value === "function" ? value(entries) : value;
            },
            getTranscriptEntries: () => entries,
            agentBlockText: (_name, _id, input) => JSON.stringify(input),
          },
        ),
      );
      const render = () =>
        entries
          .flatMap((entry) => {
            if (entry.kind !== "tool") return [entry.text];
            const data = buildToolEntryData(entry);
            return data ? formatToolLines(data, 80, "detailed").map(stripAnsi) : [];
          })
          .join("\n");
      const item = { type: "custom_tool_call", id: "search", name: "x_keyword_search", input: "" };
      let settledDuration: unknown;
      async function* scripted() {
        const encode = (value: object) =>
          new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
        yield encode({ type: "response.output_item.added", item });
        expect(buildToolEntryData(entries[0]!)?.status).toBe("running");
        expect(session.records).toHaveLength(0);
        yield encode({
          type: "response.custom_tool_call_input.delta",
          item_id: item.id,
          delta: '{"query":"release notes"}',
        });
        expect(render()).toContain("Searching: release notes");
        yield encode({
          type: "response.output_item.done",
          item: { ...item, status: "completed", results: [{ url: xUrl }] },
        });
        expect(buildToolEntryData(entries[0]!)?.status).toBe("ok");
        expect(render()).toContain(xUrl);
        expect(render()).not.toContain("Searching:");
        settledDuration = JSON.parse(entries[0]!.text).durationSeconds;
        expect(session.records).toHaveLength(0);
        yield encode({
          type: "response.output_text.delta",
          item_id: "answer",
          delta: "Answer after search.\n\n",
        });
        expect(buildToolEntryData(entries[0]!)?.status).toBe("ok");
        yield encode({ type: "response.completed", response: { citations: [webUrl, xUrl] } });
      }
      for await (const event of translateResponseGrok(scripted())) {
        if (event.kind === "tool_call_start") await handle.observer.tool_call_start?.(event);
        if (event.kind === "tool_call_input_delta")
          await handle.observer.tool_call_input_delta?.(event);
        if (event.kind === "text_delta") await handle.observer.text_delta?.(event);
        if (event.kind === "tool_call_complete" && event.serverResult) {
          await handle.observer.tool_call_complete?.(event);
          await handle.observer.tool_dispatch_start?.({
            kind: "tool_dispatch_start",
            id: event.id,
            name: event.name,
            input: event.input,
          });
          await handle.observer.tool_dispatch_complete?.({
            kind: "tool_dispatch_complete",
            id: event.id,
            name: event.name,
            ...event.serverResult,
          });
        }
      }
      await handle.flushAssistant();
      expect(entries.filter((entry) => entry.kind === "tool")).toHaveLength(1);
      expect(render().indexOf("X Search")).toBeLessThan(render().indexOf("Answer after search."));
      expect(render()).toContain(webUrl);
      expect(JSON.parse(entries[0]!.text).durationSeconds).toBe(settledDuration);
      expect(session.records.filter((record) => record.type === "tool_call")).toHaveLength(1);
      expect(session.records.filter((record) => record.type === "tool_result")).toHaveLength(1);
      const persisted = readFileSync(sessionPathForCwd(session.storageCwd, session.id), "utf8");
      expect(persisted.match(/"type":"tool_result"/g)).toHaveLength(1);
      expect(JSON.stringify(sessionRecordsToMessages(session.records))).toContain(webUrl);
      expect(JSON.stringify(sessionRecordsToMessages(session.records))).toContain(xUrl);
      const beforeRetry = entries.length;
      const start = {
        kind: "tool_call_start",
        id: "retry",
        name: "HostedLookup",
        serverHandled: true,
      } as const;
      await handle.observer.tool_call_start?.(start);
      await handle.observer.tool_call_start?.(start);
      expect(entries).toHaveLength(beforeRetry + 1);
      await handle.observer.tool_call_input_delta?.({
        kind: "tool_call_input_delta",
        id: "retry",
        partial: "",
        provisional: { input: {}, result: { content: "Lookup finished", isError: false } },
      });
      expect(entries.at(-1)?.id).toBe("r_retry");
      await handle.observer.stream_reset?.({
        kind: "stream_reset",
        reason: "fixture retry",
        attempt: 2,
      });
      expect(entries.filter((entry) => entry.kind === "tool").map((entry) => entry.id)).toEqual([
        "r_search",
      ]);
      expect(session.records.filter((record) => record.type === "tool_result")).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = prior;
      removeScratch(root);
    }
  });
  test.each([80, 120])("renders the running search progress at %i columns", (width) => {
    const rows = formatToolLines(
      {
        name: "WebSearch",
        args: { query: "release notes", source: "x" },
        status: "running",
        elapsedMs: 1200,
        payload: null,
      },
      width,
    );
    const plain = rows.map(stripAnsi).join("\n");
    expect(plain).toContain('"release notes"');
    expect(plain).toContain("Searching: release notes");
    expect(rows.every((row) => stringWidth(row) <= width)).toBe(true);
  });
  test.each([
    ["x", "X Search"],
    ["web", "Web Search"],
  ] as const)("names a %s search by its source", (source, label) => {
    expect(displayNameFor("WebSearch", { query: "release notes", source })).toBe(label);
  });

  test("previews the result count and every source link", () => {
    const preview = webSearchPreview({ source: "x", resultCount: 2, citations: twoSources });
    expect(preview).toMatchObject({ kind: "preview" });
    expect(JSON.stringify(preview)).toContain("2 results");
    expect(JSON.stringify(preview)).toContain(webUrl);
    expect(JSON.stringify(preview)).toContain(xUrl);
  });

  test("counts sources when the search reports no result count", () => {
    const preview = webSearchPreview({ source: "x", citations: [{ url: xUrl }] });
    expect(JSON.stringify(preview)).toContain("1 source");
  });

  test.each([
    52, 120,
  ])("renders query, X source, count and source links within %i columns", (width) => {
    const rows = formatToolLines(
      {
        name: "WebSearch",
        args: { query: "release notes", source: "x" },
        status: "ok",
        payload: webSearchPreview({ source: "x", resultCount: 2, citations: twoSources }),
      },
      width,
      "detailed",
    );
    const plain = rows.map(stripAnsi).join("\n");
    expect(plain).not.toContain("]8;;");
    expect(plain).toContain("X Search");
    expect(plain).toContain("release notes");
    expect(plain).toContain("2 results");
    expect(plain.replace(/\n\s*/g, "")).toContain(xUrl);
    expect(rows.every((row) => stringWidth(row) <= width)).toBe(true);
  });
});
