import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as browser from "@/kernel/std/browser.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { refreshWithLock } from "../credentials.ts";
import * as discovery from "../discovery.ts";
import { startOAuthFlow } from "../flow.ts";
import { s256Challenge } from "../pkce.ts";
import { OAUTH_CLIENT_METADATA_URL } from "../registration.ts";
import { loadOAuthRecord, patchOAuthRecord } from "../token-store.ts";

const AUTH_SERVER: discovery.AuthServerMetadata = {
  issuer: "https://auth.example.test",
  authorizationEndpoint: "https://auth.example.test/authorize",
  tokenEndpoint: "https://auth.example.test/token",
};
/** The redirects the published client metadata document allows, on any loopback port. */
const DOCUMENT_REDIRECT_URIS = [
  "http://localhost/oauth/callback",
  "http://127.0.0.1/oauth/callback",
];
const SERVER_URL = "https://example.test/mcp";

let isolatedEnv: IsolatedTestEnv | undefined;
let root: string;
let metadataSpy: ReturnType<typeof spyOn<typeof discovery, "discoverAuthServer">>;
const restoreMocks: (() => void)[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-oauth-flow-"));
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
  metadataSpy = spyOn(discovery, "discoverAuthServer").mockResolvedValue(AUTH_SERVER);
  const browserSpy = spyOn(browser, "openBrowser").mockResolvedValue();
  restoreMocks.push(
    () => metadataSpy.mockRestore(),
    () => browserSpy.mockRestore(),
  );
});

afterEach(() => {
  for (const restore of restoreMocks.splice(0).reverse()) restore();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(root);
});

describe("OAuth callback", () => {
  test.each([
    [{ error: "access_denied" }, "OAuth error: access_denied"],
    [
      {
        error: "access_denied",
        error_description: "The user declined",
        error_uri: "https://auth.example.test/errors",
      },
      "OAuth error: access_denied - The user declined (See: https://auth.example.test/errors)",
    ],
  ])("an error redirect fails the flow with the provider's reason (%p)", async (params, reason) => {
    const controller = new AbortController();
    try {
      const flow = await startOAuthFlow({
        serverName: "fixture",
        baseUrl: SERVER_URL,
        clientId: "fixture-client",
        abortSignal: controller.signal,
      });
      const state = new URL(flow.authUrl).searchParams.get("state") ?? "";
      const callback = new URL(`http://127.0.0.1:${flow.callbackPort}/oauth/callback`);
      for (const [name, value] of Object.entries({ ...params, state })) {
        callback.searchParams.set(name, value);
      }
      await fetch(callback);

      expect(await flow.done).toEqual({ kind: "failed", reason });
    } finally {
      controller.abort();
    }
  });
});

describe("client metadata by URL", () => {
  test("the server is sent the document URL and a redirect the document allows", async () => {
    metadataSpy.mockResolvedValue({ ...AUTH_SERVER, clientIdMetadataDocumentSupported: true });
    const controller = new AbortController();
    try {
      const flow = await startOAuthFlow({
        serverName: "fixture",
        baseUrl: SERVER_URL,
        abortSignal: controller.signal,
      });
      const params = new URL(flow.authUrl).searchParams;
      const redirect = new URL(params.get("redirect_uri") ?? "");
      redirect.port = "";

      expect(params.get("client_id")).toBe(OAUTH_CLIENT_METADATA_URL);
      expect(DOCUMENT_REDIRECT_URIS).toContain(redirect.toString());
    } finally {
      controller.abort();
    }
  });

  test("an abandoned sign-in keeps the saved client for the saved token", async () => {
    metadataSpy.mockResolvedValue({ ...AUTH_SERVER, clientIdMetadataDocumentSupported: true });
    const token = { accessToken: "saved-token", tokenType: "Bearer", obtainedAt: 1 };
    await patchOAuthRecord("fixture", { client: { clientId: "registered" }, token }, SERVER_URL);
    const controller = new AbortController();
    const flow = await startOAuthFlow({
      serverName: "fixture",
      baseUrl: SERVER_URL,
      abortSignal: controller.signal,
    });

    controller.abort();
    await flow.done;

    const record = loadOAuthRecord("fixture", SERVER_URL);
    expect(record.client).toEqual({ clientId: "registered" });
    expect(record.token).toEqual(token);
  });
});

