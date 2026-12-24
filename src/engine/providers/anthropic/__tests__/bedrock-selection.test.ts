import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signInMethods } from "@/engine/accounts/login.ts";
import { readyWebSearch } from "@/engine/contract/provider-fields.ts";
import { availableModelsForProvider } from "@/engine/model/catalog.ts";
import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { authorizationHeader, currentRequestAuth } from "@/engine/providers/anthropic/auth.ts";
import { forgetDeniedModels } from "@/engine/providers/anthropic/bedrock/model-access.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { anthropicFailureText } from "@/engine/providers/anthropic/lane.ts";
import { probeQuotaStatus } from "@/engine/providers/anthropic/quota-probe.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { fetchAnthropicUsage } from "@/engine/providers/anthropic/usage.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { refreshProviderQuota } from "@/engine/providers/quota-refresh.ts";
import { searchAnthropic } from "@/engine/tools/anthropic.ts";
import { buildAgentInputSchema } from "@/engine/tools/dynamic/Agent.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  type CredentialsBundle,
  credentialsPath,
  hasConfiguredProviderCredential,
  loadAll,
} from "@/kernel/storage/credentials.ts";

const keptSubscription = {
  accessToken: "fixture-kept-access-token",
  refreshToken: "fixture-kept-refresh-token",
  expiresAt: 4e12,
  scopes: ["user:inference", "user:profile"],
  accountUuid: "fixture-account-uuid",
};
const bedrockAccessKey = {
  accessKeyId: "AKIAFIXTUREFIXTURE00",
  secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
  region: "eu-west-1",
};
const BEDROCK_BASE_URL = "http://127.0.0.1:9";

const HARNESS: ComposedHarness = {
  layers: [],
  combined: "",
  systemBlocks: [{ text: "FIXED-STATIC", phase: "static" }],
  userPrepend: [],
  midSystemBlocks: [],
  midSystemPromotion: "unwrapped",
};
const MESSAGES: Message[] = [{ role: "user", content: [{ type: "text", text: "say hi" }] }];

const ctx: RequestContext = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: null,
  permissionMode: "accept-edits",
  sessionId: "fixture-session",
  cwd: "/fixture/project",
  agentic: true,
};

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function storeBundle(bundle: CredentialsBundle): void {
  writeFileSync(credentialsPath(), JSON.stringify(bundle), { mode: 0o600 });
}

function buildBody(): unknown {
  const composed = config.composeMessages?.(HARNESS, MESSAGES, ctx) ?? [];
  return config.translateRequest?.({ ...ctx }, composed, []);
}

async function send(body: unknown): Promise<void> {
  const stream = config.stream?.(ctx, body, new AbortController().signal);
  if (!stream) throw new Error("missing stream");
  for await (const _chunk of stream) {
    // drained
  }
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(init?.headers).entries());
}

beforeAll(() => {
  registerAllProviders();
});

