import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { pathToFileURL } from "node:url";
import type { SessionRecord } from "@/engine/session/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import type { GeneratedImageMeta } from "@/kernel/std/types/message.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { imageRows } from "@/ui/transcript/entry-text.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { formatToolLines, formatToolPayloadLines } from "@/ui/transcript/string-view-tool.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";
import { payloadFromMeta } from "@/ui/transcript/tool-render/payload.ts";

const TS = "2026-01-01T00:00:00.000Z";

const META: GeneratedImageMeta = {
  kind: "generated_image",
  path: "/tmp/otherside-test/image-cache/gen-1-abc.png",
  mediaType: "image/png",
  width: 1024,
  height: 1536,
  generator: "codex",
  model: "gpt-image-2",
  transparent: true,
  imageRef: 3,
};

// The call came from a Claude turn; the picture came from the Codex image model.
const RECORDS: SessionRecord[] = [
  {
    type: "tool_call",
    ts: TS,
    tool_name: "GenerateImage",
    args: { prompt: "a violet star logo", transparent: true },
    call_id: "gen-1",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
  },
  {
    type: "tool_result",
    ts: TS,
    call_id: "gen-1",
    result: `Generated [Image #3] with Codex (gpt-image-2): 1024x1536 PNG, transparent background.\nSaved to ${META.path}`,
    is_error: false,
    meta: META,
  },
];

beforeAll(() => {
  registerAllBuiltins();
});

