import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizationHeader,
  currentTokens,
  resolveProjectId,
} from "@/engine/providers/antigravity/auth.ts";
import { backendHost } from "@/engine/providers/antigravity/fingerprint.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { AccountVerificationError } from "@/kernel/std/types/error-meta.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;

async function* replyBytes(text: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(text, "utf8");
}

describe("antigravity OAuth refresh", () => {
  let refreshSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "antigravity-auth-test-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    await saveFor("antigravity", {
      accessToken: "expired_access",
      refreshToken: "google_refresh",
      expiresAt: Date.now() - 1,
    });
  });

  afterEach(() => {
    refreshSpy?.mockRestore();
    refreshSpy = undefined;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  test("a late renewal never replaces a different sign-in", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    refreshSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return {
        status: 200,
        headers: new Map(),
        body: replyBytes(JSON.stringify({ access_token: "renewed", expires_in: 3600 })),
      };
    });
    const pending = currentTokens();
    await started.promise;
    await saveFor("antigravity", {
      accessToken: "other",
      refreshToken: "other-refresh",
      expiresAt: Date.now() + 3_600_000,
      projectId: "other-project",
    });
    release.resolve();
    await expect(pending).rejects.toThrow(/sign-in changed/);
    expect((await currentTokens()).projectId).toBe("other-project");
  });

  test("two processes renewing at once both go on, with either renewal", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    refreshSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return {
        status: 200,
        headers: new Map(),
        body: replyBytes(JSON.stringify({ access_token: "renewed_here", expires_in: 3600 })),
      };
    });
    const pending = currentTokens();
    await started.promise;
    await saveFor("antigravity", {
      accessToken: "renewed_by_another_process",
      refreshToken: "google_refresh",
      expiresAt: Date.now() + 3_600_000,
      projectId: "fixture-project",
    });
    release.resolve();

    const tokens = await pending;
    expect(tokens.accessToken).toBe("renewed_here");
    expect(tokens.projectId).toBe("fixture-project");
    expect(await currentTokens()).toEqual(tokens);
  });

  test("a request goes on with its access token when another process renews before it is sent", async () => {
    const tokens = {
      accessToken: "access",
      refreshToken: "google_refresh",
      expiresAt: Date.now() + 3_600_000,
    };
    await saveFor("antigravity", { ...tokens, accessToken: "renewed_by_another_process" });
    expect(await authorizationHeader(tokens)).toBe("Bearer access");

    await saveFor("antigravity", { ...tokens, refreshToken: "other-refresh" });
    await expect(authorizationHeader(tokens)).rejects.toThrow(/sign-in changed/);
  });

  test("single-flights concurrent refreshes", async () => {
    let refreshCalls = 0;
    refreshSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      refreshCalls++;
      return {
        status: 200,
        headers: new Map(),
        body: replyBytes(JSON.stringify({ access_token: "fresh_access", expires_in: 3600 })),
      };
    });

    const [first, second] = await Promise.all([currentTokens(), currentTokens()]);

    expect(refreshCalls).toBe(1);
    expect(first.accessToken).toBe("fresh_access");
    expect(second.accessToken).toBe("fresh_access");
  });

  test("refreshes over HTTP/1.1 with the Go client's headers in order", async () => {
    refreshSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => ({
      status: 200,
      headers: new Map(),
      body: replyBytes(JSON.stringify({ access_token: "fresh_access", expires_in: 3600 })),
    }));

    await currentTokens();

    const [input, contentLengthAt] = refreshSpy.mock.calls[0] as Parameters<
      typeof transport.sendSizedRequest
    >;
    expect(input.url.href).toBe("https://oauth2.googleapis.com/token");
    expect(input.method).toBeUndefined();
    expect(input.headerLines).toEqual([
      "User-Agent: Go-http-client/1.1",
      "Content-Type: application/x-www-form-urlencoded",
      "Accept-Encoding: gzip",
    ]);
    expect(contentLengthAt).toBe(1);
  });

  test("a refused refresh reports the endpoint's status and body", async () => {
    refreshSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => ({
      status: 400,
      headers: new Map(),
      body: replyBytes('{"error":"invalid_grant"}'),
    }));

    await expect(currentTokens()).rejects.toThrow(
      'antigravity token endpoint 400: {"error":"invalid_grant"}',
    );
  });
});

