import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { extraSignInSupport, submitSignInForm } from "@/engine/accounts/login.ts";
import {
  chooseSessionSignIn,
  closeSessionSignIns,
  openSessionSignIns,
  SessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import type { SavedSignInForm } from "@/engine/contract/login.ts";
import { apiKeyFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { buildCompatMessages } from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { deepseekStream } from "@/engine/providers/deepseek/stream.ts";
import { kimiStream } from "@/engine/providers/kimi/stream.ts";
import { generateImage as generateMinimaxImage } from "@/engine/providers/minimax/image.ts";
import { minimaxStream } from "@/engine/providers/minimax/stream.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import type { WebSearchInput } from "@/engine/tools/common.ts";
import { searchDeepseek } from "@/engine/tools/deepseek.ts";
import { searchKimi } from "@/engine/tools/kimi.ts";
import { searchMinimax } from "@/engine/tools/minimax.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn, listExtraSignIns } from "@/kernel/storage/extra-sign-ins.ts";

/** A provider whose whole credential is one API key, and the requests a session causes on it. */
interface ApiKeyCase {
  provider: Extract<ProviderId, "deepseek" | "kimi" | "minimax">;
  environment: readonly string[];
  /** The header value the key is sent in, read from a request's headers. */
  sentKey(headers: Headers): string;
  requests: readonly ((ctx: RequestContext) => Promise<unknown>)[];
}

const SEARCH: WebSearchInput = { query: "fixture", allowedDomains: [], blockedDomains: [] };

async function drain(chunks: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const _ of chunks) {
  }
}

const CASES: readonly ApiKeyCase[] = [
  {
    provider: "deepseek",
    environment: ["OTHERSIDE_DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY"],
    sentKey: (headers) => headers.get("Authorization")?.replace(/^Bearer /, "") ?? "",
    requests: [
      (ctx) => drain(deepseekStream(ctx, { model: ctx.model }, new AbortController().signal)),
      (ctx) => searchDeepseek(SEARCH, ctx),
    ],
  },
  {
    provider: "kimi",
    environment: ["OTHERSIDE_KIMI_API_KEY", "KIMI_API_KEY"],
    // Turns send the key as `x-api-key`; searches as a bearer.
    sentKey: (headers) =>
      headers.get("x-api-key") ?? headers.get("Authorization")?.replace(/^Bearer /, "") ?? "",
    requests: [
      (ctx) => drain(kimiStream(ctx, { model: ctx.model }, new AbortController().signal)),
      (ctx) => searchKimi(SEARCH, ctx),
    ],
  },
  {
    provider: "minimax",
    environment: ["OTHERSIDE_MINIMAX_API_KEY", "MINIMAX_API_KEY"],
    sentKey: (headers) => headers.get("Authorization")?.replace(/^Bearer /, "") ?? "",
    requests: [
      (ctx) => drain(minimaxStream(ctx, { model: ctx.model }, new AbortController().signal)),
      (ctx) => searchMinimax(SEARCH, ctx),
      (ctx) => generateMinimaxImage({ prompt: "fixture", context: ctx }),
    ],
  },
];

const STANDARD_SESSION = "00000000-0000-4000-8000-00000000e000";
const EXTRA_SESSION = "00000000-0000-4000-8000-00000000e001";

interface SentRequest {
  key: string;
  pool: string | undefined;
}

const originalFetch = globalThis.fetch;
let root: string;
let previousConfig: string | undefined;
const savedEnvironment = new Map<string, string | undefined>();

for (const providerCase of CASES) {
  const { provider } = providerCase;
  const sent: SentRequest[] = [];

  function context(sessionId: string): RequestContext {
    return {
      provider,
      model: "fixture-model",
      effort: null,
      permissionMode: "default",
      sessionId,
      cwd: root,
    } as RequestContext;
  }

  async function causeEveryRequest(sessionId: string): Promise<void> {
    // A request's reply is not what is tested; the request is recorded before it.
    for (const request of providerCase.requests)
      await request(context(sessionId)).catch((error: unknown) => {
        if (error instanceof SessionSignInStop) throw error;
      });
    // Lets any read a request starts after its reply go out before the requests are counted.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  describe(`extra sign-ins of ${provider}`, () => {
    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), `${provider}-extra-sign-ins-`));
      previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = root;
      for (const name of providerCase.environment) {
        savedEnvironment.set(name, process.env[name]);
        delete process.env[name];
      }
      sent.length = 0;
      resetQuotaRefreshMetaForTests();
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        sent.push({
          key: providerCase.sentKey(new Headers(init?.headers)),
          pool: (init as { tls?: { passphrase?: string } } | undefined)?.tls?.passphrase,
        });
        return new Response("data: {}\n\n", { status: 200 });
      }) as typeof fetch;
      await saveFor(provider, { apiKey: "fixture-standard-key" });
      await addExtraSignIn(provider, () => ({
        kind: "api_key",
        addedAt: "2026-11-14T00:00:00.000Z",
        install: {},
        credential: { apiKey: "fixture-extra-key" },
      }));
      openSessionSignIns(EXTRA_SESSION, { [provider]: "x1" });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      closeSessionSignIns(EXTRA_SESSION);
      for (const [name, value] of savedEnvironment) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
      removeScratch(root);
    });

    it("sends the standard sign-in's requests with its key and no pool option", async () => {
      await causeEveryRequest(STANDARD_SESSION);
      // The standard sign-in may also read its quota after a turn, with its own key.
      expect(sent.length).toBeGreaterThanOrEqual(providerCase.requests.length);
      for (const request of sent) {
        expect(request.key).toBe("fixture-standard-key");
        expect(request.pool).toBeUndefined();
      }
    });

    it("sends an extra sign-in's requests with its own key on connections of its own", async () => {
      await causeEveryRequest(EXTRA_SESSION);
      // A quota read may follow a turn, with the extra sign-in's own key and connections.
      expect(sent.length).toBeGreaterThanOrEqual(providerCase.requests.length);
      for (const request of sent) {
        expect(request.key).toBe("fixture-extra-key");
        expect(request.pool).toBe(`otherside-sign-in:${provider}:x1`);
      }
      expect(JSON.stringify(sent)).not.toContain("fixture-standard-key");
    });

    it("stops an extra sign-in's session while the environment supplies the key, sending nothing", async () => {
      const [variable] = providerCase.environment;
      if (variable === undefined) throw new Error("The provider names no environment key.");
      process.env[variable] = "fixture-environment-key";
      await expect(causeEveryRequest(EXTRA_SESSION)).rejects.toBeInstanceOf(SessionSignInStop);
      expect(sent).toEqual([]);
      expect(extraSignInSupport(provider)?.held()).toContain("extra sign-in");
    });

    it("sends on the sign-in the person switched the session to, on its own connections", async () => {
      chooseSessionSignIn({ id: EXTRA_SESSION, signIns: { [provider]: "x1" } }, provider, null);
      await causeEveryRequest(EXTRA_SESSION);
      expect(sent.length).toBeGreaterThanOrEqual(providerCase.requests.length);
      for (const request of sent) {
        expect(request.key).toBe("fixture-standard-key");
        expect(request.pool).toBeUndefined();
      }
      expect(JSON.stringify(sent)).not.toContain("fixture-extra-key");
    });

    it("replays signed thinking to an extra sign-in only when that sign-in produced it", () => {
      const signedBy = (account: string): number => {
        const messages: Message[] = [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            producedBy: provider,
            producedAccount: account,
            content: [
              { type: "thinking", text: "t", signature: "fixture-signature" },
              { type: "text", text: "ok" },
            ],
          },
        ];
        return buildCompatMessages(messages, { provider, sessionId: EXTRA_SESSION })
          .out.flatMap((message) => message.content)
          .filter((block) => block.type === "thinking" && Boolean(block.signature)).length;
      };
      expect(signedBy(apiKeyFingerprint("fixture-extra-key"))).toBe(1);
      expect(signedBy(apiKeyFingerprint("fixture-standard-key"))).toBe(0);
    });

    it("adds an extra key from its form with no installation identity, refusing the standard key", async () => {
      const support = extraSignInSupport(provider);
      if (!support) throw new Error(`${provider} declares no extra sign-ins.`);
      expect(support.addMethods).toEqual(["api_key"]);
      const form = support.open({ kind: "add" }).forms[0] as SavedSignInForm;
      await submitSignInForm(form, { apiKey: " fixture-second-key " });
      const stored = listExtraSignIns(credentialsSnapshot(), provider);
      expect(stored.map((entry) => [entry.kind, entry.install, entry.credential])).toEqual([
        ["api_key", {}, { apiKey: "fixture-extra-key" }],
        ["api_key", {}, { apiKey: "fixture-second-key" }],
      ]);
      const again = support.open({ kind: "add" }).forms[0] as SavedSignInForm;
      await expect(submitSignInForm(again, { apiKey: "fixture-standard-key" })).rejects.toThrow(
        "already stored",
      );
      expect(credentialsSnapshot()[provider]).toEqual({ apiKey: "fixture-standard-key" });
    });
  });
}
