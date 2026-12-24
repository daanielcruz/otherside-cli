import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { searchDuckDuckGo } from "@/engine/tools/duckduckgo.ts";
import { buildZaiWebSearchBody, searchZai } from "@/engine/tools/zai.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";

registerAllProviders();

const ctx: RequestContext = {
  provider: "zai",
  model: "glm-5.2",
  sessionId: "glm-websearch-test",
  cwd: process.cwd(),
  permissionMode: "default",
  effort: "max",
};

const configDir = join(process.cwd(), `.glm-websearch-test-${process.pid}`);
const priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;

beforeAll(() => {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "credentials.json"),
    JSON.stringify({ zai: { apiKey: "fixture-key.fixture-secret" } }),
  );
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
});

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(configDir);
});

describe("zai websearch wiring", () => {
  it("uses searchZai (server-side web_search_20260209), never the DuckDuckGo fallback", () => {
    const cfg = getProviderConfig("zai");
    expect(cfg).toBeDefined();
    expect(cfg?.webSearch).toBe(searchZai);
    expect(cfg?.webSearch).not.toBe(searchDuckDuckGo);
  });

  it("builds a body that targets the Z.AI web_search_20260209 server-side tool", () => {
    const body = buildZaiWebSearchBody("test query", ctx) as Record<string, unknown>;
    expect(body.model).toBe("GLM-5.2");
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.type).toBe("web_search_20260209");
    expect(tools[0]?.name).toBe("web_search");
    expect(body.stream).toBe(true);
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("keeps standard native search for %s and propagates cancellation", async (mode) => {
    const originalFetch = globalThis.fetch;
    const abort = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;
    let receivedBody: unknown;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      receivedSignal = init?.signal;
      receivedBody = JSON.parse(String(init?.body));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"done"}}\n\ndata: [DONE]\n\n',
            ),
          );
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const search = searchZai(
        { query: "test query", mode, allowedDomains: [], blockedDomains: [] },
        { ...ctx, abortSignal: abort.signal },
      );
      const result = await Promise.race([
        search,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
      expect(result).not.toBeNull();
      expect(result?.results).toContain("done");
      expect(receivedSignal).toBe(abort.signal);
      expect(receivedBody).toEqual(buildZaiWebSearchBody("test query", ctx));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("finishes on message_stop without waiting for EOF", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"done"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
            ),
          );
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const search = searchZai(
        { query: "test query", allowedDomains: [], blockedDomains: [] },
        ctx,
      );
      const result = await Promise.race([
        search,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
      expect(result).not.toBeNull();
      expect(result?.results).toContain("done");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
