import { describe, expect, test } from "bun:test";
import {
  usageFromAnthropic,
  usageFromAnthropicPromptTotal,
  usageFromGemini,
  usageFromOpenAi,
} from "@/engine/providers/_shared/usage.ts";

/**
 * The context total a session displays and compacts against is
 * input + cache_creation + cache_read, so a mapper that leaves a cached prefix
 * inside inputTokens reports the prompt twice on every cache hit.
 */
function contextTotal(event: ReturnType<typeof usageFromAnthropic>): number {
  if (!event || event.kind !== "usage") return 0;
  return (
    (event.inputTokens ?? 0) +
    (event.cacheCreationInputTokens ?? 0) +
    (event.cacheReadInputTokens ?? 0)
  );
}

describe("disjoint prompt counters", () => {
  test("preserves mixed cache lifetimes without counting writes twice", () => {
    const event = usageFromAnthropic({
      input_tokens: 2,
      output_tokens: 40,
      cache_creation_input_tokens: 1022,
      cache_creation: { ephemeral_5m_input_tokens: 22, ephemeral_1h_input_tokens: 1000 },
      cache_read_input_tokens: 863_576,
    });
    expect(event).toStrictEqual({
      kind: "usage",
      inputTokens: 2,
      outputTokens: 40,
      cacheCreationInputTokens: 1022,
      cacheCreation5mInputTokens: 22,
      cacheCreation1hInputTokens: 1000,
      cacheReadInputTokens: 863_576,
    });
    expect(contextTotal(event)).toBe(864_600);
  });

  test("leaves aggregate-only usage unchanged", () => {
    expect(usageFromAnthropic({ cache_creation_input_tokens: 300 })).toStrictEqual({
      kind: "usage",
      cacheCreationInputTokens: 300,
    });
  });

  test("preserves explicit zero without inferring the missing lifetime or total", () => {
    expect(usageFromAnthropic({ cache_creation: { ephemeral_5m_input_tokens: 0 } })).toStrictEqual({
      kind: "usage",
      cacheCreation5mInputTokens: 0,
    });
  });

  test("validates each lifetime independently and keeps the reported total", () => {
    const event = usageFromAnthropic({
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: -1, ephemeral_1h_input_tokens: 12.9 },
    });
    expect(event).toStrictEqual({
      kind: "usage",
      cacheCreationInputTokens: 100,
      cacheCreation1hInputTokens: 12,
    });
  });

  test("ignores invalid cache details without creating empty usage events", () => {
    const cacheCreation = { ephemeral_5m_input_tokens: "10", ephemeral_1h_input_tokens: Infinity };
    expect(usageFromAnthropic({ cache_creation: cacheCreation })).toBeNull();
    expect(usageFromAnthropic({ output_tokens: 3, cache_creation: cacheCreation })).toStrictEqual({
      kind: "usage",
      outputTokens: 3,
    });
  });

  test("reads a cache miss as the whole prompt", () => {
    expect(contextTotal(usageFromAnthropic({ input_tokens: 31_285 }))).toBe(31_285);
  });
});

describe("prompt-total counters", () => {
  test("removes the cached share from the reported total", () => {
    const event = usageFromAnthropicPromptTotal({
      input_tokens: 373_671,
      output_tokens: 900,
      cache_read_input_tokens: 372_224,
    });
    expect(event).toMatchObject({
      kind: "usage",
      inputTokens: 1447,
      cacheReadInputTokens: 372_224,
      outputTokens: 900,
    });
    // Without the reduction this total is 745_895 — the prompt counted twice.
    expect(contextTotal(event)).toBe(373_671);
  });

  test("counts creation and read as one cached share", () => {
    const event = usageFromAnthropicPromptTotal({
      input_tokens: 100_000,
      cache_creation_input_tokens: 30_000,
      cache_read_input_tokens: 60_000,
    });
    expect(event).toMatchObject({ inputTokens: 10_000 });
    expect(contextTotal(event)).toBe(100_000);
  });

  test("holds a total the cached counters overshoot at zero", () => {
    const event = usageFromAnthropicPromptTotal({
      input_tokens: 401,
      cache_read_input_tokens: 27_968,
    });
    expect(event).toMatchObject({ inputTokens: 0 });
  });

  test("leaves a total alone when no cache counter is reported", () => {
    expect(usageFromAnthropicPromptTotal({ input_tokens: 375_000 })).toMatchObject({
      inputTokens: 375_000,
    });
  });

  test("reports nothing for a payload carrying no counters", () => {
    expect(usageFromAnthropicPromptTotal({})).toBeNull();
    expect(usageFromAnthropicPromptTotal(null)).toBeNull();
  });
});

describe("the other prompt-total wires agree", () => {
  test("openai reduces by its nested cached counter", () => {
    const event = usageFromOpenAi({
      input_tokens: 315_119,
      output_tokens: 500,
      input_tokens_details: { cached_tokens: 314_112 },
    });
    expect(event).toMatchObject({ inputTokens: 1007, cacheReadInputTokens: 314_112 });
    expect(contextTotal(event)).toBe(315_119);
  });

  test("openai responses split the prompt into fresh, cache-written and cache-read tokens", () => {
    const event = usageFromOpenAi({
      input_tokens: 12_000,
      output_tokens: 40,
      input_tokens_details: { cached_tokens: 8_000, cache_write_tokens: 3_000 },
    });
    expect(event).toMatchObject({
      inputTokens: 1_000,
      cacheCreationInputTokens: 3_000,
      cacheReadInputTokens: 8_000,
    });
    expect(contextTotal(event)).toBe(12_000);
  });

  test("gemini reduces by its cached content counter", () => {
    const event = usageFromGemini({
      promptTokenCount: 120_000,
      candidatesTokenCount: 300,
      cachedContentTokenCount: 118_000,
    });
    expect(event).toMatchObject({ inputTokens: 2000, cacheReadInputTokens: 118_000 });
    expect(contextTotal(event)).toBe(120_000);
  });
});
