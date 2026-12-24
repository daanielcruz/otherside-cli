import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { hasCredential, saveFor } from "@/kernel/storage/credentials.ts";
import { Auth, currentZaiChatCredential } from "../auth.ts";

const KEY = "fixture-glm-key.fixture-secret";
const originalFetch = global.fetch;
let root: string;
let previousConfig: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "glm-api-key-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
});

afterEach(() => {
  global.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("Z.AI API key authentication", () => {
  it("loads a standalone API key without OAuth exchange or refresh", async () => {
    const request = mock(() => Promise.reject(new Error("Unexpected network request")));
    global.fetch = Object.assign(request, { preconnect() {} });
    await saveFor("zai", { apiKey: KEY });

    await expect(currentZaiChatCredential()).resolves.toBe(KEY);
    const loaded = await Auth.load();
    expect(loaded).toEqual({ kind: "api_key", raw: { apiKey: KEY } });
    expect(loaded && Auth.isExpired(loaded)).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("recognizes standalone API keys in signed-in provider discovery", () => {
    expect(hasCredential({ zai: { apiKey: KEY } }, "zai")).toBe(true);
    expect(hasCredential({ zai: { apiKey: "   " } }, "zai")).toBe(false);
    expect(hasCredential({ zai: { zcodeJwtToken: "fixture-account-token" } }, "zai")).toBe(true);
  });

  it("keeps OAuth account identity while using its resolved non-expiring chat key", async () => {
    await saveFor("zai", { zcodeJwtToken: "fixture-account-token", apiKey: KEY, expiresAt: 1 });
    const loaded = await Auth.load();
    expect(loaded?.kind).toBe("oauth");
    expect(loaded && Auth.isExpired(loaded)).toBe(false);
    await expect(currentZaiChatCredential()).resolves.toBe(KEY);
  });

  it("does not let a cancelled OAuth credential write replace the selected API key", async () => {
    await saveFor("zai", { apiKey: KEY });
    const controller = new AbortController();
    const write = saveFor("zai", { zcodeJwtToken: "cancelled-account-token" }, controller.signal);
    controller.abort(new Error("Login cancelled"));
    await expect(write).rejects.toThrow("Login cancelled");
    await expect(currentZaiChatCredential()).resolves.toBe(KEY);
  });

  it("never sends an account JWT as the chat credential", async () => {
    await saveFor("zai", { zcodeJwtToken: "fixture-account-token" });
    await expect(currentZaiChatCredential()).rejects.toThrow("API key");
  });
});
