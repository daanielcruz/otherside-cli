import { describe, expect, it } from "bun:test";
import { providerEmitsKeepalive } from "@/engine/contract/provider-fields.ts";
import { config as anthropic } from "@/engine/providers/anthropic/config.ts";
import { config as deepseek } from "@/engine/providers/deepseek/config.ts";
import { config as xai } from "@/engine/providers/xai/config.ts";
import { config as zai } from "@/engine/providers/zai/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx = { sessionId: "fixture-session" } as RequestContext;

describe("streamEmitsKeepalive provider flags", () => {
  it("marks Anthropic, DeepSeek, and Z.AI as keepalive transports", () => {
    expect(providerEmitsKeepalive(anthropic, ctx)).toBe(true);
    expect(providerEmitsKeepalive(deepseek, ctx)).toBe(true);
    expect(providerEmitsKeepalive(zai, ctx)).toBe(true);
  });

  it("does not claim keepalive for xAI (no transport pings)", () => {
    expect(providerEmitsKeepalive(xai, ctx)).toBe(false);
  });
});
