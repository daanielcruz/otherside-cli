import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { dispatch, type PipelineDeps } from "@/engine/tools/pipeline.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import * as markdown from "../html-markdown.ts";
import { htmlToMarkdown } from "../html-markdown.ts";
import {
  clearWebFetchCache,
  inlineCharacterBudget,
  readCappedBody,
  stripBase64DataUris,
  WebFetch,
} from "../webfetch.ts";

registerAllProviders();

const originalFetch = global.fetch;
let archiveDirectory: string;
let previousArchiveDirectory: string | undefined;

beforeEach(() => {
  clearWebFetchCache();
  archiveDirectory = mkdtempSync(join(tmpdir(), "webfetch-archive-"));
  previousArchiveDirectory = process.env.OTHERSIDE_TOOL_RESULTS_DIR;
  process.env.OTHERSIDE_TOOL_RESULTS_DIR = archiveDirectory;
});

afterEach(() => {
  global.fetch = originalFetch;
  if (previousArchiveDirectory === undefined) delete process.env.OTHERSIDE_TOOL_RESULTS_DIR;
  else process.env.OTHERSIDE_TOOL_RESULTS_DIR = previousArchiveDirectory;
  removeScratch(archiveDirectory);
});

const ctx = {
  provider: "anthropic",
  model: "claude-opus-4-6",
  sessionId: "s1",
  cwd: "/tmp",
  effort: null,
  permissionMode: "default",
} as unknown as RequestContext;

function call(url: string, id = "c1"): ToolCall {
  return { id, name: "WebFetch", input: { url } } as unknown as ToolCall;
}

