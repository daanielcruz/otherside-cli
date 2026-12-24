import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import chalk from "chalk";
import type { TranscriptImage } from "@/engine/session/record/types.ts";
import { stableMarkdownLength } from "@/kernel/std/text/markdown.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Glyph } from "@/ui/theme/theme.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

const FG_24BIT = /\x1b\[38;2;\d+;\d+;\d+m/;
const BG_24BIT = /\x1b\[48;2;\d+;\d+;\d+m/;

describe("StringViewTranscript", () => {
  it("prefixes each entry with one blank row", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([
      { kind: "user", text: "oi" },
      { kind: "assistant", text: "olá" },
    ]);
    const lines = transcript.render(40);
    expect(lines[0]).toBe("");
    const secondBlank = lines.indexOf("", 1);
    expect(secondBlank).toBeGreaterThan(0);
  });

  it("paints the user message as a full-width reverse-video bar", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "user", text: "hello there" }]);
    const [, bar] = transcript.render(40);
    expect(stringWidth(stripAnsi(bar ?? ""))).toBe(40);
    expect(stripAnsi(bar ?? "").startsWith(Glyph.chevron)).toBe(true);
    expect(BG_24BIT.test(bar ?? "")).toBe(true);
  });

  it("wraps long user text keeping every row full width", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "user", text: "word ".repeat(40).trim() }]);
    const rows = transcript.render(30).filter((line) => line.length > 0);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(stringWidth(stripAnsi(row))).toBe(30);
    }
    expect(stripAnsi(rows[1] ?? "").startsWith("  ")).toBe(true);
  });

  it("renders assistant markdown behind the themed bullet gutter", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "assistant", text: "This is **bold** text." }]);
    const [, head] = transcript.render(60);
    expect(stripAnsi(head ?? "").startsWith(Glyph.bullet)).toBe(true);
    expect(FG_24BIT.test(head ?? "")).toBe(true);
    expect(head ?? "").toContain("\x1b[1m");
  });

  it("indents assistant continuation rows under the gutter", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "assistant", text: "one\n\ntwo" }]);
    const rows = transcript.render(60).filter((line) => line.length > 0);
    expect(rows.length).toBeGreaterThan(1);
    expect(stripAnsi(rows.at(-1) ?? "").startsWith("  ")).toBe(true);
  });

  it("omits assistant entries whose markdown renders no visible text instead of drawing empty bullet rows", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([
      {
        kind: "tool",
        data: {
          name: "Bash",
          args: { command: "cat k7.txt" },
          status: "ok",
          payload: { kind: "preview", text: "1 line" },
        },
      },
      { kind: "assistant", text: "<br>" },
      { kind: "assistant", text: "   \n\n  " },
      { kind: "assistant", text: "", continuation: true },
      {
        kind: "tool",
        data: {
          name: "Bash",
          args: { command: "cat m2.txt" },
          status: "ok",
          payload: { kind: "preview", text: "1 line" },
        },
      },
    ]);
    const rows = transcript.render(80).map((line) => stripAnsi(line));
    expect(rows.some((row) => row.trim() === Glyph.bullet)).toBe(false);
    expect(rows).toEqual([
      "",
      `${Glyph.bullet} Bash(cat k7.txt)`,
      "  └ 1 line",
      "",
      `${Glyph.bullet} Bash(cat m2.txt)`,
      "  └ 1 line",
    ]);
  });

  it("renders identically across repeated renders at the same width", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([
      { kind: "user", text: "oi" },
      { kind: "assistant", text: "Olá! Como posso ajudar?" },
    ]);
    expect(transcript.render(50)).toEqual(transcript.render(50));
  });

  it("keeps every wrapped thinking row dim, not just the first", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "thinking", text: "reasoning ".repeat(20).trim() }]);
    const rows = transcript.render(30).filter((line) => line.trim().length > 0);
    expect(rows.length).toBeGreaterThan(1);
    // Every wrapped row carries the dim code; a stranded style would leave
    // continuation rows as plain text.
    for (const row of rows) expect(row).toContain("\x1b[2m");
  });

  // Collapsed reasoning is prose, so it breaks between words. Sending it through the
  // wrapper that carries raw command output instead cuts words in half at the column.
  it("wraps collapsed thinking between words", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "thinking", text: "deliberation ".repeat(12).trim() }]);
    const rows = transcript
      .render(30)
      .map((line) => stripAnsi(line))
      .filter((line) => line.trim().length > 0);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      const words = row.replace(Glyph.therefore, "").trim().split(/\s+/);
      for (const word of words) expect(word).toBe("deliberation");
    }
  });

  // Reasoning is markdown: emphasis the model put mid-sentence is styled, not spelled
  // out in its own markers. A whole line of bold is the one exception — it is spoken
  // plainly so it cannot outshine the dimmed block it belongs to.
  it("styles the emphasis inside thinking", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "thinking", text: "the **first** option" }]);
    const [, row = ""] = transcript.render(60);
    expect(stripAnsi(row)).toContain("the first option");
    expect(row).toContain("\x1b[1m");
  });

  it("speaks a whole bold line in thinking plainly", () => {
    const transcript = new StringViewTranscript();
    transcript.setEntries([{ kind: "thinking", text: "**Weighing options**\n\nthe first one" }]);
    const row = transcript.render(60)[1] ?? "";
    expect(stripAnsi(row)).toContain("Weighing options");
    expect(row).not.toContain("\x1b[1m");
  });

  // The paste is written to the image cache, so its chip is the reader's way back to
  // the picture. With nothing cached there is nothing to open and it stays plain text.
  describe("a pasted image chip", () => {
    const previousForceHyperlink = process.env.FORCE_HYPERLINK;

    beforeAll(() => {
      process.env.FORCE_HYPERLINK = "1";
    });

    afterAll(() => {
      if (previousForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
      else process.env.FORCE_HYPERLINK = previousForceHyperlink;
    });

    function chipRow(image: TranscriptImage): string {
      const transcript = new StringViewTranscript();
      transcript.setEntries([{ kind: "user", text: "olha isto", images: [image] }]);
      return transcript.render(60).find((line) => stripAnsi(line).includes("[Image #1]")) ?? "";
    }

    it("opens the cached file", () => {
      const localPath = join(tmpdir(), "image cache", "1.png");
      const row = chipRow({ id: 1, mediaType: "image/png", localPath });
      expect(row).toContain(`\x1b]8;;${pathToFileURL(localPath).href}\x1b\\[Image #1]`);
      expect(stripAnsi(row)).toContain("[Image #1]");
    });

    it("stays plain when the paste was never cached", () => {
      const row = chipRow({ id: 1, mediaType: "image/png" });
      expect(row).not.toContain("file://");
      expect(stripAnsi(row)).toContain("[Image #1]");
    });
  });

  // An error can name the page that resolves it; that page opens from every row it wraps onto.
  describe("a page an error names", () => {
    const previousForceHyperlink = process.env.FORCE_HYPERLINK;

    beforeAll(() => {
      process.env.FORCE_HYPERLINK = "1";
    });

    afterAll(() => {
      if (previousForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
      else process.env.FORCE_HYPERLINK = previousForceHyperlink;
    });

    it("links every row it wraps onto", () => {
      const verifyAt = `https://accounts.google.com/signin/continue?plt=${"z".repeat(90)}`;
      const transcript = new StringViewTranscript();
      transcript.setEntries([
        { kind: "api_error", text: `Verify your account to continue. — verify at ${verifyAt}` },
      ]);
      const urlRows = transcript.render(60).filter((line) => /accounts\.google|z{10}/.test(line));
      expect(urlRows.length).toBeGreaterThan(1);
      for (const row of urlRows) expect(row).toContain(`\x1b]8;;${verifyAt}`);
    });
  });

  describe("embedded server built-in tool blocks", () => {
    it("formats webReader, web_search_prime, and analyze_image as tool rows separated from assistant prose", () => {
      const text = [
        "A validação no Gemini segue rodando em segundo plano. Sobre os créditos do ChatGPT: deixa eu ler o artigo oficial antes de responder.**🌐 Z.ai Built-in Tool: webReader**",
        "",
        "**Input:**",
        "```json",
        '{"url":"https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans"}',
        "```",
        "*Executing on server...*",
        "**Output:**",
        '**webReader_result_summary:** [{"text": {"title": "Using Credits for Flexible Usage in ChatGPT (Personal plans) | OpenAI Help Center", "description": "Key information and FAQs about using credits.", "url": "https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans", "content": "Key i...',
        `${" ".repeat(48)}Li o artigo. No seu caso (provider codex/Daybreak sem cota), o caminho é esse:`,
      ].join("\n");

      const transcript = new StringViewTranscript();
      transcript.setEntries([{ kind: "assistant", text }]);
      const rows = transcript.render(160).map((line) => stripAnsi(line));
      const joined = rows.join("\n");

      expect(joined).not.toContain("Z.ai Built-in Tool");
      expect(joined).not.toContain("webReader_result_summary");
      expect(joined).not.toContain("Executing on server...");
      expect(
        rows.some(
          (row) =>
            row.startsWith(
              `${Glyph.bullet} A validação no Gemini segue rodando em segundo plano.`,
            ) && row.includes("deixa eu ler o artigo oficial antes de responder."),
        ),
      ).toBe(true);
      expect(
        rows.some(
          (row) =>
            row.startsWith(`${Glyph.bullet} Fetch(`) &&
            row.includes(
              "https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans",
            ),
        ),
      ).toBe(true);
      expect(
        rows.some(
          (row) =>
            row.includes("└") &&
            row.includes(
              "Using Credits for Flexible Usage in ChatGPT (Personal plans) | OpenAI Help Center — Key information and FAQs about using credits.",
            ),
        ),
      ).toBe(true);
      expect(
        rows.some((row) =>
          row.startsWith(
            `${Glyph.bullet} Li o artigo. No seu caso (provider codex/Daybreak sem cota)`,
          ),
        ),
      ).toBe(true);

      const searchAndImage = [
        'Vou pesquisar primeiro.**🌐 Z.ai Built-in Tool: web_search_prime**\n\n**Input:**\n```json\n{"search_query":"claude mythos"}\n```\n*Executing on server...*\n**Output:**\n**web_search_prime_result_summary:** [{"text": [{"title": "Claude (AI) - Wikipedia", "link": "https://en.wikipedia.org/wiki/Claude_(AI)"}]}]\n' +
          " ".repeat(48) +
          'Agora vou analisar a imagem.**🌐 Z.ai Built-in Tool: analyze_image**\n\n**Input:**\n```json\n{"imageSource":"https://example.com/ui.png","prompt":"Describe in detail what is shown in this image."}\n```\n*Executing on server...*\n**Output:**\n**analyze_image_result_summary:** [{"text": "\\"The image is a **UI screenshot** with a dark background."}]\n' +
          " ".repeat(48) +
          "Concluído.",
      ].join("\n");

      transcript.setEntries([{ kind: "assistant", text: searchAndImage }]);
      const multiRows = transcript.render(120).map((line) => stripAnsi(line));
      expect(
        multiRows.some((row) => row.startsWith(`${Glyph.bullet} Web Search("claude mythos")`)),
      ).toBe(true);
      expect(multiRows.some((row) => row.includes("Claude (AI) - Wikipedia"))).toBe(true);
      expect(
        multiRows.some((row) =>
          row.startsWith(
            `${Glyph.bullet} Analyze Image(Describe in detail what is shown in this image.)`,
          ),
        ),
      ).toBe(true);
      expect(
        multiRows.some((row) =>
          row.includes("The image is a UI screenshot with a dark background."),
        ),
      ).toBe(true);
      expect(multiRows.some((row) => row.startsWith(`${Glyph.bullet} Concluído.`))).toBe(true);
    });

    it("holds an in-progress built-in tool block in the live tail and commits preceding prose cleanly", () => {
      const preText = "Deixa eu ler o artigo oficial antes de responder.";
      const partialTool = [
        "**🌐 Z.ai Built-in Tool: webReader**",
        "",
        "**Input:**",
        "```json",
        '{"url":"https://help.openai.com/en/articles/12642688"}',
        "```",
        "*Executing on server...*",
      ].join("\n");
      const streaming = `${preText}${partialTool}\n`;

      expect(stableMarkdownLength(streaming, 0)).toBe(preText.length);
      expect(stableMarkdownLength(streaming, preText.length)).toBe(preText.length);

      const completedWithPost = [
        streaming,
        "**Output:**",
        '**webReader_result_summary:** [{"text": {"title": "Using Credits", "description": "FAQs"}}]',
        `${" ".repeat(48)}Primeiro parágrafo após a leitura.`,
        "",
        "Segundo parágrafo em andamento",
      ].join("\n");

      const secondCut = stableMarkdownLength(completedWithPost, preText.length);
      expect(secondCut).toBeGreaterThan(preText.length);
      expect(completedWithPost.slice(preText.length, secondCut)).toContain(
        "Primeiro parágrafo após a leitura.",
      );
    });
  });
});
