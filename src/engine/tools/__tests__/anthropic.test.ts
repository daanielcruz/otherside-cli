import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as auth from "@/engine/providers/anthropic/auth.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { WEB_SEARCH_MODES, type WebSearchMode } from "@/kernel/std/types/web-search-mode.ts";
import { searchAnthropic } from "../anthropic.ts";

const restores: (() => void)[] = [];
beforeAll(() => registerAllProviders());
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function emptyStream(): Response {
  return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function sentBody(
  model: string,
  effort: EffortLevel | null,
  mode?: WebSearchMode,
): Promise<Record<string, unknown>> {
  const authSpy = spyOn(auth, "currentRequestAuth").mockResolvedValue({
    kind: "oauth",
    credential: {
      accessToken: "placeholder",
      refreshToken: "fixture-refresh",
      expiresAt: 4_000_000_000_000,
    },
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(emptyStream());
  restores.push(
    () => authSpy.mockRestore(),
    () => fetchSpy.mockRestore(),
  );
  await searchAnthropic(
    { query: "fixture query", allowedDomains: [], blockedDomains: [], ...(mode ? { mode } : {}) },
    {
      provider: "anthropic",
      model,
      effort,
      permissionMode: "default",
      sessionId: "search-fixture",
      cwd: "/workspace/fixture",
    },
  );
  const init = fetchSpy.mock.calls[0]?.[1];
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("anthropic web search request", () => {
  it.each(
    [...WEB_SEARCH_MODES, undefined].map((mode) => ({ mode, label: mode ?? "omitted" })),
  )("maps $label to the exact native server tool parameters", async ({ mode }) => {
    const body = await sentBody("claude-sonnet-5-5", null, mode);
    expect(body.tools).toEqual([
      {
        type: "web_search_20250305",
        name: "web_search",
        max_uses: 8,
        ...(mode === "extended" ? {} : { search_profile: "fast" }),
      },
    ]);
  });

  it("sends the session effort when the model accepts it", async () => {
    const body = await sentBody("claude-opus-4-6", "max");
    expect(body.model).toBe("claude-opus-4-6");
    expect(body.output_config).toEqual({ effort: "max" });
    expect(body.max_tokens).toBe(64_000);
  });

  it("never sends an effort the model refuses", async () => {
    const body = await sentBody("claude-opus-4-6", null);
    expect(body.output_config).toEqual({ effort: "high" });
  });

  it("sends the wire model id, not the context-window alias", async () => {
    const body = await sentBody("claude-opus-4-6[1m]", "high");
    expect(body.model).toBe("claude-opus-4-6");
  });
});