/** Token requests are answered here; requests to the loopback callback reach it. Returns the token request bodies. */
function answerTokenRequests(): URLSearchParams[] {
  const exchanges: URLSearchParams[] = [];
  const nativeFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (String(input).startsWith("http://127.0.0.1:")) return nativeFetch(input, init);
    exchanges.push(new URLSearchParams(String(init?.body)));
    return Response.json({ access_token: "fixture-access", token_type: "Bearer" });
  }) as typeof fetch);
  restoreMocks.push(() => fetchSpy.mockRestore());
  return exchanges;
}

async function startFixtureFlow(metadata: discovery.AuthServerMetadata = AUTH_SERVER) {
  metadataSpy.mockResolvedValue(metadata);
  const controller = new AbortController();
  restoreMocks.push(() => controller.abort());
  const flow = await startOAuthFlow({
    serverName: "fixture",
    baseUrl: SERVER_URL,
    clientId: "fixture-client",
    abortSignal: controller.signal,
  });
  const state = new URL(flow.authUrl).searchParams.get("state") ?? "";
  const callback = (params: Record<string, string>): string => {
    const url = new URL(`http://127.0.0.1:${flow.callbackPort}/oauth/callback`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.toString();
  };
  return { flow, state, callback };
}

describe("authorization response issuer", () => {
  test("a pasted response whose iss names another issuer is refused before the exchange", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    flow.submitCallbackUrl(callback({ code: "fixture-code", state, iss: "https://wrong.example" }));

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "the authorization response came from a different issuer",
    });
    expect(exchanges).toHaveLength(0);
  });

  test("a redirected response whose iss names another issuer is refused before the exchange", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    const response = await fetch(
      callback({ code: "fixture-code", state, iss: "https://wrong.example" }),
    );

    expect(response.status).toBe(400);
    expect((await flow.done).kind).toBe("failed");
    expect(exchanges).toHaveLength(0);
  });

  test("an error response from another issuer reports the issuer, not the error", async () => {
    const { flow, state, callback } = await startFixtureFlow();

    await fetch(callback({ error: "access_denied", state, iss: "https://wrong.example" }));

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "the authorization response came from a different issuer",
    });
  });

  test("a server that promises iss and omits it is refused", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow({
      ...AUTH_SERVER,
      authorizationResponseIssParameterSupported: true,
    });

    await fetch(callback({ code: "fixture-code", state }));

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "the authorization response has no issuer",
    });
    expect(exchanges).toHaveLength(0);
  });

  test.each([
    ["promised and matching", true, { iss: AUTH_SERVER.issuer }],
    ["not promised and absent", false, {}],
    ["not promised but matching", false, { iss: AUTH_SERVER.issuer }],
  ])("a response with iss %s is redeemed", async (_label, promised, issuer) => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow({
      ...AUTH_SERVER,
      ...(promised ? { authorizationResponseIssParameterSupported: true } : {}),
    });

    await fetch(callback({ code: "fixture-code", state, ...issuer }));

    expect((await flow.done).kind).toBe("saved");
    expect(exchanges.map((body) => body.get("code"))).toEqual(["fixture-code"]);
  });
});

/** Token requests wait until released, so two responses can race for one flow. */
function holdTokenRequests(): { exchanges: URLSearchParams[]; release: () => void } {
  const exchanges: URLSearchParams[] = [];
  const nativeFetch = globalThis.fetch;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (String(input).startsWith("http://127.0.0.1:")) return nativeFetch(input, init);
    exchanges.push(new URLSearchParams(String(init?.body)));
    await released;
    return Response.json({ access_token: "fixture-access", token_type: "Bearer" });
  }) as typeof fetch);
  restoreMocks.push(() => fetchSpy.mockRestore());
  return { exchanges, release };
}