function respondWith(body: string, contentType = "text/html"): ReturnType<typeof mock> {
  const fetchMock = mock(
    async () => new Response(body, { status: 200, headers: { "content-type": contentType } }),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("WebFetch", () => {
  it("returns the page itself as markdown, with no model in between", async () => {
    respondWith("<html><body><h1>Hi</h1><p>Body text.</p></body></html>");
    const res = await WebFetch.run(call("https://example.com"), ctx);
    expect(res.is_error).toBeFalsy();
    expect(res.content).toBe("# Hi\n\nBody text.");
    expect(res.meta).toEqual({ kind: "fetch", code: 200, codeText: "OK", bytes: 54 });
  });

  it("upgrades http to https and asks for markdown first", async () => {
    const fetchMock = respondWith("# Doc", "text/markdown");
    const res = await WebFetch.run(call("http://example.com/doc"), ctx);
    expect(res.content).toBe("# Doc");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.com/doc");
    expect((init.headers as Record<string, string>).Accept).toStartWith("text/markdown");
  });

  it("answers a repeat fetch from the cache", async () => {
    const fetchMock = respondWith("<p>Cached</p>");
    await WebFetch.run(call("https://example.com/a"), ctx);
    const again = await WebFetch.run(call("https://example.com/a", "c2"), ctx);
    expect(again.tool_use_id).toBe("c2");
    expect(again.content).toBe("Cached");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names the other host instead of following a cross-host redirect", async () => {
    global.fetch = mock(
      async () =>
        new Response(null, { status: 301, headers: { location: "https://other.example/x" } }),
    ) as unknown as typeof fetch;
    const res = await WebFetch.run(call("https://example.com"), ctx);
    expect(String(res.content)).toContain("https://other.example/x");
  });

  it("stops when the turn is cancelled", async () => {
    global.fetch = mock(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const turn = new AbortController();
    const pending = WebFetch.run(call("https://example.com/slow"), {
      ...ctx,
      abortSignal: turn.signal,
    });
    turn.abort();
    const res = await pending;
    expect(res).toMatchObject({ is_error: true, content: "fetch cancelled" });
  });

  it("pages a long document without gaps and gives the next character offset", async () => {
    const page = "word ".repeat(20_000);
    const fetchMock = respondWith(page, "text/plain");
    let offset = 0;
    let assembled = "";
    for (let part = 0; part < 10; part++) {
      const request = call("https://example.com/long", `part-${part}`);
      if (part > 0) request.input = { url: "https://example.com/long", offset };
      const result = await WebFetch.run(request, ctx);
      const content = String(result.content);
      expect(content.length).toBeLessThanOrEqual(inlineCharacterBudget(ctx));
      const next = content.match(/offset: (\d+)\.\]$/);
      if (!next) {
        assembled += content;
        break;
      }
      const end = Number(next[1]);
      expect(end).toBeGreaterThan(offset);
      const footer = `\n\n[WebFetch note: this page's text is ${page.length} characters long and the answer above covers only characters ${offset} to ${end}; the final ${page.length - end} were not read — to read on, call WebFetch again with the same url and offset: ${end}.]`;
      expect(content).toBe(page.slice(offset, end) + footer);
      assembled += content.slice(0, -footer.length);
      offset = end;
    }
    expect(assembled).toBe(page);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(archiveDirectory)).toEqual([]);
  });

  it("applies an offset after HTML conversion and data URI removal", async () => {
    respondWith("<p>First &amp; <b>second</b> data:image/png;base64,AAAA</p>");
    const page = "First & **second** [base64 image/png data removed]";
    const res = await WebFetch.run(
      {
        ...call("https://example.com/converted"),
        input: { url: "https://example.com/converted", offset: 8 },
      },
      ctx,
    );
    expect(res.content).toBe(page.slice(8));
  });

  it.each([
    5,
    6,
    Number.MAX_SAFE_INTEGER,
  ])("reports when offset %s is at or past the end", async (offset) => {
    respondWith("short", "text/plain");
    const result = await WebFetch.run(
      { ...call("https://example.com/end"), input: { url: "https://example.com/end", offset } },
      ctx,
    );
    expect(result.is_error).toBeFalsy();
    expect(result.content).toBe(
      `Nothing left to read from offset ${offset}: this page's text is 5 characters long.`,
    );
  });

  it.each([
    -1,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "1",
    null,
  ])("rejects invalid offset %s before fetching", async (offset) => {
    const fetchMock = respondWith("text", "text/plain");
    const result = await WebFetch.run(
      {
        ...call("https://example.com/invalid"),
        input: { url: "https://example.com/invalid", offset },
      },
      ctx,
    );
    expect(result).toMatchObject({
      is_error: true,
      content: "offset must be a non-negative safe integer",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps converted long pages stable for fifteen minutes and rebudgets each call", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const first = "first ".repeat(20_000);
      const changed = "changed ".repeat(20_000);
      let page = first;
      const fetchMock = mock(
        async () => new Response(page, { headers: { "content-type": "text/plain" } }),
      );
      global.fetch = fetchMock as unknown as typeof fetch;
      const small = CATALOG().find((model) => model.contextWindow * 4 * 0.03 < 50_000);
      if (!small) throw new Error("catalog has no small-window model");
      const smallContext = { ...ctx, provider: small.provider, model: small.id };
      const initial = await WebFetch.run(call("https://example.com/stable"), smallContext);
      page = changed;
      now += 15 * 60_000 - 1;
      const second = await WebFetch.run(
        {
          ...call("https://example.com/stable", "c2"),
          input: { url: "https://example.com/stable", offset: 500 },
        },
        ctx,
      );
      expect(String(second.content)).toStartWith(first.slice(500, 1000));
      expect(String(second.content).length).toBeGreaterThan(String(initial.content).length);
      expect(second.tool_use_id).toBe("c2");
      expect(second.meta).toEqual(initial.meta);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      now++;
      const expired = await WebFetch.run(call("https://example.com/stable", "c3"), ctx);
      expect(String(expired.content)).toStartWith(changed.slice(0, 1000));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps at most 50 MiB of converted UTF-8 text and evicts the least recently used page", async () => {
    const page = "\u00e9".repeat(4 * 1024 * 1024);
    expect(Buffer.byteLength(page, "utf8")).toBe(8 * 1024 * 1024);
    const fetchMock = respondWith(page, "text/plain");
    const read = (index: number) => WebFetch.run(call(`https://example.com/cache/${index}`), ctx);
    for (let index = 0; index < 6; index++) expect((await read(index)).is_error).toBeFalsy();
    await read(0);
    await read(6);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    for (const index of [0, 2, 3, 4, 5, 6]) await read(index);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    await read(1);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it("evicts as many old pages as needed without evicting an entry that fits the exact size limit", async () => {
    let page = "a".repeat(1024 * 1024);
    const fetchMock = mock(
      async () => new Response(page, { headers: { "content-type": "text/plain" } }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    const read = (path: string) => WebFetch.run(call(`https://example.com/${path}`), ctx);
    for (let index = 0; index < 9; index++) await read(`small/${index}`);
    page = "a".repeat(10 * 1024 * 1024);
    for (let index = 0; index < 4; index++) await read(`large/${index}`);
    page = "a".repeat(9 * 1024 * 1024);
    await read("incoming");
    expect(fetchMock).toHaveBeenCalledTimes(14);
    await read("small/8");
    for (let index = 0; index < 4; index++) await read(`large/${index}`);
    await read("incoming");
    expect(fetchMock).toHaveBeenCalledTimes(14);
    await read("small/7");
    expect(fetchMock).toHaveBeenCalledTimes(15);
  });

  it("releases expired and cleared byte accounting without evicting live pages", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const fetchMock = respondWith("a".repeat(8 * 1024 * 1024), "text/plain");
      const read = (path: string) => WebFetch.run(call(`https://example.com/${path}`), ctx);
      for (let index = 0; index < 5; index++) await read(`expired/${index}`);
      now += 60_000;
      await read("live");
      now += 14 * 60_000;
      for (let index = 0; index < 4; index++) await read(`fresh/${index}`);
      await read("live");
      expect(fetchMock).toHaveBeenCalledTimes(10);
      clearWebFetchCache();
      for (let index = 0; index < 6; index++) await read(`cleared/${index}`);
      for (let index = 0; index < 6; index++) await read(`cleared/${index}`);
      expect(fetchMock).toHaveBeenCalledTimes(16);
    } finally {
      clock.mockRestore();
    }
  });

  it("serves converted text larger than the cache limit without caching it or evicting other pages", async () => {
    const fetchMock = respondWith("<p>Kept</p>");
    await WebFetch.run(call("https://example.com/kept"), ctx);
    const convert = spyOn(markdown, "htmlToMarkdown").mockResolvedValue(
      "a".repeat(50 * 1024 * 1024 + 1),
    );
    try {
      for (let index = 0; index < 2; index++) {
        const result = await WebFetch.run(call("https://example.com/too-large-to-cache"), ctx);
        expect(result.is_error).toBeFalsy();
        expect(String(result.content)).toContain("this page's text is 52428801 characters long");
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(convert).toHaveBeenCalledTimes(2);
      expect((await WebFetch.run(call("https://example.com/kept"), ctx)).content).toBe("Kept");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      convert.mockRestore();
    }
  });

  it("rejects a body over 10 MiB instead of paging partial text, and does not cache the error", async () => {
    const fetchMock = respondWith("a".repeat(10 * 1024 * 1024 + 1), "text/plain");
    for (let index = 0; index < 2; index++) {
      const result = await WebFetch.run(call("https://example.com/over-body-limit"), ctx);
      expect(result).toMatchObject({
        is_error: true,
        content: "maxContentLength size of 10485760 exceeded",
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports an exhausted page when an offset lands inside its final UTF-16 pair", async () => {
    respondWith("\uD834\uDD1E", "text/plain");
    const result = await WebFetch.run(
      {
        ...call("https://example.com/pair"),
        input: { url: "https://example.com/pair", offset: 1 },
      },
      ctx,
    );
    expect(result.content).toBe(
      "Nothing left to read from offset 1: this page's text is 2 characters long.",
    );
  });

  it("does not split a UTF-16 pair at a page boundary", async () => {
    const page = "\uD834\uDD1E".repeat(50_000);
    respondWith(page, "text/plain");
    const first = String((await WebFetch.run(call("https://example.com/unicode"), ctx)).content);
    const offset = Number(first.match(/offset: (\d+)\.\]$/)?.[1]);
    expect(offset).toBeGreaterThan(0);
    expect(offset % 2).toBe(0);
    const second = await WebFetch.run(
      {
        ...call("https://example.com/unicode"),
        input: { url: "https://example.com/unicode", offset },
      },
      ctx,
    );
    expect(String(second.content)).toStartWith("\uD834\uDD1E");
  });
});

describe("WebFetch input", () => {
  const allowAll: PipelineDeps = { permission: async () => "allow", hooks: [] };
  const pipelineCtx = { ...ctx, scopedToolHandlers: new Map([["WebFetch", WebFetch]]) };

  it("returns the page when the call also asks a question of it in `prompt`", async () => {
    const fetchMock = respondWith("<html><body><p>Written by A. Author.</p></body></html>");
    const hookSaw: unknown[] = [];
    const res = await dispatch(
      {
        id: "c1",
        name: "WebFetch",
        input: { url: "https://example.com/article", prompt: "Who wrote this?" },
      },
      pipelineCtx,
      {
        ...allowAll,
        hooks: [
          {
            preToolUse: async (seen) => {
              hookSaw.push(seen.input);
              return seen;
            },
          },
        ],
      },
    );
    expect(res).toEqual({
      tool_use_id: "c1",
      content: "Written by A. Author.",
      meta: { kind: "fetch", code: 200, codeText: "OK", bytes: 54 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hookSaw).toEqual([{ url: "https://example.com/article" }]);
  });

  it("still refuses any other field the schema does not declare", async () => {
    const fetchMock = respondWith("<p>page</p>");
    const res = await dispatch(
      { id: "c2", name: "WebFetch", input: { url: "https://example.com", max_length: 10 } },
      pipelineCtx,
      allowAll,
    );
    expect(res.is_error).toBe(true);
    expect(String(res.content)).toContain("An unexpected parameter `max_length` was provided");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("readCappedBody", () => {
  const body = (...chunks: number[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const size of chunks) controller.enqueue(new Uint8Array(size).fill(97));
          controller.close();
        },
      }),
    );

  it("keeps a body that fills the cap exactly, with nothing after it, whole", async () => {
    const read = await readCappedBody(body(6, 4), 10);
    expect(read).toMatchObject({ truncated: false });
    expect(read.bytes.byteLength).toBe(10);
  });

  it("marks a body cut at the cap, even when the cut falls on a chunk edge", async () => {
    expect(await readCappedBody(body(6, 4, 1), 10)).toMatchObject({ truncated: true });
    const overrun = await readCappedBody(body(6, 7), 10);
    expect(overrun.truncated).toBe(true);
    expect(overrun.bytes.byteLength).toBe(10);
  });
});

describe("WebFetch inline budget", () => {
  it("takes 3% of a small window in characters", () => {
    const small = CATALOG().find((model) => model.contextWindow * 4 * 0.03 < 50_000);
    if (!small) throw new Error("catalog has no small-window model");
    const route = { provider: small.provider, model: small.id };
    expect(inlineCharacterBudget(route)).toBe(Math.floor(small.contextWindow * 4 * 0.03));
  });

  it("caps a large window at the archive limit", () => {
    expect(inlineCharacterBudget(ctx)).toBe(50_000);
  });

  it("falls back to the archive limit for a model the catalog does not know", () => {
    expect(inlineCharacterBudget({ provider: "openai", model: "custom-x" })).toBe(50_000);
  });
});

describe("htmlToMarkdown", () => {
  it("drops page chrome and keeps the content", async () => {
    const md = await htmlToMarkdown(
      "<head><link rel='x'></head><body><nav><a href='/'>Home</a></nav><header class='h'>Menu</header>" +
        "<main><h1>Title</h1><p>Text <img src='a.png'> with <b>bold</b>.</p></main>" +
        "<svg><circle/></svg><footer>Copyright</footer><script>track()</script></body>",
    );
    expect(md).toBe("# Title\n\nText  with **bold**.");
  });

  it("drops the head but keeps its title on a line of its own", async () => {
    const md = await htmlToMarkdown(
      "<html><head><title>Example &amp; Co</title><style>p{}</style></head><body><p>Body.</p><svg><title>Icon</title></svg></body></html>",
    );
    expect(md).toBe("Example & Co\n\nBody.");
  });

  it("fences preformatted code", async () => {
    expect(await htmlToMarkdown("<pre><code>a &lt; b\n</code></pre>")).toBe("```\na < b\n```");
  });
});

describe("stripBase64DataUris", () => {
  it("keeps the media type and drops the payload", () => {
    expect(stripBase64DataUris("![x](data:image/png;base64,iVBORw0KGgo=) metadata:ok")).toBe(
      "![x]([base64 image/png data removed]) metadata:ok",
    );
  });
});
