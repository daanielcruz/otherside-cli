import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { extraSignInSupport, submitSignInForm } from "@/engine/accounts/login.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  SessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import type { SavedSignInForm } from "@/engine/contract/login.ts";
import { generateImage } from "@/engine/providers/zai/image.ts";
import { zaiStream } from "@/engine/providers/zai/stream.ts";
import { searchZai } from "@/engine/tools/zai.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  listExtraSignIns,
  readExtraSignIn,
} from "@/kernel/storage/extra-sign-ins.ts";

const STANDARD_SESSION = "00000000-0000-4000-8000-00000000a000";
const EXTRA_SESSION = "00000000-0000-4000-8000-00000000a001";

interface SentRequest {
  url: string;
  key: string;
  pool: string | undefined;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

function context(sessionId: string): RequestContext {
  return {
    provider: "zai",
    model: "glm-fixture",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
  } as RequestContext;
}

/** Every request a session causes on Z.AI; their replies are not what is tested. */
async function causeEveryRequest(sessionId: string): Promise<void> {
  const ignoreReply = (error: unknown) => {
    if (error instanceof SessionSignInStop) throw error;
  };
  await (async () => {
    for await (const _ of zaiStream(
      context(sessionId),
      { model: "glm-fixture" },
      new AbortController().signal,
    )) {
    }
  })().catch(ignoreReply);
  await searchZai(
    { query: "fixture", allowedDomains: [], blockedDomains: [] },
    context(sessionId),
  ).catch(ignoreReply);
  await generateImage({ prompt: "fixture", context: context(sessionId) }).catch(ignoreReply);
}

function farFuture(): number {
  return Date.now() + 24 * 60 * 60_000;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "glm-extra-sign-ins-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(input),
      key: headers.get("authorization")?.replace(/^Bearer /, "") ?? "",
      pool: (init as { tls?: { passphrase?: string } } | undefined)?.tls?.passphrase,
    });
    return new Response("data: {}\n\n", { status: 200 });
  }) as typeof fetch;
  await saveFor("zai", {
    zcodeJwtToken: "fixture-standard-jwt",
    zaiAccessToken: "fixture-standard-zai",
    apiKey: "fixture-standard-chat-key",
    user: { user_id: "fixture-standard-user" },
    expiresAt: farFuture(),
  });
  await addExtraSignIn("zai", () => ({
    kind: "oauth",
    addedAt: "2026-11-14T00:00:00.000Z",
    account: "fixture-extra-user",
    install: {},
    credential: {
      zcodeJwtToken: "fixture-extra-jwt",
      zaiAccessToken: "fixture-extra-zai",
      apiKey: "fixture-extra-chat-key",
      user: { user_id: "fixture-extra-user" },
      expiresAt: farFuture(),
    },
  }));
  openSessionSignIns(EXTRA_SESSION, { zai: "x1" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns(EXTRA_SESSION);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("Z.AI extra sign-ins on the wire", () => {
  it("sends the standard sign-in's turn, search and image with its own key and no pool option", async () => {
    await causeEveryRequest(STANDARD_SESSION);
    expect(sent.map((request) => [request.key, request.pool])).toEqual([
      ["fixture-standard-chat-key", undefined],
      ["fixture-standard-chat-key", undefined],
      ["fixture-standard-chat-key", undefined],
    ]);
  });

  it("sends an extra sign-in's turn, search and image with its own key on connections of its own", async () => {
    await causeEveryRequest(EXTRA_SESSION);
    expect(sent.map((request) => [request.key, request.pool])).toEqual([
      ["fixture-extra-chat-key", "otherside-sign-in:zai:x1"],
      ["fixture-extra-chat-key", "otherside-sign-in:zai:x1"],
      ["fixture-extra-chat-key", "otherside-sign-in:zai:x1"],
    ]);
    expect(JSON.stringify(sent)).not.toContain("fixture-standard");
  });

  it("stops an extra ZCode sign-in that expired without a chat key, sending nothing", async () => {
    await addExtraSignIn("zai", () => ({
      kind: "oauth",
      addedAt: "2026-11-14T00:00:00.000Z",
      install: {},
      credential: { zcodeJwtToken: "fixture-old-jwt", expiresAt: Date.now() - 1 },
    }));
    openSessionSignIns(EXTRA_SESSION, { zai: "x2" });
    await expect(causeEveryRequest(EXTRA_SESSION)).rejects.toBeInstanceOf(SessionSignInStop);
    expect(sent).toEqual([]);
    expect(
      extraSignInSupport("zai")
        ?.list()
        .find((entry) => entry.id === "x2")?.usable,
    ).toBe(false);
  });

  it("adds a typed key as its own entry, refusing the standard sign-in's key", async () => {
    const support = extraSignInSupport("zai");
    if (!support) throw new Error("Z.AI declares no extra sign-ins.");
    expect(support.addMethods).toEqual(["oauth", "api_key"]);
    const flow = support.open({ kind: "add" });
    expect(flow.begin).toBeDefined();
    await submitSignInForm(flow.forms[0] as SavedSignInForm, { apiKey: "fixture-typed-key" });
    const added = listExtraSignIns(credentialsSnapshot(), "zai").at(-1);
    expect(added).toMatchObject({
      kind: "api_key",
      install: {},
      credential: { apiKey: "fixture-typed-key" },
    });
    expect(readExtraSignIn(credentialsSnapshot(), "zai", "x1")?.kind).toBe("oauth");
    const again = support.open({ kind: "add" });
    await saveFor("zai", { apiKey: "fixture-standard-typed" });
    await expect(
      submitSignInForm(again.forms[0] as SavedSignInForm, { apiKey: "fixture-standard-typed" }),
    ).rejects.toThrow("already stored");
  });
});
