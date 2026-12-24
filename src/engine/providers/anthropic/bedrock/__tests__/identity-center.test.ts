import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignInChoice } from "@/engine/contract/login.ts";
import {
  beginIdentityCenterSignIn,
  IdentityCenterSessionEnded,
  normalizeStartUrl,
} from "@/engine/providers/anthropic/bedrock/identity-center.ts";
import {
  forgetRoleCredentials,
  roleSigningCredentials,
  SSO_RENEWAL_MARGIN_MS,
} from "@/engine/providers/anthropic/bedrock/sso-session.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { type BedrockSsoCredential, loadFor, saveFor } from "@/kernel/storage/credentials.ts";
import {
  defaultScript,
  type IdentityCenterScript,
  startIdentityCenterFixture,
} from "./identity-center-fixture.ts";

const ENVIRONMENT_KEYS = [
  "OTHERSIDE_CONFIG_DIR",
  "AWS_ENDPOINT_URL_SSO_OIDC",
  "AWS_ENDPOINT_URL_SSO",
] as const;
const START_URL = "https://d-0000000000.awsapps.com/start";

let saved: Array<string | undefined>;
let root: string;
let fixture: ReturnType<typeof startIdentityCenterFixture> | undefined;

function serve(script: IdentityCenterScript) {
  fixture = startIdentityCenterFixture(script);
  process.env.AWS_ENDPOINT_URL_SSO_OIDC = fixture.url;
  process.env.AWS_ENDPOINT_URL_SSO = fixture.url;
  return fixture;
}

async function signIn(
  onSelection = (_choices: readonly SignInChoice[]) => 0,
  signal = new AbortController().signal,
) {
  const offered: (readonly SignInChoice[])[] = [];
  const flow = await beginIdentityCenterSignIn(
    { startUrl: `${START_URL}/#/`, ssoRegion: "us-east-1", region: "us-west-2" },
    {
      signal,
      onSelection: async (_prompt, choices) => {
        offered.push(choices);
        const choice = choices[onSelection(choices)];
        if (!choice) throw new Error("no choice");
        return choice;
      },
    },
  );
  return { flow, offered };
}

/**
 * Runs a sign-in to its end on a fake clock. Whenever no request is on its way
 * to or from the fixture, the clock moves to the next timer, which is the
 * client's wait before its next poll. A response is read whole before its
 * request counts as finished, so the clock never moves while one is pending and
 * the poll times the fixture logs are the client's own waits.
 */
async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  let pending = 0;
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      pending += 1;
      try {
        const response = await realFetch(...args);
        return new Response(await response.arrayBuffer(), response);
      } finally {
        pending -= 1;
      }
    },
    { preconnect: realFetch.preconnect },
  );
  jest.useFakeTimers();
  try {
    let settled = false;
    const outcome = run();
    const settle = (): void => {
      settled = true;
    };
    outcome.then(settle, settle);
    while (!settled) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (pending === 0) jest.advanceTimersToNextTimer();
    }
    return await outcome;
  } finally {
    jest.useRealTimers();
    globalThis.fetch = realFetch;
  }
}

function storedSignIn(overrides: Partial<BedrockSsoCredential> = {}): BedrockSsoCredential {
  return {
    startUrl: START_URL,
    ssoRegion: "us-east-1",
    region: "us-east-1",
    accountId: "000000000001",
    roleName: "FixtureRole",
    clientId: "fixture-client-id",
    clientSecret: "fixture-client-secret",
    clientSecretExpiresAt: Date.now() + 86_400_000,
    accessToken: "fixture-access-token-0",
    accessTokenExpiresAt: Date.now() + 3_600_000,
    refreshToken: "fixture-refresh-token-0",
    ...overrides,
  };
}

beforeEach(() => {
  saved = ENVIRONMENT_KEYS.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "otherside-identity-center-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  forgetRoleCredentials();
});