describe("authorization response state", () => {
  test("a pasted URL on another address is refused, even with a code", async () => {
    const exchanges = answerTokenRequests();
    const { flow } = await startFixtureFlow();

    flow.submitCallbackUrl(
      "https://attacker.example/not-the-callback?code=attacker-code&state=wrong",
    );

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "the pasted URL is not this sign-in's callback address",
    });
    expect(exchanges).toHaveLength(0);
  });

  test("an error response carrying another state leaves the flow waiting", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    const foreign = await fetch(callback({ error: "access_denied", state: "wrong" }));
    expect(foreign.status).toBe(400);
    await fetch(callback({ code: "fixture-code", state }));

    expect((await flow.done).kind).toBe("saved");
    expect(exchanges).toHaveLength(1);
  });

  test("a code carrying another state is never redeemed and leaves the flow waiting", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    expect((await fetch(callback({ code: "attacker-code", state: "wrong" }))).status).toBe(400);
    expect((await fetch(callback({ code: "attacker-code" }))).status).toBe(400);
    await fetch(callback({ code: "fixture-code", state }));

    expect((await flow.done).kind).toBe("saved");
    expect(exchanges.map((body) => body.get("code"))).toEqual(["fixture-code"]);
  });

  test("a request on another path is not found and leaves the flow waiting", async () => {
    answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    const stray = new URL(callback({ code: "fixture-code", state }));
    stray.pathname = "/elsewhere";
    expect((await fetch(stray)).status).toBe(404);
    await fetch(callback({ code: "fixture-code", state }));

    expect((await flow.done).kind).toBe("saved");
  });

  test("a bare code cannot be bound to the flow and is refused", async () => {
    const exchanges = answerTokenRequests();
    const { flow } = await startFixtureFlow();

    flow.submitCallbackUrl("fixture-code");

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "paste the full URL from the browser's address bar, not only the code",
    });
    expect(exchanges).toHaveLength(0);
  });

  test.each([
    ["scheme", (url: URL) => Object.assign(url, { protocol: "https:" })],
    ["host", (url: URL) => Object.assign(url, { hostname: "localhost" })],
    ["port", (url: URL) => Object.assign(url, { port: String(Number(url.port) + 1) })],
    ["path", (url: URL) => Object.assign(url, { pathname: "/callback" })],
  ])("a pasted URL with another %s is refused", async (_part, change) => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    flow.submitCallbackUrl(change(new URL(callback({ code: "fixture-code", state }))).toString());

    expect((await flow.done).kind).toBe("failed");
    expect(exchanges).toHaveLength(0);
  });

  test("a pasted URL with this address but another state is refused", async () => {
    const exchanges = answerTokenRequests();
    const { flow, callback } = await startFixtureFlow();

    flow.submitCallbackUrl(callback({ code: "fixture-code", state: "wrong" }));

    expect(await flow.done).toEqual({
      kind: "failed",
      reason: "the pasted URL belongs to another sign-in",
    });
    expect(exchanges).toHaveLength(0);
  });

  test("the pasted callback URL completes the flow", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    flow.submitCallbackUrl(`  ${callback({ code: "fixture-code", state })}  `);

    expect((await flow.done).kind).toBe("saved");
    expect(exchanges.map((body) => body.get("code"))).toEqual(["fixture-code"]);
  });
});

