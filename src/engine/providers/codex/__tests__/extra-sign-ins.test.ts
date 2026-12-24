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
import { generateImage } from "@/engine/providers/codex/image.ts";
import { stream } from "@/engine/providers/codex/transport/index.ts";
import { clearSessionState, forceHttpFallback } from "@/engine/providers/codex/transport/state.ts";
import { searchCodex } from "@/engine/tools/codex.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  readExtraSignIn,
  removeExtraSignIn,
} from "@/kernel/storage/extra-sign-ins.ts";

const STANDARD_INSTALLATION = "00000000-0000-4000-8000-0000000000c0";
const EXTRA_INSTALLATION = "00000000-0000-4000-8000-0000000000c1";
const STANDARD_ACCOUNT = "fixture-standard-account";
const EXTRA_ACCOUNT = "fixture-extra-account";
const STANDARD_SESSION = "00000000-0000-4000-8000-00000000c000";
const EXTRA_SESSION = "00000000-0000-4000-8000-00000000c001";

interface SentRequest {
  url: string;
  authorization: string;
  account: string;
  installation: string | undefined;
  pool: string | undefined;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;
let previousPrewarm: string | undefined;

function farFuture(): number {
  return Date.now() + 24 * 60 * 60_000;
}

function installationOf(headers: Headers, body: unknown): string | undefined {
  const turn = headers.get("x-codex-turn-metadata");
  if (turn) return (JSON.parse(turn) as { installation_id?: string }).installation_id;
  if (isRecord(body) && isRecord(body.client_metadata)) {
    const id = body.client_metadata["x-codex-installation-id"];
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
}

function record(input: Parameters<typeof fetch>[0], init?: RequestInit): Response {
  const headers = new Headers(init?.headers);
  let body: unknown = null;
  try {
    body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  } catch {}
  sent.push({
    url: input instanceof Request ? input.url : String(input),
    authorization: headers.get("Authorization") ?? "",
    account: headers.get("chatgpt-account-id") ?? "",
    installation: installationOf(headers, body),
    pool: (init as { tls?: { passphrase?: string } } | undefined)?.tls?.passphrase,
  });
  const url = String(input);
  if (url.includes("/images/"))
    return Response.json({ data: [{ b64_json: "aW1hZ2U=", generation_id: "gen_fixture" }] });
  if (url.includes("/alpha/search")) return Response.json({ output: "fixture result" });
  return new Response('data: {"type":"response.completed","response":{}}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function context(sessionId: string): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6-astra",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
  } as RequestContext;
}

async function turn(sessionId: string): Promise<void> {
  forceHttpFallback(sessionId, "fixture");
  for await (const _ of stream(
    context(sessionId),
    { model: "gpt-6-astra", input: [] },
    new AbortController().signal,
  )) {
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-extra-sign-ins-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  previousPrewarm = process.env.OTHERSIDE_CODEX_PREWARM;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  process.env.OTHERSIDE_CODEX_PREWARM = "0";
  sent.length = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    record(input, init)) as typeof fetch;
  await saveFor("codex", {
    accessToken: "fixture-standard-access",
    refreshToken: "fixture-standard-refresh",
    accountId: STANDARD_ACCOUNT,
    expiresAt: farFuture(),
    installationId: STANDARD_INSTALLATION,
    windowId: "00000000-0000-4000-8000-0000000000d0",
  });
  await addExtraSignIn("codex", () => ({
    kind: "oauth",
    addedAt: "2026-11-14T00:00:00.000Z",
    account: EXTRA_ACCOUNT,
    install: {
      installationId: EXTRA_INSTALLATION,
      windowId: "00000000-0000-4000-8000-0000000000d1",
    },
    credential: {
      accessToken: "fixture-extra-access",
      refreshToken: "fixture-extra-refresh",
      accountId: EXTRA_ACCOUNT,
      expiresAt: farFuture(),
    },
  }));
  openSessionSignIns(EXTRA_SESSION, { codex: "x1" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns(EXTRA_SESSION);
  clearSessionState(STANDARD_SESSION);
  clearSessionState(EXTRA_SESSION);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  if (previousPrewarm === undefined) delete process.env.OTHERSIDE_CODEX_PREWARM;
  else process.env.OTHERSIDE_CODEX_PREWARM = previousPrewarm;
  removeScratch(root);
});

describe("Codex extra sign-ins on the wire", () => {
  it("sends the standard sign-in's requests with its own credential, installation and no pool option", async () => {
    await turn(STANDARD_SESSION);
    await searchCodex(
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
      context(STANDARD_SESSION),
    );
    expect(sent.length).toBe(2);
    for (const request of sent) {
      expect(request.authorization).toBe("Bearer fixture-standard-access");
      expect(request.account).toBe(STANDARD_ACCOUNT);
      expect(request.installation).toBe(STANDARD_INSTALLATION);
      expect(request.pool).toBeUndefined();
    }
  });

  it("sends an extra sign-in's turn, search and image with its own credential and installation only", async () => {
    await turn(EXTRA_SESSION);
    await searchCodex(
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
      context(EXTRA_SESSION),
    );
    await generateImage({ prompt: "fixture", context: context(EXTRA_SESSION) });
    expect(sent.length).toBe(3);
    for (const request of sent) {
      expect(request.authorization).toBe("Bearer fixture-extra-access");
      expect(request.account).toBe(EXTRA_ACCOUNT);
      expect(request.installation).toBe(EXTRA_INSTALLATION);
      expect(request.pool).toBe("otherside-sign-in:codex:x1");
    }
    const everything = JSON.stringify(sent);
    expect(everything).not.toContain("fixture-standard-access");
    expect(everything).not.toContain(STANDARD_INSTALLATION);
    expect(everything).not.toContain(STANDARD_ACCOUNT);
  });

  it("renews an extra sign-in's tokens into its own entry and leaves the standard sign-in alone", async () => {
    const id = "x1";
    const support = extraSignInSupport("codex");
    expect(support?.list().map((entry) => entry.id)).toEqual([id]);
    const { replaceExtraSignInCredential } = await import("@/kernel/storage/extra-sign-ins.ts");
    await replaceExtraSignInCredential("codex", id, (entry) => ({
      ...(entry.credential as Record<string, unknown>),
      expiresAt: Date.now() - 1,
    }));
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(farFuture() / 1000) })).toString(
      "base64url",
    );
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes("/oauth/token")) {
        record(input, init);
        expect(JSON.parse(String(init?.body)).refresh_token).toBe("fixture-extra-refresh");
        return Response.json({ access_token: `h.${payload}.s`, refresh_token: "renewed-refresh" });
      }
      return record(input, init);
    }) as typeof fetch;
    await turn(EXTRA_SESSION);
    expect(sent[0]?.pool).toBe("otherside-sign-in:codex:x1");
    const entry = readExtraSignIn(credentialsSnapshot(), "codex", id);
    expect((entry?.credential as { refreshToken?: string }).refreshToken).toBe("renewed-refresh");
    expect(credentialsSnapshot().codex).toMatchObject({ refreshToken: "fixture-standard-refresh" });
    expect(sent[1]?.authorization).toBe(`Bearer h.${payload}.s`);
    expect(sent[1]?.installation).toBe(EXTRA_INSTALLATION);
  });

  it("stops a session whose extra sign-in was removed without sending anything", async () => {
    await removeExtraSignIn("codex", "x1");
    await expect(turn(EXTRA_SESSION)).rejects.toBeInstanceOf(SessionSignInStop);
    expect(sent).toEqual([]);
  });

  it("presents a new entry's own installation id when its browser sign-in starts", async () => {
    const flow = extraSignInSupport("codex")?.open({ kind: "add" });
    const handle = await flow?.begin?.();
    if (!handle) throw new Error("Codex extra sign-in has no browser sign-in.");
    const url = new URL(handle.url);
    const presented = url.searchParams.get("codex_origin_stable_id");
    expect(presented).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(presented).not.toBe(STANDARD_INSTALLATION);
    expect(presented).not.toBe(EXTRA_INSTALLATION);
    expect(url.searchParams.get("source_surface_stable_id")).toBe(presented);
    handle.cancel?.();
    await handle.result.catch(() => {});
  });
});
