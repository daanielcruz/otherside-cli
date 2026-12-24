import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { sessionQuotaAccount, standardQuotaAccount } from "@/engine/accounts/quota-account.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  signInOverrideRef,
} from "@/engine/accounts/session-sign-in.ts";
import { defaultModelForProvider } from "@/engine/model/catalog.ts";
import type { JobId } from "@/engine/model/jobs/jobs.ts";
import { jobSignInId, resolveJob } from "@/engine/model/jobs/resolve.ts";
import { anthropicConversationProvider } from "@/engine/providers/anthropic/conversation/call.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { codexConversationProvider } from "@/engine/providers/codex/conversation/call.ts";
import { generateImageWithProvider } from "@/engine/providers/image-generation.ts";
import { resolveNonVisionImageBlocks } from "@/engine/queue/turn/input.ts";
import { searchFallback, searchFor } from "@/engine/tools/websearch/fallback.ts";
import { connectVoiceTranscriber } from "@/engine/voice/index.ts";
import { DEFAULT_CONFIG, saveConfig, type UserConfig } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

registerAllProviders();

const SESSION = "00000000-0000-4000-8000-00000000f001";
const FUTURE_MS = Date.now() + 3_600_000;
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
).toString("base64");

let env: IsolatedTestEnv | undefined;
let originalFetch: typeof globalThis.fetch;

function extraApiKey(apiKey: string) {
  return () => ({
    kind: "api_key",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "f".repeat(64) },
    credential: { apiKey },
  });
}

function extraOAuth(accessToken: string, extraFields: Record<string, unknown> = {}) {
  return () => ({
    kind: "oauth",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "f".repeat(64) },
    credential: {
      accessToken,
      refreshToken: "rt-fixture",
      expiresAt: FUTURE_MS,
      ...extraFields,
    },
  });
}

beforeEach(() => {
  env = isolateTestEnv({ prefix: "otherside-job-wire-" });
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns(SESSION);
  env?.restore();
  env = undefined;
});

function headerOf(init: RequestInit | undefined, name: string): string | null {
  const headers = new Headers(init?.headers);
  return headers.get(name);
}