describe("antigravity account verification", () => {
  const VERIFY_AT = "https://accounts.google.com/signin/continue?sarp=1&plt=probe";
  const tokens = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
  };

  let sendSpy: ReturnType<typeof spyOn> | undefined;

  async function* bodyBytes(text: string): AsyncIterable<Uint8Array> {
    yield Buffer.from(text, "utf8");
  }

  function answering(body: unknown, status = 200): void {
    sendSpy?.mockRestore();
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => ({
      status,
      headers: new Map(),
      body: bodyBytes(JSON.stringify(body)),
    }));
  }

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "antigravity-verify-test-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  });

  afterEach(() => {
    sendSpy?.mockRestore();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  test("a sign-in check the backend refuses until verification hands over its page", async () => {
    answering(
      {
        error: {
          code: 403,
          message: "Verify your account to continue.",
          status: "PERMISSION_DENIED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "VALIDATION_REQUIRED",
              metadata: { validation_url: VERIFY_AT },
            },
          ],
        },
      },
      403,
    );
    const seen: [string, string][] = [];
    await expect(
      resolveProjectId(tokens, async (url, message) => {
        seen.push([url, message]);
        return "cancel";
      }),
    ).rejects.toThrow("account validation cancelled");
    expect(seen).toEqual([[VERIFY_AT, "Verify your account to continue."]]);

    await expect(resolveProjectId(tokens)).rejects.toThrow(`verify at ${VERIFY_AT}`);
  });

  test("a free tier the account may not use asks for verification when none is offered", async () => {
    answering({
      allowedTiers: [{ id: "standard-tier", userDefinedCloudaicompanionProject: true }],
      ineligibleTiers: [
        {
          tierId: "free-tier",
          reasonMessage: "Your current account is not eligible for Antigravity.",
          validationUrl: VERIFY_AT,
        },
      ],
    });
    const seen: string[] = [];
    await expect(
      resolveProjectId(tokens, async (url) => {
        seen.push(url);
        return "cancel";
      }),
    ).rejects.toThrow("account validation cancelled");
    expect(seen).toEqual([VERIFY_AT]);
  });

  test("an ineligible free tier with no page to verify at reports the reason", async () => {
    answering({
      ineligibleTiers: [{ tierId: "free-tier", reasonMessage: "Not available in your region." }],
    });
    const handler = mock(async () => "verify" as const);
    await expect(resolveProjectId(tokens, handler)).rejects.toBeInstanceOf(
      AccountVerificationError,
    );
    await expect(resolveProjectId(tokens, handler)).rejects.toThrow(
      "Not available in your region.",
    );
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("antigravity onboarding", () => {
  let sendSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "antigravity-onboard-test-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  });

  afterEach(() => {
    sendSpy?.mockRestore();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  test("stops polling when the operation denies access", async () => {
    let polls = 0;
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async (input) => {
      if (input.method === "GET") {
        polls += 1;
        const error = { code: 403, details: [{ reason: "TOS_VIOLATION" }] };
        return { status: 403, headers: new Map(), body: replyBytes(JSON.stringify({ error })) };
      }
      const response = input.url.pathname.endsWith(":loadCodeAssist")
        ? { allowedTiers: [{ id: "fixture" }] }
        : { name: "operations/fixture", done: false };
      return { status: 200, headers: new Map(), body: replyBytes(JSON.stringify(response)) };
    });
    await expect(
      resolveProjectId({ accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() }),
    ).rejects.toThrow(/TOS_VIOLATION/);
    expect(polls).toBe(1);
  });

  test("polls the onboarding operation under /v1internal/", async () => {
    const urls: string[] = [];
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async (input) => {
      urls.push(`${input.method} ${input.url.toString()}`);
      const reply = input.url.pathname.endsWith(":loadCodeAssist")
        ? { allowedTiers: [{ id: "free-tier", isDefault: true }] }
        : input.url.pathname.endsWith(":onboardUser")
          ? { name: "operations/fixture-operation", done: false }
          : { done: true, response: { cloudaicompanionProject: { id: "fixture-project" } } };
      async function* body(): AsyncIterable<Uint8Array> {
        yield Buffer.from(JSON.stringify(reply), "utf8");
      }
      return { status: 200, headers: new Map(), body: body() };
    });

    const tokens = {
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 3_600_000,
    };
    await saveFor("antigravity", tokens);
    const projectId = await resolveProjectId(tokens);

    expect(projectId).toBe("fixture-project");
    expect(urls).toEqual([
      `POST ${backendHost()}/v1internal:loadCodeAssist`,
      `POST ${backendHost()}/v1internal:onboardUser`,
      `GET ${backendHost()}/v1internal/operations/fixture-operation`,
    ]);
  });
});

describe("antigravity project discovery", () => {
  const tokens = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
  };
  let sendSpy: ReturnType<typeof spyOn> | undefined;
  let loads: AbortSignal[] = [];
  let answers: (() => void)[] = [];
  const answer = (): void => {
    for (const release of answers) release();
  };

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "antigravity-discovery-test-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    await saveFor("antigravity", tokens);
    loads = [];
    answers = [];
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async (input) => {
      if (input.abortSignal) loads.push(input.abortSignal);
      await new Promise<void>((resolve) => answers.push(resolve));
      return {
        status: 200,
        headers: new Map(),
        body: replyBytes(JSON.stringify({ cloudaicompanionProject: "fixture-project" })),
      };
    });
  });

  afterEach(() => {
    sendSpy?.mockRestore();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  test("callers that need the project at once share one loadCodeAssist", async () => {
    const first = resolveProjectId(tokens, undefined, new AbortController().signal);
    const second = resolveProjectId(tokens);
    await Bun.sleep(0);
    answer();
    expect(await Promise.all([first, second])).toEqual(["fixture-project", "fixture-project"]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect((await currentTokens()).projectId).toBe("fixture-project");
  });

  test("a renewal during a discovery keeps both the project and the renewed access", async () => {
    const first = resolveProjectId(tokens);
    await saveFor("antigravity", { ...tokens, accessToken: "renewed" });
    answer();
    expect(await first).toBe("fixture-project");
    expect(await currentTokens()).toMatchObject({
      accessToken: "renewed",
      projectId: "fixture-project",
    });
  });

  test("a different sign-in cannot join an active discovery", async () => {
    const first = resolveProjectId(tokens);
    try {
      await expect(resolveProjectId({ ...tokens, refreshToken: "different" })).rejects.toThrow(
        /sign-in changed/,
      );
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      answer();
      await first;
    }
  });

  test("a project result cannot overwrite a new sign-in", async () => {
    const first = resolveProjectId(tokens);
    const next = { ...tokens, refreshToken: "different", projectId: "different-project" };
    await saveFor("antigravity", next);
    answer();
    await expect(first).rejects.toThrow(/sign-in changed/);
    expect((await currentTokens()).projectId).toBe(next.projectId);
  });

  test("a caller that gives up leaves the discovery running for the one still waiting", async () => {
    const leaving = new AbortController();
    const first = resolveProjectId(tokens, undefined, leaving.signal);
    const second = resolveProjectId(tokens, undefined, new AbortController().signal);
    await Bun.sleep(0);
    leaving.abort(new Error("turn cancelled"));
    await expect(first).rejects.toThrow("turn cancelled");
    expect(loads[0]?.aborted).toBe(false);
    answer();
    expect(await second).toBe("fixture-project");
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  test("a cancelled discovery cannot take the next caller with it", async () => {
    const leaving = new AbortController();
    const first = resolveProjectId(tokens, undefined, leaving.signal);
    leaving.abort(new Error("turn cancelled"));
    const next = resolveProjectId(tokens);
    await expect(first).rejects.toThrow("turn cancelled");
    answer();
    expect(await next).toBe("fixture-project");
    expect(loads.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  test("the discovery stops once every caller waiting on it gave up", async () => {
    const leaving = new AbortController();
    const only = resolveProjectId(tokens, undefined, leaving.signal);
    await Bun.sleep(0);
    leaving.abort(new Error("turn cancelled"));
    await expect(only).rejects.toThrow("turn cancelled");
    expect(loads[0]?.aborted).toBe(true);
    answer();
  });
});