afterEach(() => {
  fixture?.stop();
  fixture = undefined;
  forgetRoleCredentials();
  ENVIRONMENT_KEYS.forEach((key, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  removeScratch(root);
});

describe("IAM Identity Center sign-in", () => {
  it("accepts the portal address as copied from the browser", () => {
    expect(normalizeStartUrl(" https://d-0000000000.awsapps.com/start/#/ ")).toBe(START_URL);
  });

  it("waits through pending polls and uses the only account and role without asking", async () => {
    const served = serve(defaultScript({ pendingPolls: 1 }));
    const { flow, offered, credential } = await onFakeClock(async () => {
      const started = await signIn();
      return { ...started, credential: await started.flow.result };
    });
    expect(flow.userCode).toBe("FIXT-CODE");
    expect(flow.url).toContain("code=FIXT-CODE");
    expect(offered).toEqual([]);
    expect(served.log.devicePolls).toBe(2);
    expect(credential).toMatchObject({
      startUrl: START_URL,
      accountId: "000000000001",
      roleName: "FixtureRole",
      region: "us-west-2",
      refreshToken: "fixture-refresh-token-1",
    });
  });

  it("asks for a choice across paginated accounts and roles and keeps the chosen pair", async () => {
    serve(
      defaultScript({
        pendingPolls: 0,
        pageSize: 1,
        accounts: [
          { accountId: "000000000001", accountName: "first", roles: ["ReadOnly", "Builder"] },
          { accountId: "000000000002", accountName: "second", roles: ["Builder"] },
        ],
      }),
    );
    const { offered, credential } = await onFakeClock(async () => {
      const started = await signIn((choices) =>
        choices.findIndex((choice) => choice.fields.accountId === "000000000002"),
      );
      return { ...started, credential: await started.flow.result };
    });
    expect(offered[0]?.map((choice) => choice.fields)).toEqual([
      { accountId: "000000000001", roleName: "ReadOnly" },
      { accountId: "000000000001", roleName: "Builder" },
      { accountId: "000000000002", roleName: "Builder" },
    ]);
    expect(credential).toMatchObject({ accountId: "000000000002", roleName: "Builder" });
  });

  it.each([
    ["access_denied", "declined in the browser"],
    ["expired_token", "Sign-in expired."],
  ])("ends the sign-in when the poll answers %s", async (pollError, message) => {
    serve(defaultScript({ pendingPolls: 0, pollError }));
    await expect(onFakeClock(async () => (await signIn()).flow.result)).rejects.toThrow(message);
  });

  it("waits longer between polls after being told to slow down", async () => {
    const served = serve(
      defaultScript({ pendingPolls: 0, pollError: "slow_down", pollErrorCount: 1 }),
    );
    await onFakeClock(async () => (await signIn()).flow.result);
    const [first, second] = served.log.pollTimes;
    expect(served.log.devicePolls).toBe(2);
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(5_500);
  });

  it("stops polling when cancelled", async () => {
    const served = serve(defaultScript({ pendingPolls: 100 }));
    const { flow } = await signIn();
    flow.cancel?.();
    await expect(flow.result).rejects.toThrow();
    expect(served.log.devicePolls).toBe(0);
  });

  it("reports a sign-in that ran out of time as expired, also when its handle is cancelled after", async () => {
    serve(defaultScript({ pendingPolls: 100 }));
    const deadline = new AbortController();
    let cancel = (): void => {};
    deadline.signal.addEventListener("abort", () => cancel(), { once: true });
    const { flow } = await signIn(undefined, deadline.signal);
    cancel = () => flow.cancel?.();
    deadline.abort(new DOMException("Sign-in expired.", "TimeoutError"));
    await expect(flow.result).rejects.toThrow("Sign-in expired.");
  });
});

describe("IAM Identity Center role credentials", () => {
  it("shares one fetch between concurrent requests and reuses it while it is fresh", async () => {
    const served = serve(defaultScript());
    const stored = storedSignIn();
    const results = await Promise.all(
      [1, 2, 3].map(() => roleSigningCredentials(stored, STANDARD_SIGN_IN)),
    );
    await roleSigningCredentials(stored, STANDARD_SIGN_IN);
    expect(served.log.roleFetches).toBe(1);
    expect(new Set(results.map((credentials) => credentials.accessKeyId)).size).toBe(1);
    expect(results[0]?.sessionToken).toBe("fixture-role-session-1");
  });

  it("fetches again inside the renewal margin and when told the service refused them", async () => {
    const served = serve(defaultScript({ roleLifetimeMs: SSO_RENEWAL_MARGIN_MS - 1_000 }));
    const stored = storedSignIn();
    await roleSigningCredentials(stored, STANDARD_SIGN_IN);
    await roleSigningCredentials(stored, STANDARD_SIGN_IN);
    expect(served.log.roleFetches).toBe(2);
    forgetRoleCredentials();
    served.log.roleFetches = 0;
    await roleSigningCredentials(stored, STANDARD_SIGN_IN);
    await roleSigningCredentials(stored, STANDARD_SIGN_IN, { refetch: true });
    expect(served.log.roleFetches).toBe(2);
  });

  it("renews an access token inside the renewal margin once, stores it, and keeps the refresh token", async () => {
    const served = serve(defaultScript());
    const stored = storedSignIn({ accessTokenExpiresAt: Date.now() + 60_000 });
    await saveFor("anthropicBedrock", stored);
    await Promise.all([
      roleSigningCredentials(stored, STANDARD_SIGN_IN),
      roleSigningCredentials(stored, STANDARD_SIGN_IN),
    ]);
    expect(served.log.refreshes).toBe(1);
    const renewed = (await loadFor("anthropicBedrock")) as BedrockSsoCredential;
    expect(renewed.accessToken).toBe("fixture-access-token-1");
    expect(renewed.refreshToken).toBe("fixture-refresh-token-1");
  });

  it("adopts a token another process already renewed instead of redeeming again", async () => {
    const served = serve(defaultScript());
    const observed = storedSignIn({ accessTokenExpiresAt: Date.now() - 1 });
    await saveFor("anthropicBedrock", {
      ...observed,
      accessToken: "fixture-access-token-elsewhere",
      accessTokenExpiresAt: Date.now() + 3_600_000,
    });
    await roleSigningCredentials(observed, STANDARD_SIGN_IN);
    expect(served.log.refreshes).toBe(0);
  });

  it.each([
    ["a refused refresh", { refuseRefresh: true }, {}],
    ["no refresh token", {}, { refreshToken: undefined }],
    ["an expired client registration", {}, { clientSecretExpiresAt: Date.now() - 1 }],
  ])("ends the sign-in on %s", async (_case, script, credential) => {
    serve(defaultScript(script));
    const { refreshToken: _drop, ...base } = storedSignIn({ accessTokenExpiresAt: Date.now() - 1 });
    const stored: BedrockSsoCredential = {
      ...base,
      ...("refreshToken" in credential ? {} : { refreshToken: "fixture-refresh-token-0" }),
      ...("clientSecretExpiresAt" in credential ? credential : {}),
    };
    await saveFor("anthropicBedrock", stored);
    const failure = await roleSigningCredentials(stored, STANDARD_SIGN_IN).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(IdentityCenterSessionEnded);
    expect(String((failure as Error).message)).toContain("Sign in again");
    expect(
      classifyProviderError(failure, { provider: "anthropic", model: "claude-opus-5-5" }),
    ).toMatchObject({ kind: "fail", failure: "auth" });
  });
});