describe("generated image row", () => {
  let forceHyperlink: string | undefined;
  let noHyperlink: string | undefined;
  beforeEach(() => {
    forceHyperlink = process.env.FORCE_HYPERLINK;
    noHyperlink = process.env.NO_HYPERLINK;
    delete process.env.NO_HYPERLINK;
  });
  afterEach(() => {
    if (forceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
    else process.env.FORCE_HYPERLINK = forceHyperlink;
    if (noHyperlink === undefined) delete process.env.NO_HYPERLINK;
    else process.env.NO_HYPERLINK = noHyperlink;
  });
  it("records the image model as the producer, not the model that asked", () => {
    const entry = sessionRecordsToTranscript(RECORDS, { includeProducerMetadata: true }).find(
      (candidate) => candidate.id === "r_gen-1",
    );

    expect(entry?.producedRoute).toEqual({ provider: "codex", model: "gpt-image-2" });
    expect(entry?.producedBy).toBe("codex");
  });

  it("labels the row with the image model", () => {
    const entry = sessionRecordsToTranscript(RECORDS).find(
      (candidate) => candidate.id === "r_gen-1",
    );

    const data = entry ? buildToolEntryData(entry) : null;

    expect(data?.producerRoute).toEqual({ provider: "codex", model: "gpt-image-2" });
    const rows = renderSettledEntries(
      80,
      mapTranscriptEntries(sessionRecordsToTranscript(RECORDS)),
      "compact",
    ).map(stripAnsi);
    const head = rows.find((row) => row.includes("GenerateImage"));
    expect(head).toContain("gpt-image-2");
    expect(head).not.toContain("claude");
  });

  it("carries image data without terminal presentation bytes", () => {
    expect(payloadFromMeta(META)).toEqual({
      kind: "image",
      image: {
        imageRef: 3,
        path: META.path,
        width: 1024,
        height: 1536,
        mediaType: "image/png",
        transparent: true,
      },
    });
    expect(JSON.stringify(payloadFromMeta(META))).not.toContain("\\u001b");
  });

  for (const links of ["0", "1"]) {
    for (const width of [120, 70, 20, 5, 1]) {
      it(`renders generated images with links=${links} at ${width} columns`, () => {
        process.env.FORCE_HYPERLINK = links;
        const rows = formatToolPayloadLines(payloadFromMeta(META), "ok", width, "detailed");
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(stringWidth(row)).toBeLessThanOrEqual(width);
          expect(stripAnsi(row)).not.toContain("]8;;");
          expect(stripAnsi(row)).not.toContain("\x1b");
        }
        const plain = rows.map(stripAnsi).join("\n");
        if (width >= 70) {
          expect(plain).toContain("[Image #3] · 1024×1536 PNG · transparent");
          expect(plain).toContain("gen-1-abc.png");
        }
        if (links === "1") {
          expect(rows.join("\n")).toContain(pathToFileURL(META.path).href);
          for (const row of rows) {
            const opens = row.match(/\x1b\]8;;[^\x1b\x07]+(?:\x1b\\|\x07)/g) ?? [];
            const closes = row.match(/\x1b\]8;;(?:\x1b\\|\x07)/g) ?? [];
            expect(opens.length).toBe(closes.length);
          }
        } else {
          expect(rows.join("\n")).not.toContain("\x1b]8;");
        }
        process.env.FORCE_HYPERLINK = links === "1" ? "0" : "1";
        expect(
          formatToolPayloadLines(payloadFromMeta(META), "ok", width, "detailed").map((row) =>
            stripAnsi(row).trimEnd(),
          ),
        ).toEqual(rows.map((row) => stripAnsi(row).trimEnd()));
      });
    }
  }

  it("keeps a long cache path on one row and its full link target intact", () => {
    process.env.FORCE_HYPERLINK = "1";
    const path = `/fictional/image-cache/gen-${"a".repeat(90)}.jpg`;
    const rows = formatToolPayloadLines(payloadFromMeta({ ...META, path }), "ok", 70);
    expect(rows.length).toBe(1);
    expect(stripAnsi(rows[0] ?? "")).toContain("…");
    expect(rows[0]).toContain(pathToFileURL(path).href);
  });

  it("renders an image without a reference or known dimensions", () => {
    const { imageRef: _imageRef, width: _width, height: _height, ...image } = META;
    const rows = imageRows({ ...image, transparent: false }, 120).map(stripAnsi);
    expect(rows).toEqual([`${META.path} · PNG`]);
  });

  it("keeps resumed and live generated rows identical", () => {
    process.env.FORCE_HYPERLINK = "1";
    const entry = sessionRecordsToTranscript(RECORDS).find((row) => row.id === "r_gen-1");
    expect(entry?.resultMeta).toEqual(META);
    const data = entry && buildToolEntryData(entry);
    expect(data?.payload).toEqual(payloadFromMeta(META));
    expect(data && formatToolLines(data, 120)).toEqual(
      formatToolLines(
        {
          name: "GenerateImage",
          args: RECORDS[0]?.type === "tool_call" ? RECORDS[0].args : {},
          status: "ok",
          payload: payloadFromMeta(META),
          producerRoute: { provider: "codex", model: "gpt-image-2" },
        },
        120,
      ),
    );
  });

  for (const links of ["0", "1"]) {
    it(`renders resumed pasted images and Read image rows with links=${links}`, () => {
      process.env.FORCE_HYPERLINK = links;
      const records: SessionRecord[] = [
        {
          type: "user_message",
          ts: TS,
          content: "inspect [Image #7]",
          pastedImages: [{ id: 7, mediaType: "image/png", localPath: META.path, data: "aW1hZ2U=" }],
        },
        {
          type: "tool_call",
          ts: TS,
          tool_name: "Read",
          call_id: "read-image",
          args: { file_path: META.path },
        },
        {
          type: "tool_result",
          ts: TS,
          call_id: "read-image",
          result: "Read image",
          is_error: false,
          meta: { kind: "image", bytes: 2048 },
        },
      ];
      const entries = sessionRecordsToTranscript(records);
      expect(entries.find((entry) => entry.kind === "user")?.images?.[0]?.localPath).toBe(
        META.path,
      );
      for (const width of [70, 20]) {
        const rows = renderSettledEntries(width, mapTranscriptEntries(entries), "detailed");
        expect(rows.map(stripAnsi).join("\n")).toContain("Read image (2.0");
        expect(rows.map(stripAnsi).join("\n")).toContain("KB)");
        expect(rows.map(stripAnsi).join("\n")).not.toContain("]8;;");
        for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
        if (links === "1") {
          expect(rows.join("\n")).toContain(pathToFileURL(META.path).href);
        } else {
          expect(rows.join("\n")).not.toContain("\x1b]8;");
        }
      }
    });
  }

  it("sanitizes pasted and MCP image paths before adding links", () => {
    process.env.FORCE_HYPERLINK = "1";
    const path = "/fictional/\x1b[31mimage\x1b[0m\x07\x9b.png";
    for (const image of [{ imageRef: 7, path }, { path }]) {
      const rows = imageRows(image, 12);
      expect(rows.join("\n")).toContain(pathToFileURL("/fictional/image .png").href);
      for (const row of rows) {
        expect(stringWidth(row)).toBeLessThanOrEqual(12);
        expect(stripAnsi(row)).not.toContain("]8;;");
        expect(row).not.toContain("\x1b[31m");
        expect(stripAnsi(row)).not.toContain("\x07");
        expect(row).not.toContain("\x9b");
      }
    }
  });
});
