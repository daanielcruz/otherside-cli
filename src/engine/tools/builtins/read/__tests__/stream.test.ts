import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { pdfPageCount } from "@/engine/tools/_infra/pdf-read.ts";
import {
  formatNumberedLines,
  numberLinesFromStream,
  Read,
} from "@/engine/tools/builtins/read/read.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const dir = mkdtempSync(join(tmpdir(), "read-stream-"));
afterAll(() => removeScratch(dir));

function writeLines(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

function readContext(model = "claude-opus-5-5"): RequestContext {
  return {
    provider: "anthropic",
    model,
    sessionId: "pdf-test",
    cwd: dir,
    permissionMode: "default",
  } as RequestContext;
}

function writeCompressedPdf(name: string, pages: number): string {
  const pageIds = Array.from({ length: pages }, (_, index) => index + 3);
  const objects = [
    `<< /Type /Pages /Count ${pages} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>`,
    ...pageIds.map(() => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"),
  ];
  let offset = 0;
  const index = objects.map((body, position) => {
    const entry = `${position + 2} ${offset}`;
    offset += Buffer.byteLength(`${body}\n`);
    return entry;
  });
  const prefix = `${index.join(" ")}\n`;
  const compressed = deflateSync(Buffer.from(`${prefix}${objects.join("\n")}\n`));
  const streamId = pages + 3;
  const xrefId = streamId + 1;
  const header = Buffer.from("%PDF-1.5\n");
  const catalog = Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  const stream = Buffer.concat([
    Buffer.from(
      `${streamId} 0 obj\n<< /Type /ObjStm /N ${objects.length} /First ${Buffer.byteLength(prefix)} /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    ),
    compressed,
    Buffer.from("\nendstream\nendobj\n"),
  ]);
  const xrefOffset = header.length + catalog.length + stream.length;
  const entries = Buffer.alloc((xrefId + 1) * 7);
  entries.writeUInt16BE(65535, 5);
  for (let id = 1; id <= xrefId; id++) {
    const compressedObject = id >= 2 && id < streamId;
    const directOffset = id === 1 ? header.length : header.length + catalog.length;
    let location = directOffset;
    if (compressedObject) location = streamId;
    else if (id === xrefId) location = xrefOffset;
    entries[id * 7] = compressedObject ? 2 : 1;
    entries.writeUInt32BE(location, id * 7 + 1);
    entries.writeUInt16BE(compressedObject ? id - 2 : 0, id * 7 + 5);
  }
  const path = join(dir, name);
  writeFileSync(
    path,
    Buffer.concat([
      header,
      catalog,
      stream,
      Buffer.from(
        `${xrefId} 0 obj\n<< /Type /XRef /Root 1 0 R /Size ${xrefId + 1} /W [1 4 2] /Length ${entries.length} >>\nstream\n`,
      ),
      entries,
      Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`),
    ]),
  );
  return path;
}

function readWithIsolatedPdfTools(
  filePath: string,
  options: {
    pdfinfo?: { status: number | null; stdout: string };
    pages?: string;
    provider?: string;
  } = {},
): {
  inspection: { ok: boolean; pageCount?: number | null; error?: string };
  result: ToolResult;
  eventLoopProgress: boolean;
  abortForwarded: boolean;
} {
  // Process mocks live only in this child; the parent's modules and PATH stay untouched.
  const script = `
    globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
    const processTools = await import("node:child_process");
    const { spyOn } = await import("bun:test");
    spyOn(processTools, "spawnSync").mockReturnValue({ status: null, stdout: "", stderr: "" });
    const processRunner = await import(${JSON.stringify(import.meta.resolve("@/kernel/std/proc/run-process.ts"))});
    const abortSignal = new AbortController().signal;
    const countResult = ${JSON.stringify(options.pdfinfo ?? { status: null, stdout: "" })};
    const countProbe = spyOn(processRunner, "runProcessSafely").mockImplementation(async (command, args, settings) => {
      if (command !== "pdfinfo" || args[0] !== ${JSON.stringify(filePath)} || settings.timeout !== 10000) {
        throw new Error("Unexpected PDF process options");
      }
      if (settings.abortSignal !== undefined && settings.abortSignal !== abortSignal) {
        throw new Error("PDF abort signal was not preserved");
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { code: countResult.status ?? 1, stdout: countResult.stdout, stderr: "" };
    });
    await import(${JSON.stringify(import.meta.resolve("@/engine/providers/bootstrap.ts"))});
    const { Read } = await import(${JSON.stringify(import.meta.resolve("../read.ts"))});
    const { inspectPdf } = await import(${JSON.stringify(import.meta.resolve("@/engine/tools/_infra/pdf-read.ts"))});
    let eventLoopProgress = false;
    const timer = setTimeout(() => { eventLoopProgress = true; }, 0);
    const inspected = await inspectPdf(${JSON.stringify(filePath)});
    clearTimeout(timer);
    const inspection = inspected.ok ? { ok: true, pageCount: inspected.pageCount } : inspected;
    const result = await Read.run(
      { id: "pdf-isolated", name: "Read", input: ${JSON.stringify({ file_path: filePath, ...(options.pages ? { pages: options.pages } : {}) })} },
      { ...${JSON.stringify({ ...readContext(), ...(options.provider ? { provider: options.provider } : {}) })}, abortSignal },
    );
    const abortForwarded = countProbe.mock.calls.at(-1)?.[2]?.abortSignal === abortSignal;
    console.log(JSON.stringify({ inspection, result, eventLoopProgress, abortForwarded }));
  `;
  const child = Bun.spawnSync([process.execPath, "--eval", script], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString());
}

describe("numberLinesFromStream", () => {
  test("matches formatNumberedLines for the same range", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line number ${i + 1}`);
    const path = writeLines("plain.txt", lines);
    const streamed = await numberLinesFromStream(path, { startLine: 51, limit: 20 }, 25_000);
    const inMemory = formatNumberedLines(`${lines.join("\n")}\n`, { startLine: 51, limit: 20 });
    expect(streamed.output).toBe(inMemory.output);
    expect(streamed.rawContent).toBe(inMemory.rawContent);
    expect(streamed.emitted).toBe(inMemory.emitted);
    expect(streamed.totalLines).toBe(inMemory.totalLines);
  });

  test("counts total lines past the requested range", async () => {
    const path = writeLines("tail.txt", ["a", "b", "c", "d", "e"]);
    const result = await numberLinesFromStream(path, { startLine: 2, limit: 2 }, 25_000);
    expect(result.emitted).toBe(2);
    expect(result.totalLines).toBe(5);
    expect(result.output).toBe("2\tb\n3\tc");
  });

  test("a start past the end of the file emits nothing but reports totals", async () => {
    const path = writeLines("short.txt", ["only", "two"]);
    const result = await numberLinesFromStream(path, { startLine: 11, limit: 5 }, 25_000);
    expect(result.emitted).toBe(0);
    expect(result.totalLines).toBe(2);
  });

  test("a range without a limit runs to the end of the file", async () => {
    const path = writeLines("open-end.txt", ["a", "b", "c", ""]);
    const result = await numberLinesFromStream(path, { startLine: 2 }, 25_000);
    expect(result.output).toBe("2\tb\n3\tc\n4\t");
    expect(result.totalLines).toBe(4);
  });

  test("a line outside the range costs no memory and one inside it comes whole", async () => {
    const wide = "x".repeat(50_000);
    const path = writeLines("wide.txt", ["y".repeat(9_000_000), wide, "after"]);
    const result = await numberLinesFromStream(path, { startLine: 2, limit: 1 }, 25_000);
    expect(result.output).toBe(`2\t${wide}`);
    expect(result.totalLines).toBe(3);
  });

  test("a selection that cannot fit the token limit ends the read early", async () => {
    const path = writeLines("endless.txt", ["z".repeat(9_000_000)]);
    const result = await numberLinesFromStream(path, { startLine: 1, limit: 1 }, 1_000);
    expect(result.rawContent.length).toBeGreaterThan(128_000);
    expect(result.rawContent.length).toBeLessThan(4_000_000);
  });

  test("a file without a trailing newline keeps its last line", async () => {
    const path = join(dir, "no-newline.txt");
    writeFileSync(path, "first\nlast");
    const result = await numberLinesFromStream(path, { startLine: 1, limit: 10 }, 25_000);
    expect(result.totalLines).toBe(2);
    expect(result.output).toBe("1\tfirst\n2\tlast");
  });
});

describe("Read PDF blocks", () => {
  test("stores a native PDF block without rendering pages", async () => {
    const filePath = writeCompressedPdf("native.pdf", 1);
    const data = readFileSync(filePath);
    const pageCount = await pdfPageCount(filePath);
    const result = await Read.run(
      { id: "pdf-native", name: "Read", input: { file_path: filePath } },
      readContext(),
    );
    expect(result.is_error).toBeUndefined();
    expect(Array.isArray(result.content)).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: `[PDF] ${filePath} — ${pageCount === null ? "page count unknown" : "1 page(s)"}`,
      },
      {
        type: "pdf",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: data.toString("base64"),
        },
        filename: "native.pdf",
        pageCount,
        bytes: data.length,
      },
    ]);
  });

  test.skipIf(Bun.which("pdfinfo") === null)(
    "reads a PDF whose page objects are compressed",
    async () => {
      const filePath = writeCompressedPdf("compressed.pdf", 3);
      expect(readFileSync(filePath).toString("latin1")).not.toMatch(/\/Type\s*\/Page\b/);
      const result = await Read.run(
        { id: "pdf-compressed", name: "Read", input: { file_path: filePath } },
        readContext(),
      );
      expect(await pdfPageCount(filePath)).toBe(3);
      expect(result.is_error).toBeUndefined();
      expect(result.content).toEqual([
        { type: "text", text: `[PDF] ${filePath} — 3 page(s)` },
        expect.objectContaining({ type: "pdf", pageCount: 3 }),
      ]);
    },
  );

  test.skipIf(Bun.which("pdfinfo") === null)(
    "applies page limits using compressed page metadata",
    async () => {
      const filePath = writeCompressedPdf("compressed-many.pdf", 11);
      const result = await Read.run(
        { id: "pdf-compressed-many", name: "Read", input: { file_path: filePath } },
        readContext(),
      );
      expect(result.is_error).toBe(true);
      expect(await pdfPageCount(filePath)).toBe(11);
      expect(result.content).toContain("11 pages");
      expect(result.content).toContain("pages parameter");
    },
  );

  test("yields while counting PDF pages and forwards the read abort signal", () => {
    const filePath = writeCompressedPdf("async-count.pdf", 3);
    const { result, eventLoopProgress, abortForwarded } = readWithIsolatedPdfTools(filePath, {
      pdfinfo: { status: 0, stdout: "Pages: 3\n" },
    });
    expect(result.is_error).toBeUndefined();
    expect(eventLoopProgress).toBe(true);
    expect(abortForwarded).toBe(true);
  });

  test("preserves native PDF bytes when pdfinfo and the renderer are unavailable", () => {
    const filePath = writeCompressedPdf("unknown-count.pdf", 3);
    const { inspection, result } = readWithIsolatedPdfTools(filePath);
    expect(inspection).toEqual({ ok: true, pageCount: null });
    expect(result.is_error).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: `[PDF] ${filePath} — page count unknown` },
      {
        type: "pdf",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: readFileSync(filePath).toString("base64"),
        },
        filename: "unknown-count.pdf",
        pageCount: null,
        bytes: readFileSync(filePath).length,
      },
    ]);
  });

  test.each([
    { status: 1, stdout: "" },
    { status: 0, stdout: "Title: fixture\n" },
    { status: null, stdout: "" },
  ])("keeps an unavailable page count unknown for pdfinfo result %j", (pdfinfo) => {
    const filePath = writeCompressedPdf("failed-count.pdf", 3);
    const { inspection, result } = readWithIsolatedPdfTools(filePath, { pdfinfo });
    expect(inspection).toEqual({ ok: true, pageCount: null });
    expect(result.is_error).toBeUndefined();
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "pdf", pageCount: null }),
    );
  });

  test("does not invent range bounds from an unknown count", () => {
    const filePath = writeCompressedPdf("unknown-range.pdf", 3);
    const { result } = readWithIsolatedPdfTools(filePath, { pages: "1-2" });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("pdftoppm");
    expect(result.content).not.toContain("outside");
    expect(result.content).not.toContain("empty page tree");
  });

  test("validates known page bounds before rendering", () => {
    const filePath = writeCompressedPdf("known-range.pdf", 3);
    const { result } = readWithIsolatedPdfTools(filePath, {
      pages: "2-4",
      pdfinfo: { status: 0, stdout: "Pages: 3\n" },
    });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("outside this PDF's 3 pages");
  });

  test("requires ranges for a known eleven-page count without a renderer", () => {
    const filePath = writeCompressedPdf("known-many.pdf", 11);
    const { result } = readWithIsolatedPdfTools(filePath, {
      pdfinfo: { status: 0, stdout: "Pages: 11\n" },
    });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("11 pages");
    expect(result.content).toContain("pages parameter");
  });

  test("rejects a known zero-page count without confusing it with unknown", () => {
    const filePath = writeCompressedPdf("zero-count.pdf", 1);
    const { inspection, result } = readWithIsolatedPdfTools(filePath, {
      pdfinfo: { status: 0, stdout: "Pages: 0\n" },
    });
    expect(inspection).toEqual({ ok: false, error: "PDF has an empty page tree." });
    expect(result.is_error).toBe(true);
    expect(result.content).toBe("PDF has an empty page tree.");
  });

  test("rejects an empty file before requesting its page count", () => {
    const filePath = join(dir, "empty.pdf");
    writeFileSync(filePath, "");
    const { inspection, result } = readWithIsolatedPdfTools(filePath);
    expect(inspection).toEqual({ ok: false, error: `PDF file is empty: ${filePath}` });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("empty");
  });

  test("preserves encryption checks when the page count is unavailable", () => {
    const filePath = join(dir, "encrypted.pdf");
    writeFileSync(filePath, "%PDF-1.7\n/Encrypt 1 0 R\n%%EOF");
    const { result } = readWithIsolatedPdfTools(filePath);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("password-protected");
  });

  test("preserves the native size limit when the page count is unavailable", () => {
    const filePath = join(dir, "large.pdf");
    const data = Buffer.alloc(20 * 1024 * 1024 + 1);
    data.write("%PDF-1.7\n");
    writeFileSync(filePath, data);
    const { inspection, result } = readWithIsolatedPdfTools(filePath);
    expect(inspection).toEqual({ ok: true, pageCount: null });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("maximum allowed size");
  });

  test("validates the PDF header before capability checks", async () => {
    const filePath = join(dir, "invalid.pdf");
    writeFileSync(filePath, "not a PDF");
    const result = await Read.run(
      { id: "pdf-invalid", name: "Read", input: { file_path: filePath } },
      readContext("unknown"),
    );
    expect(result.content).toBe("File is not a valid PDF (missing %PDF- header).");
  });
});
