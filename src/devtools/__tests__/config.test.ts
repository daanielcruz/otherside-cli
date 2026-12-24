import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDevtools, providerEndpoint, resetDevtoolsForTest } from "@/devtools/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const originalConfig = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
const roots: string[] = [];

function config(value: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "otherside-devtools-"));
  roots.push(root);
  const path = join(root, "config.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

afterEach(() => {
  if (originalConfig === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = originalConfig;
  delete process.env.OTHERSIDE_DEBUG_REPAINTS;
  resetDevtoolsForTest();
  for (const root of roots.splice(0)) removeScratch(root);
});

describe("central devtools config", () => {
  it("leaves production endpoints and environment unchanged when absent", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
    initializeDevtools();
    expect(providerEndpoint("codex", "responses", "https://production.invalid/responses")).toBe(
      "https://production.invalid/responses",
    );
  });

  it("applies declared diagnostics and provider endpoints", () => {
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = config({
      version: 1,
      environment: { OTHERSIDE_DEBUG_REPAINTS: "1" },
      providers: {
        codex: {
          responses: "https://127.0.0.1:8443/responses",
          responsesWs: "wss://127.0.0.1:8443/responses",
          voice: "wss://127.0.0.1:8443/voice",
          voiceCalls: "https://127.0.0.1:8443/voice/calls",
        },
      },
    });
    resetDevtoolsForTest();
    initializeDevtools();
    expect(process.env.OTHERSIDE_DEBUG_REPAINTS).toBe("1");
    expect(providerEndpoint("codex", "responses", "fallback")).toBe(
      "https://127.0.0.1:8443/responses",
    );
    expect(providerEndpoint("codex", "responsesWs", "fallback")).toBe(
      "wss://127.0.0.1:8443/responses",
    );
    expect(providerEndpoint("codex", "voice", "fallback")).toBe("wss://127.0.0.1:8443/voice");
    expect(providerEndpoint("codex", "voiceCalls", "fallback")).toBe(
      "https://127.0.0.1:8443/voice/calls",
    );
  });

  it("accepts an isolated completion endpoint for opencode-go", () => {
    const endpoint = "http://127.0.0.1:18443/chat/completions";
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = config({
      version: 1,
      providers: { "opencode-go": { messages: endpoint } },
    });
    resetDevtoolsForTest();
    initializeDevtools();
    expect(providerEndpoint("opencode-go", "messages", "fallback")).toBe(endpoint);
  });

  it("rejects credential-like environment overrides", () => {
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = config({
      version: 1,
      environment: { OTHERSIDE_API_KEY: "secret" },
    });
    resetDevtoolsForTest();
    expect(() => initializeDevtools()).toThrow("environment override is not allowed");
  });

  it("rejects unknown provider endpoints", () => {
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = config({
      version: 1,
      providers: { codex: { arbitrary: "https://127.0.0.1" } },
    });
    resetDevtoolsForTest();
    expect(() => initializeDevtools()).toThrow("unknown devtools endpoint");
  });
});