describe("extra sign-in wire credentials", () => {
  it("image reading through queue/turn/input sends extra key when extra chosen, and standard key when plain entry chosen while session is on extra", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-wire-std" });
    const antExtra = await addExtraSignIn("anthropic", extraApiKey("sk-ant-wire-extra"));
    const model = defaultModelForProvider("anthropic");
    openSessionSignIns(SESSION, { anthropic: antExtra });

    const seenKeys: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenKeys.push(headerOf(init, "x-api-key"));
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a pixel"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;

    const baseTurn = {
      blocks: [
        {
          type: "image" as const,
          source: { type: "base64" as const, media_type: "image/png" as const, data: TINY_PNG },
        },
      ],
      text: "",
      turnState: {
        provider: "deepseek" as const,
        model: "deepseek-chat",
        effort: null,
        permissionMode: "default" as const,
      },
      session: { id: SESSION, cwd: env!.root },
    };

    // Case 1: extra chosen
    await resolveNonVisionImageBlocks({
      ...baseTurn,
      config: { ...DEFAULT_CONFIG, jobs: { imageParsing: [`anthropic:${antExtra}/${model}`] } },
    });
    expect(seenKeys[0]).toBe("sk-ant-wire-extra");

    // Case 2: plain fixed entry chosen while session is on extra -> must send standard key
    await resolveNonVisionImageBlocks({
      ...baseTurn,
      config: { ...DEFAULT_CONFIG, jobs: { imageParsing: [`anthropic/${model}`] } },
    });
    expect(seenKeys[1]).toBe("sk-ant-wire-std");
  });

  it("image generation sends the extra Authorization header and ignores another provider's x1 override", async () => {
    await saveFor("zai", { apiKey: "sk-zai-wire-std" });
    const zaiExtra = await addExtraSignIn("zai", extraApiKey("sk-zai-wire-extra"));
    const antExtra = await addExtraSignIn("anthropic", extraApiKey("sk-ant-wire-other"));
    expect(zaiExtra).toBe(antExtra); // Both are x1

    const seenAuth: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(headerOf(init, "authorization"));
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const baseCtx = {
      provider: "deepseek" as const,
      model: "deepseek-chat",
      effort: null,
      permissionMode: "default" as const,
      sessionId: SESSION,
      cwd: env!.root,
    };

    await generateImageWithProvider("zai", {
      prompt: "a dot",
      context: { ...baseCtx, ...signInOverrideRef("zai", zaiExtra) },
    });
    expect(seenAuth[0]).toBe("Bearer sk-zai-wire-extra");

    // Override bound to anthropic:x1 must not apply to zai
    await generateImageWithProvider("zai", {
      prompt: "a dot",
      context: { ...baseCtx, ...signInOverrideRef("anthropic", antExtra) },
    });
    expect(seenAuth[1]).toBe("Bearer sk-zai-wire-std");
  });

  it("web search never leaves the session's account for another of the same provider, and uses the named one from another provider", async () => {
    await saveFor("zai", { apiKey: "sk-zai-search-std" });
    const zaiExtra = await addExtraSignIn("zai", extraApiKey("sk-zai-search-extra"));
    const cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      jobs: { webSearch: ["zai", `zai:${zaiExtra}`] },
    };
    await saveConfig(cfg);

    const seenAuth: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = headerOf(init, "authorization");
      if (auth !== null) seenAuth.push(auth);
      return new Response(
        JSON.stringify({
          AbstractText: "ok",
          AbstractURL: "https://example.com",
          RelatedTopics: [],
          search_result: [{ title: "ok", link: "https://example.com", content: "hi" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const ctx = {
      provider: "zai" as const,
      model: defaultModelForProvider("zai"),
      effort: null,
      permissionMode: "default" as const,
      sessionId: SESSION,
      cwd: env!.root,
    };

    // The session's own account failed: its other account is not tried.
    await searchFallback({ query: "test", allowedDomains: [], blockedDomains: [] }, ctx);
    expect(seenAuth).toEqual([]);

    await saveConfig({ ...DEFAULT_CONFIG, jobs: { webSearch: [`zai:${zaiExtra}`] } });
    await searchFor(
      { query: "test", allowedDomains: [], blockedDomains: [] },
      { ...ctx, provider: "openai", model: "custom" },
    );
    expect(seenAuth[0]).toBe("Bearer sk-zai-search-extra");
  });

  it("web search on a plain entry sends the standard key while the session holds an extra of it, and the session's own search keeps its extra", async () => {
    await saveFor("zai", { apiKey: "sk-zai-plain-std" });
    const zaiExtra = await addExtraSignIn("zai", extraApiKey("sk-zai-plain-extra"));
    openSessionSignIns(SESSION, { zai: zaiExtra });
    const seenAuth: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(headerOf(init, "authorization"));
      return new Response(JSON.stringify({ search_result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    const ctx = {
      provider: "zai" as const,
      model: defaultModelForProvider("zai"),
      effort: null,
      permissionMode: "default" as const,
      sessionId: SESSION,
      cwd: env!.root,
    };
    const query = { query: "test", allowedDomains: [], blockedDomains: [] };
    await saveConfig({ ...DEFAULT_CONFIG, jobs: { webSearch: ["zai"] } });
    await searchFor(query, { ...ctx, provider: "openai", model: "custom" });
    await searchFor(query, ctx);
    expect(seenAuth).toEqual(["Bearer sk-zai-plain-std", "Bearer sk-zai-plain-extra"]);
  });

  it("codex dictation sends the extra ChatGPT Bearer token on fetch, and standard when null override is given while session is on extra", async () => {
    await saveFor("codex", {
      accessToken: "codex-tok-std",
      refreshToken: "rt-std",
      expiresAt: FUTURE_MS,
      accountId: "acct-std",
    });
    const codexExtra = await addExtraSignIn(
      "codex",
      extraOAuth("codex-tok-extra", { accountId: "acct-extra" }),
    );
    openSessionSignIns(SESSION, { codex: codexExtra });

    const seenAuth: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(headerOf(init, "authorization"));
      return new Response(JSON.stringify({ text: "hello" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const cb = { onInterim: () => {}, onFinal: () => {}, onError: () => {} };

    // Extra chosen
    const t1 = await connectVoiceTranscriber("codex", cb, undefined, {
      session: { sessionId: SESSION, ...signInOverrideRef("codex", codexExtra) },
    });
    t1.send(Buffer.alloc(1600));
    await t1.finish();
    expect(seenAuth[0]).toBe("Bearer codex-tok-extra");

    // Standard chosen (null) while session is on extra
    const t2 = await connectVoiceTranscriber("codex", cb, undefined, {
      session: { sessionId: SESSION, ...signInOverrideRef("codex", null) },
    });
    t2.send(Buffer.alloc(1600));
    await t2.finish();
    expect(seenAuth[1]).toBe("Bearer codex-tok-std");
  });

  it("xai and anthropic dictation send extra Bearer tokens on WebSocket upgrade", async () => {
    await saveFor("xai", {
      accessToken: "xai-tok-std",
      refreshToken: "rt-std",
      expiresAt: FUTURE_MS,
    });
    const xaiExtra = await addExtraSignIn("xai", extraOAuth("xai-tok-extra"));
    await saveFor("anthropic", {
      accessToken: "ant-tok-std",
      refreshToken: "rt-std",
      expiresAt: FUTURE_MS,
    });
    const antExtra = await addExtraSignIn("anthropic", extraOAuth("ant-tok-extra"));

    const seenHeaders: IncomingHttpHeaders[] = [];
    const server: Server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws, req) => {
      seenHeaders.push(req.headers);
      ws.send(JSON.stringify({ type: "transcript.created" }));
      ws.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const cfgPath = join(env!.root, "devtools.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        providers: {
          xai: { voice: `ws://127.0.0.1:${port}` },
          anthropic: { voice: `ws://127.0.0.1:${port}` },
        },
      }),
    );
    const prevDevtools = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = cfgPath;
    resetDevtoolsForTest();
    try {
      const { connectVoice: connectXai } = await import(
        `@/engine/providers/xai/voice.ts?t=${Date.now()}`
      );
      const tx = await connectXai(
        { onInterim: () => {}, onFinal: () => {}, onError: () => {} },
        undefined,
        { session: signInOverrideRef("xai", xaiExtra) },
      );
      tx.cancel();
      expect(seenHeaders[0]?.authorization).toBe("Bearer xai-tok-extra");

      const { connectVoice: connectAnt } = await import(
        `@/engine/providers/anthropic/voice.ts?t=${Date.now()}`
      );
      const ta = await connectAnt(
        { onInterim: () => {}, onFinal: () => {}, onError: () => {} },
        undefined,
        { session: signInOverrideRef("anthropic", antExtra) },
      );
      ta.cancel();
      expect(seenHeaders[1]?.authorization).toBe("Bearer ant-tok-extra");
    } finally {
      if (prevDevtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      else process.env.OTHERSIDE_DEVTOOLS_CONFIG = prevDevtools;
      resetDevtoolsForTest();
      wss.close();
      server.close();
    }
  });

  it("codex and anthropic voice conversation send extra Bearer tokens on open", async () => {
    await saveFor("codex", {
      accessToken: "codex-call-std",
      refreshToken: "rt-std",
      expiresAt: FUTURE_MS,
      accountId: "acct-std",
    });
    const codexExtra = await addExtraSignIn(
      "codex",
      extraOAuth("codex-call-extra", { accountId: "acct-extra" }),
    );
    await saveFor("anthropic", {
      accessToken: "ant-call-std",
      refreshToken: "rt-std",
      expiresAt: FUTURE_MS,
      organizationUuid: "org-std",
      scopes: ["user:voice"],
    });
    const antExtra = await addExtraSignIn(
      "anthropic",
      extraOAuth("ant-call-extra", { organizationUuid: "org-extra", scopes: ["user:voice"] }),
    );

    const seenAuth: (string | null)[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth =
        headerOf(init, "authorization") ??
        (input instanceof Request ? input.headers.get("authorization") : null);
      if (auth !== null) seenAuth.push(auth);
      return new Response("abort-after-header-check", { status: 500 });
    }) as typeof globalThis.fetch;

    const fakePeer = () => ({
      createOffer: async () => "v=0",
      setAnswer: async () => {},
      sendData: () => {},
      sendAudio: () => {},
      onData: () => {},
      onAudio: () => {},
      onClose: () => {},
      close: async () => {},
    });
    const listener = {
      onAudio: () => {},
      onSignal: () => {},
      onClosed: () => {},
    };

    const codexConv = codexConversationProvider({
      sessionId: SESSION,
      projectFolder: env!.root,
      ...signInOverrideRef("codex", codexExtra),
      createPeer: fakePeer as never,
    });
    await expect(codexConv.open(listener, new AbortController().signal)).rejects.toThrow();
    expect(seenAuth[0]).toBe("Bearer codex-call-extra");

    const seenWsHeaders: IncomingHttpHeaders[] = [];
    const server: Server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws, req) => {
      seenWsHeaders.push(req.headers);
      ws.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const cfgPath = join(env!.root, "devtools-call.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        providers: { anthropic: { voiceCall: `ws://127.0.0.1:${port}` } },
      }),
    );
    const prevDevtools = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = cfgPath;
    resetDevtoolsForTest();
    try {
      const antConv = anthropicConversationProvider({
        sessionId: SESSION,
        projectFolder: env!.root,
        ...signInOverrideRef("anthropic", antExtra),
        createPeer: fakePeer as never,
      });
      await expect(antConv.open(listener, new AbortController().signal)).rejects.toThrow();
      expect(seenWsHeaders[0]?.authorization).toBe("Bearer ant-call-extra");
    } finally {
      if (prevDevtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      else process.env.OTHERSIDE_DEVTOOLS_CONFIG = prevDevtools;
      resetDevtoolsForTest();
      wss.close();
      server.close();
    }
  });

  it("minimax 401 fallback tries each account at most once and ends in DuckDuckGo (cases a, b, std->extra, single)", async () => {
    await saveFor("minimax", { apiKey: "sk-mm-std" });
    const mmExtra = await addExtraSignIn("minimax", extraApiKey("sk-mm-extra"));
    const baseCtx = {
      provider: "openai" as const,
      model: "custom",
      effort: null,
      permissionMode: "default" as const,
      sessionId: SESSION,
      cwd: env!.root,
    };
    const query = { query: "test", allowedDomains: [], blockedDomains: [] };
    const ddgJson = JSON.stringify({
      AbstractText: "DDG ok",
      AbstractURL: "https://example.com",
      Heading: "DDG",
      RelatedTopics: [],
    });

    // Case a: ["minimax", "minimax:x1", "duckduckgo"], both 401 -> std, extra, then DDG
    await saveConfig({
      ...DEFAULT_CONFIG,
      jobs: { webSearch: ["minimax", `minimax:${mmExtra}`, "duckduckgo"] },
    });
    const caseACreds: string[] = [];
    let caseADdg = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("duckduckgo")) {
        caseADdg = true;
        return new Response(ddgJson, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const auth = headerOf(init, "authorization");
      if (auth) caseACreds.push(auth);
      return new Response("unauthorized", { status: 401 });
    }) as typeof globalThis.fetch;
    await searchFor(query, baseCtx);
    expect(caseACreds).toEqual(["Bearer sk-mm-std", "Bearer sk-mm-extra"]);
    expect(caseADdg).toBe(true);

    // Case b: session on minimax x1, ["session", "duckduckgo"], 401 -> x1 once, then DDG
    openSessionSignIns(SESSION, { minimax: mmExtra });
    await saveConfig({
      ...DEFAULT_CONFIG,
      jobs: { webSearch: ["session", "duckduckgo"] },
    });
    const caseBCreds: string[] = [];
    let caseBDdg = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("duckduckgo")) {
        caseBDdg = true;
        return new Response(ddgJson, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const auth = headerOf(init, "authorization");
      if (auth) caseBCreds.push(auth);
      return new Response("unauthorized", { status: 401 });
    }) as typeof globalThis.fetch;
    await searchFor(query, {
      ...baseCtx,
      provider: "minimax",
      model: defaultModelForProvider("minimax"),
    });
    expect(caseBCreds).toEqual(["Bearer sk-mm-extra"]);
    expect(caseBDdg).toBe(true);
    closeSessionSignIns(SESSION);

    // Case c: std refused (401), extra succeeds (200) -> std, extra
    await saveConfig({
      ...DEFAULT_CONFIG,
      jobs: { webSearch: ["minimax", `minimax:${mmExtra}`, "duckduckgo"] },
    });
    const caseCCreds: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = headerOf(init, "authorization") ?? "";
      caseCCreds.push(auth);
      if (auth === "Bearer sk-mm-std") return new Response("unauthorized", { status: 401 });
      return new Response(
        JSON.stringify({
          organic: [{ title: "Extra Hit", link: "https://example.com", snippet: "ok" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;
    const resC = await searchFor(query, baseCtx);
    expect(caseCCreds).toEqual(["Bearer sk-mm-std", "Bearer sk-mm-extra"]);
    expect(JSON.stringify(resC.results)).toContain("Extra Hit");

    // Case d: single-account ["minimax", "duckduckgo"], 401 -> std once, then DDG
    await saveConfig({
      ...DEFAULT_CONFIG,
      jobs: { webSearch: ["minimax", "duckduckgo"] },
    });
    const caseDCreds: string[] = [];
    let caseDDdg = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("duckduckgo")) {
        caseDDdg = true;
        return new Response(ddgJson, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const auth = headerOf(init, "authorization");
      if (auth) caseDCreds.push(auth);
      return new Response("unauthorized", { status: 401 });
    }) as typeof globalThis.fetch;
    await searchFor(query, baseCtx);
    expect(caseDCreds).toEqual(["Bearer sk-mm-std"]);
    expect(caseDDdg).toBe(true);
  });

  it("a job's quota is its named account's, whichever one the session is on", async () => {
    const antExtra = await addExtraSignIn("anthropic", extraApiKey("sk-ant-quota-extra"));
    const onExtra = signInOverrideRef("anthropic", antExtra);
    const extra = sessionQuotaAccount(onExtra, "anthropic");
    const standard = standardQuotaAccount("anthropic");
    expect(extra.id).not.toBe(standard.id);
    expect(sessionQuotaAccount({ sessionId: SESSION, ...onExtra }, "anthropic")).toEqual(extra);

    openSessionSignIns(SESSION, { anthropic: antExtra });
    expect(sessionQuotaAccount({ sessionId: SESSION }, "anthropic")).toEqual(extra);
    expect(
      sessionQuotaAccount(
        { sessionId: SESSION, ...signInOverrideRef("anthropic", null) },
        "anthropic",
      ),
    ).toEqual(standard);
  });

  it("a choice on the session's own provider runs on the session's account, and on the named one from another provider", async () => {
    await saveFor("codex", { accessToken: "t", refreshToken: "r", expiresAt: FUTURE_MS });
    await saveFor("anthropic", { accessToken: "t", refreshToken: "r", expiresAt: FUTURE_MS });
    const extra = await addExtraSignIn("anthropic", extraOAuth("ant-extra"));
    const model = defaultModelForProvider("anthropic");
    const accountFor = (session: "anthropic" | "codex", entry: string, job: JobId) =>
      jobSignInId(
        resolveJob(job, {
          session: { provider: session, model: session === "codex" ? "text-only" : model },
          sessionId: SESSION,
          config: { ...DEFAULT_CONFIG, jobs: { [job]: [entry] } },
        }),
      );

    for (const [job, suffix] of [
      ["dictation", ""],
      ["voiceConversation", ""],
    ] as const) {
      openSessionSignIns(SESSION, { anthropic: extra });
      expect(accountFor("anthropic", `anthropic${suffix}`, job)).toBe(extra);
      closeSessionSignIns(SESSION);
      openSessionSignIns(SESSION, {});
      expect(accountFor("anthropic", `anthropic:${extra}${suffix}`, job)).toBeNull();
      expect(accountFor("codex", `anthropic:${extra}${suffix}`, job)).toBe(extra);
      expect(accountFor("codex", `anthropic${suffix}`, job)).toBeNull();
      closeSessionSignIns(SESSION);
    }
  });
});