describe("a client that opens the address and checks a paste first", () => {
  test("the flow opens the browser unless told a client opens the address", async () => {
    for (const opensBrowser of [undefined, false]) {
      const controller = new AbortController();
      restoreMocks.push(() => controller.abort());
      await startOAuthFlow({
        serverName: "fixture",
        baseUrl: SERVER_URL,
        clientId: "fixture-client",
        abortSignal: controller.signal,
        ...(opensBrowser === false ? { opensBrowser } : {}),
      });
    }
    expect(browser.openBrowser).toHaveBeenCalledTimes(1);
  });

  test("a bare code, another address and another flow's state are refused and the flow keeps waiting", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();
    const other = await startFixtureFlow();
    const otherState = other.callback({ code: "fixture-code", state: other.state });

    for (const pasted of [
      "fixture-code",
      `https://attacker.example/oauth/callback?code=fixture-code&state=${state}`,
      callback({ code: "fixture-code", state: "wrong" }),
      callback({ code: "fixture-code", state: new URL(otherState).searchParams.get("state")! }),
      otherState,
    ])
      expect(flow.checkCallbackUrl(pasted)).toBe("Paste the full address your browser ended on.");
    expect(exchanges).toHaveLength(0);

    const pasted = `  ${callback({ code: "fixture-code", state })}  `;
    expect(flow.checkCallbackUrl(pasted)).toBeUndefined();
    flow.submitCallbackUrl(pasted);
    expect((await flow.done).kind).toBe("saved");
    expect(flow.checkCallbackUrl(pasted)).toBe("This sign-in has already finished.");
    expect(exchanges.map((body) => body.get("code"))).toEqual(["fixture-code"]);
  });
});

