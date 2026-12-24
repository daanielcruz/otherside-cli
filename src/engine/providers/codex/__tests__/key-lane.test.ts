import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { availableModelsForProvider } from "@/engine/model/catalog.ts";
import { resolveModelPin } from "@/engine/model/facts/model-pin.ts";
import { config } from "@/engine/providers/codex/config.ts";
import { generateImage } from "@/engine/providers/codex/image.ts";
import { fetchCodexUsage } from "@/engine/providers/codex/usage.ts";
import { connectVoice } from "@/engine/providers/codex/voice.ts";
import { refreshProviderQuota } from "@/engine/providers/quota-refresh.ts";
import { searchCodex } from "@/engine/tools/codex.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";

const KEY = "sk-test-fixture-key-77aa";
const LISTED = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"];
const REFUSAL = /needs a ChatGPT sign-in; the Codex sign-in in use is an OpenAI API key/;

const originalFetch = globalThis.fetch;
const sent: string[] = [];
let root: string;
let previousConfig: string | undefined;

function context(): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6.2-astra",
    effort: null,
    permissionMode: "default",
    sessionId: "00000000-0000-4000-8000-00000000f100",
    cwd: root,
  } as RequestContext;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-key-lane-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    sent.push(String(input));
    return Response.json({});
  }) as typeof fetch;
  await saveFor("codex", { apiKey: KEY, models: LISTED, installationId: "install-fixture" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

async function storeChatgptTokens(): Promise<void> {
  await saveFor("codex", {
    accessToken: "fixture-access",
    refreshToken: "fixture-refresh",
    accountId: "acct-fixture",
    expiresAt: Date.now() + 3_600_000,
  });
}

describe("Codex models on the API key lane", () => {
  it("offers only the catalog models the Platform listed for the key", () => {
    expect(availableModelsForProvider("codex").map((model) => model.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
  });

  it("offers every catalog model to a ChatGPT sign-in", async () => {
    await storeChatgptTokens();
    expect(availableModelsForProvider("codex").map((model) => model.id)).toContain(
      "gpt-6-sol-daybreak",
    );
  });

  it("refuses a Daybreak Blue pin with the unavailable-route wording workflows fall back on", () => {
    const pin = resolveModelPin("codex", "gpt-6-sol-daybreak", "codex");
    expect(pin.ok).toBe(false);
    const error = pin.ok ? "" : pin.error;
    expect(error).toContain("the sign-in in use does not offer it");
    expect(error).toMatch(/model "[^"]+" is not available on provider "[^"]+"/);
  });
});

describe("ChatGPT-only features on the API key lane", () => {
  it("refuses web search without sending anything and hides it from search routing", async () => {
    await expect(
      searchCodex({ query: "fixture", allowedDomains: [], blockedDomains: [] }, context()),
    ).rejects.toThrow(REFUSAL);
    expect(config.webSearchReady?.(context())).toBe(false);
    expect(sent).toEqual([]);
  });

  it("refuses image generation without sending anything", async () => {
    await expect(generateImage({ prompt: "fixture", context: context() })).rejects.toThrow(REFUSAL);
    expect(sent).toEqual([]);
  });

  it("refuses dictation without sending anything", async () => {
    await expect(
      connectVoice({ onPartial: () => {}, onFinal: () => {}, onError: () => {} } as never),
    ).rejects.toThrow(REFUSAL);
    expect(sent).toEqual([]);
  });

  it("refuses plan usage and never reads it in a quota refresh", async () => {
    await expect(fetchCodexUsage()).rejects.toThrow(REFUSAL);
    expect(await refreshProviderQuota("codex", { force: true })).toEqual({
      ok: true,
      source: "unsupported",
      data: null,
    });
    expect(sent).toEqual([]);
  });

  it("is not ready for a spoken conversation", () => {
    expect(config.voiceConversation?.ready(credentialsSnapshot())).toBe(false);
  });

  it("names the key as the usage source", () => {
    const details = config.usageDetails;
    expect(typeof details === "function" ? details(null) : details).toEqual({
      sourceLabel: "OpenAI API key",
    });
  });

  it("keeps search and spoken conversation ready for a ChatGPT sign-in", async () => {
    await storeChatgptTokens();
    expect(config.webSearchReady?.(context())).toBe(true);
    expect(config.voiceConversation?.ready(credentialsSnapshot())).toBe(true);
  });
});
