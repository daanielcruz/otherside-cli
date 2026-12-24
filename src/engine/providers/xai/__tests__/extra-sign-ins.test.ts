import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  SessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import { generateImage } from "@/engine/providers/xai/image.ts";
import { xaiStream } from "@/engine/providers/xai/stream.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  readExtraSignIn,
  removeExtraSignIn,
  replaceExtraSignInCredential,
} from "@/kernel/storage/extra-sign-ins.ts";

const STANDARD_SESSION = "00000000-0000-4000-8000-00000000f000";
const EXTRA_SESSION = "00000000-0000-4000-8000-00000000f001";

interface SentRequest {
  url: string;
  authorization: string;
  pool: string | undefined;
  body: string;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

function farFuture(): number {
  return Date.now() + 24 * 60 * 60_000;
}

function record(input: Parameters<typeof fetch>[0], init?: RequestInit): Response {
  sent.push({
    url: String(input),
    authorization: new Headers(init?.headers).get("Authorization") ?? "",
    pool: (init as { tls?: { passphrase?: string } } | undefined)?.tls?.passphrase,
    body: typeof init?.body === "string" ? init.body : "",
  });
  if (String(input).includes("/images/"))
    return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
  return new Response('data: {"type":"response.completed","response":{}}\n\n', { status: 200 });
}

function context(sessionId: string): RequestContext {
  return {
    provider: "xai",
    model: "grok-fixture",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
  } as RequestContext;
}

async function turn(sessionId: string): Promise<void> {
  for await (const _ of xaiStream(
    context(sessionId),
    { model: "grok-fixture", input: [] },
    new AbortController().signal,
  )) {
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "xai-extra-sign-ins-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    record(input, init)) as typeof fetch;
  await saveFor("xai", {
    accessToken: "fixture-standard-access",
    refreshToken: "fixture-standard-refresh",
    accountId: "fixture-standard-account",
    expiresAt: farFuture(),
  });
  await addExtraSignIn("xai", () => ({
    kind: "oauth",
    addedAt: "2026-11-14T00:00:00.000Z",
    account: "fixture-extra-account",
    install: {},
    credential: {
      accessToken: "fixture-extra-access",
      refreshToken: "fixture-extra-refresh",
      accountId: "fixture-extra-account",
      expiresAt: farFuture(),
    },
  }));
  openSessionSignIns(EXTRA_SESSION, { xai: "x1" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns(EXTRA_SESSION);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("xAI extra sign-ins on the wire", () => {
  it("sends the standard sign-in's turn and image with its own token and no pool option", async () => {
    await turn(STANDARD_SESSION);
    await generateImage({ prompt: "fixture", context: context(STANDARD_SESSION) });
    expect(sent.map((request) => [request.authorization, request.pool])).toEqual([
      ["Bearer fixture-standard-access", undefined],
      ["Bearer fixture-standard-access", undefined],
    ]);
  });

  it("sends an extra sign-in's turn and image with its own token on connections of its own", async () => {
    await turn(EXTRA_SESSION);
    await generateImage({ prompt: "fixture", context: context(EXTRA_SESSION) });
    expect(sent.map((request) => [request.authorization, request.pool])).toEqual([
      ["Bearer fixture-extra-access", "otherside-sign-in:xai:x1"],
      ["Bearer fixture-extra-access", "otherside-sign-in:xai:x1"],
    ]);
    expect(JSON.stringify(sent)).not.toContain("fixture-standard");
  });

  it("renews an extra sign-in's rotating token into its own entry only", async () => {
    await replaceExtraSignInCredential("xai", "x1", (entry) => ({
      ...(entry.credential as Record<string, unknown>),
      expiresAt: Date.now() - 1,
    }));
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!String(input).includes("/token")) return record(input, init);
      record(input, init);
      return Response.json({
        access_token: "fixture-renewed-access",
        refresh_token: "fixture-renewed-refresh",
        expires_in: 3600,
      });
    }) as typeof fetch;
    await turn(EXTRA_SESSION);
    expect(sent[0]?.body).toContain("refresh_token=fixture-extra-refresh");
    expect(sent[0]?.pool).toBe("otherside-sign-in:xai:x1");
    expect(sent[1]?.authorization).toBe("Bearer fixture-renewed-access");
    const entry = readExtraSignIn(credentialsSnapshot(), "xai", "x1");
    expect(entry?.credential).toMatchObject({
      refreshToken: "fixture-renewed-refresh",
      accountId: "fixture-extra-account",
    });
    expect(credentialsSnapshot().xai?.refreshToken).toBe("fixture-standard-refresh");
  });

  it("stops a session whose extra sign-in was removed without sending anything", async () => {
    await removeExtraSignIn("xai", "x1");
    await expect(turn(EXTRA_SESSION)).rejects.toBeInstanceOf(SessionSignInStop);
    expect(sent).toEqual([]);
  });

  it("lists the entry by its number and adds others through the device sign-in", async () => {
    const support = extraSignInSupport("xai");
    expect(support?.addMethods).toEqual(["oauth"]);
    expect(support?.list().map((entry) => [entry.id, entry.label])).toEqual([
      ["x1", "SuperGrok 2"],
    ]);
  });
});