describe("authorization response single use", () => {
  test("a redirect and a paste arriving together start one exchange", async () => {
    const { exchanges, release } = holdTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    const redirected = fetch(callback({ code: "fixture-code", state }));
    flow.submitCallbackUrl(callback({ code: "fixture-code", state }));
    for (let turn = 0; turn < 50 && exchanges.length === 0; turn++) await Bun.sleep(2);
    flow.submitCallbackUrl(callback({ code: "fixture-code", state }));
    release();

    expect((await flow.done).kind).toBe("saved");
    await redirected.catch(() => null);
    expect(exchanges).toHaveLength(1);
  });

  test("a second redirect while the first is redeemed is told the sign-in is finished", async () => {
    const { exchanges, release } = holdTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    const first = fetch(callback({ code: "fixture-code", state }));
    for (let turn = 0; turn < 50 && exchanges.length === 0; turn++) await Bun.sleep(2);
    const second = await fetch(callback({ code: "fixture-code", state }));
    release();

    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    expect(exchanges).toHaveLength(1);
    await flow.done;
  });

  test("a response after the flow has finished starts no exchange", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();

    await fetch(callback({ code: "fixture-code", state }));
    await flow.done;
    const late = await fetch(callback({ code: "fixture-code", state })).then(
      (response) => response.status,
      () => "closed",
    );

    expect(late).not.toBe(200);
    expect(exchanges).toHaveLength(1);
  });

  test("a flow nobody completes times out", async () => {
    jest.useFakeTimers();
    try {
      const { flow } = await startFixtureFlow();
      jest.advanceTimersByTime(10 * 60 * 1000);
      expect(await flow.done).toEqual({ kind: "failed", reason: "callback timeout" });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("the challenge behind a sign-in", () => {
  const challenge = {
    resourceMetadataUrl: "https://example.test/.well-known/oauth-protected-resource",
    scope: "files:read",
  };

  test("its metadata URL drives discovery and its scope is requested", async () => {
    const controller = new AbortController();
    restoreMocks.push(() => controller.abort());
    const flow = await startOAuthFlow({
      serverName: "fixture",
      baseUrl: SERVER_URL,
      clientId: "fixture-client",
      challenge,
      abortSignal: controller.signal,
    });

    expect(metadataSpy).toHaveBeenCalledWith({
      serverUrl: SERVER_URL,
      resourceMetadataUrl: challenge.resourceMetadataUrl,
    });
    expect(new URL(flow.authUrl).searchParams.get("scope")).toBe("files:read");
  });

  test("a configured scope wins over the challenge's", async () => {
    const controller = new AbortController();
    restoreMocks.push(() => controller.abort());
    const flow = await startOAuthFlow({
      serverName: "fixture",
      baseUrl: SERVER_URL,
      clientId: "fixture-client",
      scope: "files:write",
      challenge,
      abortSignal: controller.signal,
    });

    expect(new URL(flow.authUrl).searchParams.get("scope")).toBe("files:write");
  });
});

describe("authorization error text", () => {
  async function refusedWith(params: Record<string, string>): Promise<string> {
    const { flow, state, callback } = await startFixtureFlow();
    flow.submitCallbackUrl(callback({ state, ...params }));
    const outcome = await flow.done;
    if (outcome.kind !== "failed") throw new Error("the flow did not fail");
    return outcome.reason;
  }

  test("a huge description is cut with a marker and its terminal controls neutralized", async () => {
    const reason = await refusedWith({
      error: "access_denied",
      error_description: `\u001b[31m${"A".repeat(100_000)}`,
    });

    expect(reason).not.toContain("\u001b");
    expect(reason.length).toBeLessThan(600);
    expect(reason).toMatch(/… \[\+\d+ chars\]/);
    expect(reason.startsWith("OAuth error: access_denied - ")).toBe(true);
  });

  test("bidirectional overrides cannot reorder the shown text", async () => {
    const reason = await refusedWith({
      error: "access_denied",
      error_description: "safe \u202eexe.txt\u202c \u2066done\u2069",
    });

    expect(reason).toBe("OAuth error: access_denied - safe  exe.txt   done ");
  });

  test.each([
    ["a script URL", "javascript:alert(1)"],
    ["something that is not a URL", "see the docs"],
    ["an overlong URL", `https://auth.example.test/${"a".repeat(300)}`],
  ])("a reference that is %s is left out", async (_label, reference) => {
    const reason = await refusedWith({ error: "access_denied", error_uri: reference });

    expect(reason).toBe("OAuth error: access_denied");
  });

  test("an error code outside the OAuth character set is not repeated", async () => {
    const reason = await refusedWith({ error: 'bad"code' });

    expect(reason).toBe("OAuth error: an unreadable error code");
  });

  test("the browser page that reports the error is bounded too", async () => {
    const { flow, state, callback } = await startFixtureFlow();

    const page = await fetch(
      callback({ state, error: "access_denied", error_description: "B".repeat(5_000) }),
    );

    expect((await page.text()).length).toBeLessThan(600);
    expect((await flow.done).kind).toBe("failed");
  });
});

describe("the client a sign-in presents", () => {
  const ADVERTISES_DOCUMENTS: discovery.AuthServerMetadata = {
    ...AUTH_SERVER,
    clientIdMetadataDocumentSupported: true,
    registrationEndpoint: "https://auth.example.test/register",
  };
  const REJECTION =
    "fixture's authorization server says it accepts client metadata documents but rejected otherside's";

  /** Every request outside the loopback callback, recorded; the token endpoint answers `token`. */
  function authServer(token: Response): string[] {
    const requested: string[] = [];
    const nativeFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input).startsWith("http://127.0.0.1:")) return nativeFetch(input, init);
      requested.push(String(input));
      return token.clone();
    }) as typeof fetch);
    restoreMocks.push(() => fetchSpy.mockRestore());
    return requested;
  }

  async function startUnconfiguredFlow() {
    metadataSpy.mockResolvedValue(ADVERTISES_DOCUMENTS);
    const controller = new AbortController();
    restoreMocks.push(() => controller.abort());
    const flow = await startOAuthFlow({
      serverName: "fixture",
      baseUrl: SERVER_URL,
      abortSignal: controller.signal,
    });
    const state = new URL(flow.authUrl).searchParams.get("state") ?? "";
    const callback = (params: Record<string, string>): string => {
      const url = new URL(`http://127.0.0.1:${flow.callbackPort}/oauth/callback`);
      for (const [name, value] of Object.entries({ state, ...params })) {
        url.searchParams.set(name, value);
      }
      return url.toString();
    };
    return { flow, callback };
  }

  test("a configured client id wins over every other way of identifying", async () => {
    const requested = authServer(Response.json({}));
    const { flow } = await startFixtureFlow(ADVERTISES_DOCUMENTS);

    expect(new URL(flow.authUrl).searchParams.get("client_id")).toBe("fixture-client");
    expect(requested).toHaveLength(0);
  });

  test("a token endpoint refusing the advertised document fails specifically, with no registration", async () => {
    const requested = authServer(Response.json({ error: "invalid_client" }, { status: 401 }));
    const { flow, callback } = await startUnconfiguredFlow();

    await fetch(callback({ code: "fixture-code" }));
    const outcome = await flow.done;

    expect(outcome.kind === "failed" && outcome.reason.startsWith(REJECTION)).toBe(true);
    expect(requested).toEqual([AUTH_SERVER.tokenEndpoint]);
  });

  test("an authorization error refusing the advertised document fails specifically", async () => {
    const requested = authServer(Response.json({}));
    const { flow, callback } = await startUnconfiguredFlow();

    await fetch(callback({ error: "unauthorized_client" }));
    const outcome = await flow.done;

    expect(outcome.kind === "failed" && outcome.reason.startsWith(REJECTION)).toBe(true);
    expect(requested).toHaveLength(0);
  });

  test("other refusals keep their own reason", async () => {
    authServer(Response.json({}));
    const { flow, callback } = await startUnconfiguredFlow();

    await fetch(callback({ error: "access_denied" }));

    expect(await flow.done).toEqual({ kind: "failed", reason: "OAuth error: access_denied" });
  });
});

