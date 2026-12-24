import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { resolveModelPin } from "@/engine/model/facts/model-pin.ts";
import { resolveJob } from "@/engine/model/jobs/resolve.ts";
import { pngHeader } from "@/engine/providers/__tests__/image-fixtures.ts";
import { resolveImageGeneratorProvider } from "@/engine/providers/image-generation.ts";
import * as providers from "@/engine/providers/registry.ts";
import { clearRoutingUsage, setRoutingUsage } from "@/engine/session/usage/limits.ts";
import { GenerateImage } from "@/engine/tools/builtins/generate-image.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { providerToolDeclarations } from "@/engine/translator/tools.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

const SESSION = "00000000-0000-4000-8000-00000000c101";
/** A model only a ChatGPT sign-in offers. */
const CHATGPT_ONLY = "gpt-6-sol-daybreak";
const PLATFORM_KEY = { apiKey: "sk-test-fixture-key-77aa", models: ["gpt-6.2-astra"] };
const CHATGPT_TOKENS = {
  accessToken: "fixture-access",
  refreshToken: "fixture-refresh",
  accountId: "acct-fixture",
  expiresAt: Date.now() + 3_600_000,
};
const EXTRA_INSTALL = {
  installationId: "00000000-0000-4000-8000-0000000000c1",
  windowId: "00000000-0000-4000-8000-0000000000d1",
};

let root: string;
let previousConfig: string | undefined;
const originalFetch = globalThis.fetch;

function session(): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6.2-astra",
    effort: null,
    permissionMode: "default",
    multiProvider: true,
    sessionId: SESSION,
    cwd: root,
  } as RequestContext;
}

function pinChatgptOnly(): ReturnType<typeof resolveModelPin> {
  return resolveModelPin("codex", CHATGPT_ONLY, "codex", session());
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-pin-sign-in-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
  clearRoutingUsage();
});

afterEach(() => {
  closeSessionSignIns(SESSION);
  clearRoutingUsage();
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

async function openChatgptSession(): Promise<void> {
  const id = await addExtraSignIn("codex", () => ({
    kind: "oauth",
    addedAt: "2026-11-14T00:00:00.000Z",
    account: "acct-extra",
    install: EXTRA_INSTALL,
    credential: { ...CHATGPT_TOKENS, accountId: "acct-extra" },
  }));
  openSessionSignIns(SESSION, { codex: id });
}

it("declares and runs image generation with just the session's extra sign-in", async () => {
  registerAllBuiltins();
  await openChatgptSession();
  const declaresImage = (sessionId: string) =>
    providerToolDeclarations(providers.get("codex"), DEFAULT_CONFIG, { sessionId }).some(
      (tool) => tool.name === "GenerateImage",
    );
  expect(declaresImage("other-session")).toBe(false);
  expect(declaresImage(SESSION)).toBe(true);
  globalThis.fetch = Object.assign(
    async () => Response.json({ data: [{ b64_json: pngHeader(2, 2).toString("base64") }] }),
    { preconnect: originalFetch.preconnect },
  );
  const result = await GenerateImage.run(
    { id: "fixture-image", name: "GenerateImage", input: { prompt: "a blue circle" } },
    session(),
  );
  expect(result.meta).toMatchObject({ kind: "generated_image", generator: "codex" });
});

it("checks native services against the session sign-in rather than the standard key", async () => {
  await saveFor("codex", { ...PLATFORM_KEY, installationId: "install-fixture" });
  await openChatgptSession();
  const config = {
    ...DEFAULT_CONFIG,
    jobs: { webSearch: ["duckduckgo"], imageGeneration: ["zai"] },
  };
  const input = { session: session(), config };
  expect(resolveJob("webSearch", { ...input, sessionId: SESSION }).target).toEqual({
    provider: "codex",
  });
  expect(resolveImageGeneratorProvider(config, "codex", SESSION)).toBe("codex");
  expect(resolveJob("webSearch", input).target).toEqual({ provider: "duckduckgo" });
  expect(resolveImageGeneratorProvider(config, "codex")).toBe("zai");
});

describe("a model pin made from a session on an extra Codex sign-in", () => {
  it("is allowed when the session's ChatGPT sign-in offers the model the standard Platform key does not", async () => {
    await saveFor("codex", { ...PLATFORM_KEY, installationId: "install-fixture" });
    const id = await addExtraSignIn("codex", () => ({
      kind: "oauth",
      addedAt: "2026-11-14T00:00:00.000Z",
      account: "acct-extra",
      install: EXTRA_INSTALL,
      credential: { ...CHATGPT_TOKENS, accountId: "acct-extra" },
    }));
    openSessionSignIns(SESSION, { codex: id });

    expect(pinChatgptOnly()).toEqual({
      ok: true,
      resolution: { provider: "codex", model: CHATGPT_ONLY },
    });
  });

  it("is refused when the session's Platform key does not offer the model the standard ChatGPT sign-in does", async () => {
    await saveFor("codex", CHATGPT_TOKENS);
    const id = await addExtraSignIn("codex", () => ({
      kind: "api_key",
      addedAt: "2026-11-14T00:00:00.000Z",
      account: "key-extra",
      install: EXTRA_INSTALL,
      credential: PLATFORM_KEY,
    }));
    openSessionSignIns(SESSION, { codex: id });

    const pin = pinChatgptOnly();
    expect(pin.ok).toBe(false);
    expect(pin.ok ? "" : pin.error).toContain("the sign-in in use does not offer it");
  });

  it("is not refused by the standard sign-in's exhausted quota", async () => {
    await saveFor("codex", CHATGPT_TOKENS);
    const id = await addExtraSignIn("codex", () => ({
      kind: "oauth",
      addedAt: "2026-11-14T00:00:00.000Z",
      account: "acct-extra",
      install: EXTRA_INSTALL,
      credential: { ...CHATGPT_TOKENS, accountId: "acct-extra" },
    }));
    openSessionSignIns(SESSION, { codex: id });
    setRoutingUsage("codex", {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
      utilizationPct: 100,
      resetsAtEpochMs: Date.now() + 3_600_000,
    });

    expect(pinChatgptOnly().ok).toBe(true);
    expect(resolveModelPin("codex", CHATGPT_ONLY, "codex").ok).toBe(false);
  });
});
