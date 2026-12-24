import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginLogin } from "@/engine/providers/codex/auth.ts";
import { codexApiKeyForm } from "@/engine/providers/codex/platform/sign-in.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";

const INSTALLATION = "00000000-0000-4000-8000-0000000000e0";
const WINDOW = "00000000-0000-4000-8000-0000000000e1";
const KEY = "sk-test-fixture-key-9f3a";
const LISTED = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna", "text-embedding-3-small"];

interface SentRequest {
  url: string;
  method: string;
  headers: Headers;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

function jwt(payload: object): string {
  return `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
}

function fakePlatform(status = 200): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    if (url.endsWith("/oauth/token")) {
      return Response.json({
        id_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture" } }),
        access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: "fixture-refresh",
      });
    }
    if (status !== 200) return Response.json({ error: { code: "invalid_api_key" } }, { status });
    return Response.json({ object: "list", data: LISTED.map((id) => ({ id, object: "model" })) });
  }) as typeof fetch;
}

async function storeChatgptTokens(): Promise<void> {
  await saveFor("codex", {
    accessToken: "fixture-access",
    refreshToken: "fixture-refresh",
    accountId: "acct-fixture",
    expiresAt: Date.now() + 3_600_000,
    installationId: INSTALLATION,
    windowId: WINDOW,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-platform-sign-in-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("Codex API key sign-in", () => {
  it("stores the key without ChatGPT tokens, with the models listed for it, keeping the installation", async () => {
    await storeChatgptTokens();
    fakePlatform();
    await codexApiKeyForm.save?.({ apiKey: `  ${KEY}  ` });
    expect(await loadFor("codex")).toEqual({
      apiKey: KEY,
      models: LISTED,
      installationId: INSTALLATION,
      windowId: WINDOW,
    });
  });

  it("lists the key's models at the public API with only the key and an otherside User-Agent", async () => {
    fakePlatform();
    await codexApiKeyForm.save?.({ apiKey: KEY });
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url).toBe("https://api.openai.com/v1/models");
    expect(request?.method).toBe("GET");
    expect([...(request?.headers.keys() ?? [])].sort()).toEqual([
      "accept",
      "authorization",
      "user-agent",
    ]);
    expect(request?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(request?.headers.get("user-agent")).toMatch(/^otherside-cli\/\d+\.\d+\.\d+/);
  });

  it("refuses a key the Platform rejects and keeps the sign-in it had", async () => {
    await storeChatgptTokens();
    fakePlatform(401);
    await expect(codexApiKeyForm.save?.({ apiKey: KEY }) ?? Promise.resolve()).rejects.toThrow(
      "OpenAI refused this API key (HTTP 401)",
    );
    expect(await loadFor("codex")).toMatchObject({ accessToken: "fixture-access" });
  });

  it("refuses an empty key without asking the Platform", async () => {
    fakePlatform();
    await expect(codexApiKeyForm.save?.({ apiKey: "   " }) ?? Promise.resolve()).rejects.toThrow(
      "Enter an OpenAI API key.",
    );
    expect(sent).toHaveLength(0);
  });

  it("is replaced by a ChatGPT browser sign-in, which keeps the installation", async () => {
    await saveFor("codex", { apiKey: KEY, installationId: INSTALLATION, windowId: WINDOW });
    fakePlatform();
    const flow = await beginLogin();
    const state = new URL(flow.url).searchParams.get("state");
    flow.submitCode(`fixture-code#${state}`);
    await flow.result;
    const stored = await loadFor("codex");
    expect(stored).not.toHaveProperty("apiKey");
    expect(stored).toMatchObject({
      refreshToken: "fixture-refresh",
      accountId: "acct-fixture",
      installationId: INSTALLATION,
      windowId: WINDOW,
    });
  });
});