describe("what a sign-in keeps", () => {
  test("the revocation endpoint is kept for signing out later", async () => {
    const { flow } = await startFixtureFlow({
      ...AUTH_SERVER,
      revocationEndpoint: "https://auth.example.test/revoke",
    });

    expect(loadOAuthRecord("fixture", SERVER_URL).discovery?.revocationEndpoint).toBe(
      "https://auth.example.test/revoke",
    );
    expect(flow.authUrl).toStartWith(AUTH_SERVER.authorizationEndpoint);
  });
});

/** Authorize permits a variable loopback port; a consumed code binds the exact request. */
function codeBindingServer(alterToken?: (body: URLSearchParams) => void) {
  const grants = new Map<string, URLSearchParams>();
  const exchanges: URLSearchParams[] = [];
  const rejections: string[] = [];
  let codeCount = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/authorize") {
        const query = url.searchParams;
        const redirect = new URL(query.get("redirect_uri") ?? "");
        const registered = new URL(redirect);
        registered.port = "";
        if (!DOCUMENT_REDIRECT_URIS.includes(registered.href)) {
          return new Response("invalid redirect uri", { status: 400 });
        }
        const code = `fixture-code-${++codeCount}`;
        grants.set(code, new URLSearchParams(query));
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("state", query.get("state") ?? "");
        redirect.searchParams.set("iss", url.origin);
        return new Response(null, { status: 302, headers: { Location: redirect.href } });
      }
      if (url.pathname !== "/token") return new Response("not found", { status: 404 });
      const body = new URLSearchParams(await req.text());
      exchanges.push(new URLSearchParams(body));
      alterToken?.(body);
      const code = body.get("code") ?? "";
      const bound = grants.get(code);
      grants.delete(code);
      let rejection: string | null = null;
      if (!bound) rejection = "invalid code";
      else if (body.get("client_id") !== bound.get("client_id")) rejection = "invalid client_id";
      else if (body.get("redirect_uri") !== bound.get("redirect_uri")) {
        rejection = "redirect_uri mismatch";
      } else if (
        (await s256Challenge(body.get("code_verifier") ?? "")) !== bound.get("code_challenge")
      ) {
        rejection = "code verification failed";
      }
      if (rejection) {
        rejections.push(rejection);
        return Response.json(
          { error: "invalid_grant", error_description: `${rejection}: private-server-detail` },
          { status: 400 },
        );
      }
      if (body.get("resource") !== bound?.get("resource")) {
        return Response.json({ error: "invalid_target" }, { status: 400 });
      }
      return Response.json({ access_token: "fixture-access", token_type: "Bearer" });
    },
  });
  const issuer = `http://127.0.0.1:${server.port}`;
  metadataSpy.mockResolvedValue({
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    clientIdMetadataDocumentSupported: true,
    authorizationResponseIssParameterSupported: true,
  });
  restoreMocks.push(() => server.stop(true));
  return { exchanges, rejections };
}

