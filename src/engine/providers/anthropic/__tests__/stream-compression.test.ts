import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetBodyCompressionForTests } from "@/engine/providers/anthropic/body-compression.ts";
import { anthropicStream } from "@/engine/providers/anthropic/stream.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const originalFetch = globalThis.fetch;
// Credential material is never written outside a home this test owns and removes.
let credentialHome: string | undefined;
let savedConfigDir: string | undefined;
let savedEphemeralSessionsDir: string | undefined;

const PROXY_KEYS = [
  "https_proxy",
  "HTTPS_PROXY",
  "http_proxy",
  "HTTP_PROXY",
  "NODE_EXTRA_CA_CERTS",
];
let savedProxyEnv: Record<string, string | undefined> = {};

function ctx(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    effort: "high",
    permissionMode: "default",
    sessionId: "anthropic-gzip-stream",
    cwd: "/tmp",
  } as RequestContext;
}

beforeEach(async () => {
  _resetBodyCompressionForTests();
  savedProxyEnv = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]));
  for (const key of PROXY_KEYS) delete process.env[key];
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedEphemeralSessionsDir = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  credentialHome = mkdtempSync(join(tmpdir(), "otherside-anthropic-gzip-"));
  process.env.OTHERSIDE_CONFIG_DIR = credentialHome;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = credentialHome;
  await saveFor("anthropic", {
    accessToken: "access_token",
    refreshToken: "refresh_token",
    expiresAt: Date.now() + 10 * 60_000,
    scopes: ["user:inference"],
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _resetBodyCompressionForTests();
  for (const key of PROXY_KEYS) {
    const value = savedProxyEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedEphemeralSessionsDir === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = savedEphemeralSessionsDir;
  if (credentialHome !== undefined) removeScratch(credentialHome);
  credentialHome = undefined;
});

describe("anthropic stream request body encoding", () => {
  it("gzips a large Messages body", async () => {
    const encodings: unknown[] = [];
    globalThis.fetch = mock(
      async (_input: unknown, init?: RequestInit & { compress?: unknown }) => {
        encodings.push(init?.compress);
        return new Response("data: ok\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    ) as unknown as typeof fetch;

    for await (const _ of anthropicStream(
      ctx(),
      { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "a".repeat(5000) }] },
      new AbortController().signal,
    )) {
    }

    expect(encodings).toEqual(["gzip"]);
  });
});
