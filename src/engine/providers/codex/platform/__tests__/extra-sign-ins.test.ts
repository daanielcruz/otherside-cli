import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { stream } from "@/engine/providers/codex/transport/index.ts";
import { clearSessionState } from "@/engine/providers/codex/transport/state.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const SESSION = "00000000-0000-4000-8000-00000000f200";
const STANDARD_KEY = "sk-test-standard-key-1111";
const EXTRA_KEY = "sk-test-extra-key-2222";
const LISTED = ["gpt-6.2-astra", "gpt-6-luna"];

interface SentRequest {
  url: string;
  authorization: string;
  pool: string | undefined;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-platform-extra-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    sent.push({
      url,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      pool: (init as { tls?: { passphrase?: string } } | undefined)?.tls?.passphrase,
    });
    if (url.endsWith("/models")) return Response.json({ data: LISTED.map((id) => ({ id })) });
    return new Response('data: {"type":"response.completed","response":{}}\n\n');
  }) as typeof fetch;
  await saveFor("codex", { apiKey: STANDARD_KEY, models: LISTED });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns(SESSION);
  clearSessionState(SESSION);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

async function addKey(apiKey: string): Promise<string> {
  const support = extraSignInSupport("codex");
  const flow = support?.open({ kind: "add" });
  const form = flow?.forms.find((candidate) => candidate.method === "api_key");
  await form?.save?.({ apiKey });
  const stored = flow?.stored();
  if (!stored) throw new Error("the key was not stored");
  return stored.id;
}

describe("Codex extra sign-ins with an API key", () => {
  it("adds a key entry listed by its kind and the end of the key", async () => {
    expect(extraSignInSupport("codex")?.addMethods).toEqual(["oauth", "api_key"]);
    const id = await addKey(EXTRA_KEY);
    const [entry] = extraSignInSupport("codex")?.list() ?? [];
    expect(entry).toMatchObject({ id, kind: "api_key", kindLabel: "API key", usable: true });
    expect(entry?.identity).toBe("key ending 2222");
  });

  it("refuses a key that is already the standard sign-in", async () => {
    await expect(addKey(STANDARD_KEY)).rejects.toThrow("already stored");
  });

  it("sends the session's turn with the entry's own key on connections of its own", async () => {
    const id = await addKey(EXTRA_KEY);
    sent.length = 0;
    openSessionSignIns(SESSION, { codex: id });
    const ctx = {
      provider: "codex",
      model: "gpt-6.2-astra",
      effort: null,
      permissionMode: "default",
      sessionId: SESSION,
      cwd: root,
    } as RequestContext;
    for await (const _ of stream(ctx, { model: "gpt-6.2-astra", input: [] }, AbortSignal.any([]))) {
    }
    expect(sent).toEqual([
      {
        url: "https://api.openai.com/v1/responses",
        authorization: `Bearer ${EXTRA_KEY}`,
        pool: `otherside-sign-in:codex:${id}`,
      },
    ]);
  });

  it("offers an entry only the models the Platform listed for its key", async () => {
    const id = await addKey(EXTRA_KEY);
    const support = extraSignInSupport("codex");
    expect(support?.modelAvailable(id, "gpt-6-luna")).toBe(true);
    expect(support?.modelAvailable(id, "gpt-6-sol-daybreak")).toBe(false);
  });
});