async function startDocumentFlow() {
  const controller = new AbortController();
  restoreMocks.push(() => controller.abort());
  return startOAuthFlow({
    serverName: "fixture",
    baseUrl: SERVER_URL,
    scope: "openid offline_access",
    abortSignal: controller.signal,
  });
}

async function approveFlow(flow: Awaited<ReturnType<typeof startOAuthFlow>>) {
  const authorization = await fetch(flow.authUrl, { redirect: "manual" });
  expect(authorization.status).toBe(302);
  const callback = authorization.headers.get("Location");
  if (!callback) throw new Error("authorization response missing callback");
  return { callback, page: await fetch(callback) };
}

describe("authorization code bindings", () => {
  test("a document's portless redirect is accepted without changing the bound callback", async () => {
    const { exchanges, rejections } = codeBindingServer();
    await patchOAuthRecord(
      "fixture",
      { client: { clientId: "old-registration", clientSecret: "old-secret" } },
      SERVER_URL,
    );
    const flow = await startDocumentFlow();
    const authorize = new URL(flow.authUrl).searchParams;

    const { page } = await approveFlow(flow);

    expect(page.status).toBe(200);
    expect((await flow.done).kind).toBe("saved");
    expect(rejections).toEqual([]);
    expect(exchanges).toHaveLength(1);
    const body = exchanges[0]!;
    expect(body.get("client_id")).toBe(OAUTH_CLIENT_METADATA_URL);
    expect(body.get("redirect_uri")).toBe(authorize.get("redirect_uri"));
    expect(body.get("resource")).toBe(authorize.get("resource"));
    expect(body.has("client_secret")).toBe(false);
    expect(body.has("scope")).toBe(false);
    expect(loadOAuthRecord("fixture", SERVER_URL).client).toEqual({
      clientId: OAUTH_CLIENT_METADATA_URL,
    });
  });

  test.each([
    [
      "the port is removed",
      (body: URLSearchParams) => {
        const redirect = new URL(body.get("redirect_uri") ?? "");
        redirect.port = "";
        body.set("redirect_uri", redirect.href);
      },
      "redirect_uri mismatch",
    ],
    [
      "the host is replaced by localhost",
      (body: URLSearchParams) => {
        const redirect = new URL(body.get("redirect_uri") ?? "");
        redirect.hostname = "localhost";
        body.set("redirect_uri", redirect.href);
      },
      "redirect_uri mismatch",
    ],
    [
      "the client id changes",
      (body: URLSearchParams) => body.set("client_id", "other-client"),
      "invalid client_id",
    ],
    [
      "the verifier changes",
      (body: URLSearchParams) => body.set("code_verifier", "x".repeat(64)),
      "code verification failed",
    ],
    [
      "the code is unavailable",
      (body: URLSearchParams) => body.set("code", "expired-or-used-code"),
      "invalid code",
    ],
  ])("a rejected code when %s explains safe recovery on both surfaces", async (_label, alterToken, rejection) => {
    const { exchanges, rejections } = codeBindingServer(alterToken);
    const saved = {
      client: { clientId: "old-registration" },
      token: { accessToken: "old-token", tokenType: "Bearer", obtainedAt: 1 },
    };
    await patchOAuthRecord("fixture", saved, SERVER_URL);
    const flow = await startDocumentFlow();

    const { callback, page } = await approveFlow(flow);
    const outcome = await flow.done;

    expect(page.status).toBe(500);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("the code was not rejected");
    const message = outcome.reason;
    expect(message).toContain("invalid_grant");
    expect(message).toContain("It is safe to retry sign-in from otherside");
    expect(message).toContain("do not reload or paste this callback again");
    expect(message).toContain("MCP sign-in did not complete");
    expect(message).toContain("code expiry/reuse");
    expect(message).toContain("client ID, redirect URI and PKCE");
    expect(message).not.toContain("private-server-detail");
    expect(await page.text()).toBe(`Sign-in could not be completed. ${message}`);
    expect(rejections).toEqual([rejection]);
    flow.submitCallbackUrl(callback);
    expect(exchanges).toHaveLength(1);
    const record = loadOAuthRecord("fixture", SERVER_URL);
    expect(record.client).toEqual(saved.client);
    expect(record.token).toEqual(saved.token);
  });

  test("retrying starts a new authorization without redeeming the rejected code again", async () => {
    let refuse = true;
    const { exchanges } = codeBindingServer((body) => {
      if (!refuse) return;
      refuse = false;
      body.set("code", "expired-code");
    });
    const first = await startDocumentFlow();
    await approveFlow(first);
    expect((await first.done).kind).toBe("failed");
    expect(loadOAuthRecord("fixture", SERVER_URL).token).toBeUndefined();

    const retry = await startDocumentFlow();
    const { page } = await approveFlow(retry);

    expect(page.status).toBe(200);
    expect((await retry.done).kind).toBe("saved");
    expect(exchanges).toHaveLength(2);
    expect(exchanges[0]!.get("code")).not.toBe(exchanges[1]!.get("code"));
    expect(new URL(first.authUrl).searchParams.get("state")).not.toBe(
      new URL(retry.authUrl).searchParams.get("state"),
    );
    expect(new URL(first.authUrl).searchParams.get("code_challenge")).not.toBe(
      new URL(retry.authUrl).searchParams.get("code_challenge"),
    );
  });
});