describe("Anthropic with Bedrock selected", () => {
  const configDir = join(
    tmpdir(),
    `otherside-bedrock-selection-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const originalFetch = globalThis.fetch;
  const savedEnvironment = new Map<string, string | undefined>();
  let requests: SentRequest[];

  beforeEach(() => {
    for (const key of [
      "OTHERSIDE_CONFIG_DIR",
      "OTHERSIDE_USE_BEDROCK",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      savedEnvironment.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    process.env.ANTHROPIC_BEDROCK_BASE_URL = BEDROCK_BASE_URL;
    mkdirSync(configDir, { recursive: true });
    storeBundle({
      anthropic: keptSubscription,
      anthropicBedrock: bedrockAccessKey,
      anthropicSignIn: "bedrock",
    });
    requests = [];
    globalThis.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: url instanceof Request ? url.url : String(url),
        headers: headersOf(init),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    forgetDeniedModels();
    for (const [key, value] of savedEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeScratch(configDir);
  });

  it("reads as signed in through Bedrock", async () => {
    expect(hasConfiguredProviderCredential(await loadAll(), "anthropic")).toBe(true);
    expect(accountFingerprint("anthropic")).toStartWith("bedrock:access-key:");
  });

  it("sends no quota probe with the kept subscription", async () => {
    await probeQuotaStatus(null, {
      read: () => ({ provider: "anthropic", permissionMode: "accept-edits" }),
    });
    expect(requests).toEqual([]);
  });

  it("fetches no plan usage", async () => {
    expect(await fetchAnthropicUsage()).toBeNull();
    const outcome = await refreshProviderQuota("anthropic", { force: true });
    expect(outcome).toEqual({ ok: true, source: "unsupported", data: null });
    expect(requests).toEqual([]);
  });

  it("gives voice no subscription authorization to connect with", async () => {
    await expect(authorizationHeader(STANDARD_SIGN_IN)).rejects.toThrow(
      "Amazon Bedrock is the Anthropic sign-in in use",
    );
  });

  it("offers no Anthropic web search and refuses one sent directly", async () => {
    expect(readyWebSearch(config, ctx)).toBeUndefined();
    await expect(
      searchAnthropic({ query: "fixture", allowedDomains: [], blockedDomains: [] }, ctx),
    ).rejects.toThrow("Amazon Bedrock is the Anthropic sign-in in use");
    expect(requests).toEqual([]);
  });

  it("words a failure with the service's own detail", () => {
    expect(
      anthropicFailureText(STANDARD_SIGN_IN, {
        status: 403,
        detail: "fixture detail",
        model: "claude-opus-5-5",
      }),
    ).toBe("fixture detail");
  });

  it("keeps the two subscription and API-key sign-in methods", () => {
    expect(signInMethods("anthropic")).toEqual(["oauth", "api_key"]);
  });

  it("declares the Agent tool exactly as for the direct sign-in", () => {
    const schema = buildAgentInputSchema("anthropic") as {
      properties: { isolation?: { enum?: string[] } };
    };
    expect(schema.properties.isolation?.enum).toEqual(["worktree", "remote"]);
  });

  it("sends each sign-in's request to its own endpoint with its own signing", async () => {
    await send(buildBody());
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    await send(buildBody());

    expect(requests).toHaveLength(2);
    const [bedrock, direct] = requests as [SentRequest, SentRequest];
    expect(bedrock.url).toBe(
      `${BEDROCK_BASE_URL}/model/eu.anthropic.claude-opus-5-5/invoke-with-response-stream`,
    );
    expect(bedrock.headers.authorization).toStartWith(
      "AWS4-HMAC-SHA256 Credential=AKIAFIXTUREFIXTURE00/",
    );
    expect(JSON.parse(bedrock.body).anthropic_version).toBe("bedrock-2023-05-31");
    expect(bedrock.body).not.toContain("fixture-account-uuid");

    expect(direct.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(direct.headers.authorization).toBe("Bearer fixture-kept-access-token");
    expect(direct.headers["x-amz-content-sha256"]).toBeUndefined();
  });

  it("never posts a body to the other sign-in's endpoint after a switch", async () => {
    const bedrockBody = buildBody();
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    const directBody = buildBody();
    process.env.OTHERSIDE_USE_BEDROCK = "1";
    await expect(send(directBody)).rejects.toThrow(
      "Amazon Bedrock is the Anthropic sign-in in use",
    );
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    await expect(send(bedrockBody)).rejects.toThrow("/login anthropic");
    expect(requests).toEqual([]);
  });

  it("stops offering a refused model for the Bedrock sign-in only", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ Message: "not authorized" }), {
          status: 403,
          headers: { "x-amzn-errortype": "AccessDeniedException:fixture" },
        }),
      ),
    ) as unknown as typeof fetch;
    await expect(send(buildBody())).rejects.toThrow();
    expect(config.modelAvailable?.("claude-opus-5-5", ctx)).toBe(false);
    expect(availableModelsForProvider("anthropic").map((model) => model.id)).not.toContain(
      "claude-opus-5-5",
    );
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    expect(config.modelAvailable?.("claude-opus-5-5", ctx)).toBe(true);
  });

  it("goes back to the direct sign-in when the variable is falsy", async () => {
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    expect((await currentRequestAuth(STANDARD_SIGN_IN)).kind).toBe("oauth");
    expect(readyWebSearch(config, ctx)).toBe(config.webSearch);
    expect(
      anthropicFailureText(STANDARD_SIGN_IN, {
        status: 403,
        detail: "fixture detail",
        model: "claude-opus-5-5",
      }),
    ).toBe("Please run /login · API Error: 403 fixture detail");
  });
});