describe("proof key and resource", () => {
  test("the challenge sent to authorize is the S256 hash of the verifier sent at the exchange", async () => {
    const exchanges = answerTokenRequests();
    const { flow, state, callback } = await startFixtureFlow();
    const authorize = new URL(flow.authUrl).searchParams;

    await fetch(callback({ code: "fixture-code", state }));
    await flow.done;

    expect(authorize.get("code_challenge_method")).toBe("S256");
    const verifier = exchanges[0]?.get("code_verifier") ?? "";
    expect(authorize.get("code_challenge")).toBe(await s256Challenge(verifier));
  });

  test("a server offering only the plain method is refused before the browser opens", async () => {
    metadataSpy.mockResolvedValue({ ...AUTH_SERVER, codeChallengeMethods: ["plain"] });

    await expect(
      startOAuthFlow({ serverName: "fixture", baseUrl: SERVER_URL, clientId: "fixture-client" }),
    ).rejects.toThrow(
      "fixture's authorization server does not offer PKCE with S256, which signing in requires",
    );
  });

  test("authorize, the code exchange and every refresh name the exact same resource", async () => {
    const resource = "https://example.test/mcp/v1/?tenant=fixture&region=eu";
    const exchanges = answerTokenRequests();
    metadataSpy.mockResolvedValue(AUTH_SERVER);
    const controller = new AbortController();
    restoreMocks.push(() => controller.abort());
    const flow = await startOAuthFlow({
      serverName: "fixture",
      baseUrl: resource,
      clientId: "fixture-client",
      abortSignal: controller.signal,
    });
    const authorize = new URL(flow.authUrl).searchParams;
    const callback = new URL(`http://127.0.0.1:${flow.callbackPort}/oauth/callback`);
    callback.searchParams.set("code", "fixture-code");
    callback.searchParams.set("state", authorize.get("state") ?? "");
    await fetch(callback);
    await flow.done;
    const saved = loadOAuthRecord("fixture", resource).token;
    await patchOAuthRecord(
      "fixture",
      { token: { ...saved!, refreshToken: "fixture-refresh", expiresAt: 1 } },
      resource,
    );
    await refreshWithLock("fixture", resource);

    expect(authorize.get("resource")).toBe(resource);
    expect(exchanges.map((body) => body.get("grant_type"))).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(exchanges.map((body) => body.get("resource"))).toEqual([resource, resource]);
  });
});
