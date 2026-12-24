import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  SessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import { runForkLoopInContext } from "@/engine/background/subagents/fork/loop-runner.ts";
import type { ForkSpec } from "@/engine/background/subagents/fork/types.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { searchAnthropic } from "@/engine/tools/anthropic.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { queryModel } from "@/engine/transport/oneshot.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn, removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

const DEVICE_ONE = "1".repeat(64);
const DEVICE_TWO = "2".repeat(64);
const STANDARD_TOKEN = "fixture-standard-access";
const ONE_TOKEN = "fixture-one-access";
const TWO_KEY = "fixture-two-api-key";
const STANDARD_ACCOUNT = "00000000-0000-4000-8000-0000000000a0";
const ONE_ACCOUNT = "00000000-0000-4000-8000-0000000000a1";

interface SentRequest {
  url: string;
  session: string;
  authorization: string;
  apiKey: string;
  deviceId: string | undefined;
  accountUuid: string | undefined;
  pool: string | undefined;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;
let previousSessions: string | undefined;

function reply(): Response {
  return new Response(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fixture","usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The fixture answered the request it was sent with a complete and useful reply."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""),
    {
      status: 200,
      headers: { "content-type": "text/event-stream", "request-id": "req_fixture01" },
    },
  );
}

function record(input: Parameters<typeof fetch>[0], init?: RequestInit): void {
  const headers = new Headers(init?.headers);
  let body: unknown = null;
  try {
    body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  } catch {}
  const metadata = isRecord(body) && isRecord(body.metadata) ? body.metadata : null;
  const user = typeof metadata?.user_id === "string" ? JSON.parse(metadata.user_id) : {};
  const tls = (init as { tls?: { passphrase?: string } } | undefined)?.tls;
  sent.push({
    url: input instanceof Request ? input.url : String(input),
    session: headers.get("X-Claude-Code-Session-Id") ?? "",
    authorization: headers.get("Authorization") ?? "",
    apiKey: headers.get("x-api-key") ?? "",
    deviceId: user.device_id,
    accountUuid: user.account_uuid,
    pool: tls?.passphrase,
  });
}

function context(sessionId: string, extra: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-fable-5-2",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: join(root, "workspace"),
    ...extra,
  } as RequestContext;
}

async function causeEveryRequest(sessionId: string): Promise<void> {
  const turn = await queryModel(context(sessionId), { userPrompt: "Answer the fixture turn." });
  expect(turn).toHaveProperty("text");
  const title = await queryModel(context(sessionId, { cacheRole: "title" }), {
    userPrompt: "Title the fixture conversation.",
    disableThinking: true,
  });
  expect(title).toHaveProperty("text");
  const spec: ForkSpec = {
    name: "isolation-fork",
    body: "Answer for the fixture.",
    allowSet: new Set(),
    prompt: "Complete the fixture task.",
    ctx: context(sessionId),
  };
  const agent = await runForkLoopInContext(spec, `fork-${sessionId}`, spec.ctx);
  expect(agent.isError).toBe(false);
  await searchAnthropic(
    { query: "fixture", allowedDomains: [], blockedDomains: [] },
    context(sessionId),
  );
}

beforeAll(() => {
  registerAllBuiltins();
});

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "sign-in-isolation-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  previousSessions = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
  mkdirSync(join(root, "workspace"), { recursive: true });
  sent.length = 0;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      record(input, init);
      return reply();
    },
    { preconnect: originalFetch.preconnect },
  );
  await saveFor("anthropic", {
    accessToken: STANDARD_TOKEN,
    refreshToken: "fixture-standard-refresh",
    expiresAt: Date.now() + 3_600_000,
    accountUuid: STANDARD_ACCOUNT,
  });
  await addExtraSignIn("anthropic", () => ({
    kind: "oauth",
    addedAt: "2026-11-12T00:00:00.000Z",
    account: `${ONE_ACCOUNT}/`,
    install: { deviceId: DEVICE_ONE },
    credential: {
      accessToken: ONE_TOKEN,
      refreshToken: "fixture-one-refresh",
      expiresAt: Date.now() + 3_600_000,
      accountUuid: ONE_ACCOUNT,
    },
  }));
  await addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: DEVICE_TWO },
    credential: { apiKey: TWO_KEY },
  }));
  openSessionSignIns("session-one", { anthropic: "x1" });
  openSessionSignIns("session-two", { anthropic: "x2" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionSignIns("session-one");
  closeSessionSignIns("session-two");
  process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = previousSessions;
  removeScratch(root);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("a session's requests on Anthropic leave through its own sign-in only", () => {
  it("signs every turn, agent, title and search of each session with its own credential, account and device id", async () => {
    // Interleaved so a shared reader would show one session's sign-in on another's request.
    await causeEveryRequest("session-standard");
    await causeEveryRequest("session-one");
    await causeEveryRequest("session-two");
    await causeEveryRequest("session-one");

    // Side requests carry `<session id>/<suffix>`: they are their session's.
    const bySession = (id: string) =>
      sent.filter((request) => request.session === id || request.session.startsWith(`${id}/`));
    for (const id of ["session-standard", "session-one", "session-two"])
      expect(bySession(id).length).toBeGreaterThanOrEqual(4);
    expect(sent.every((request) => request.session !== "")).toBe(true);

    const standard = bySession("session-standard");
    const standardDevice = standard.find((request) => request.deviceId)?.deviceId;
    expect(standardDevice).toMatch(/^[0-9a-f]{64}$/);
    for (const request of standard) {
      expect(request.authorization).toBe(`Bearer ${STANDARD_TOKEN}`);
      expect(request.apiKey).toBe("");
      expect(request.pool).toBeUndefined();
      if (request.deviceId !== undefined) {
        expect(request.deviceId).toBe(standardDevice as string);
        expect(request.accountUuid).toBe(STANDARD_ACCOUNT);
      }
    }
    for (const request of bySession("session-one")) {
      expect(request.authorization).toBe(`Bearer ${ONE_TOKEN}`);
      expect(request.apiKey).toBe("");
      expect(request.pool).toBe("otherside-sign-in:anthropic:x1");
      if (request.deviceId !== undefined) {
        expect(request.deviceId).toBe(DEVICE_ONE);
        expect(request.accountUuid).toBe(ONE_ACCOUNT);
      }
    }
    for (const request of bySession("session-two")) {
      expect(request.apiKey).toBe(TWO_KEY);
      expect(request.authorization).toBe("");
      expect(request.pool).toBe("otherside-sign-in:anthropic:x2");
      if (request.deviceId !== undefined) {
        expect(request.deviceId).toBe(DEVICE_TWO);
        expect(request.accountUuid).toBe("");
      }
    }
    expect(standardDevice).not.toBe(DEVICE_ONE);
    expect(standardDevice).not.toBe(DEVICE_TWO);
  });

  it("finds the sign-in of an agent resumed with no caller from its session's record", async () => {
    const cwd = join(root, "workspace");
    const path = sessionPathForCwd(cwd, "session-closed");
    mkdirSync(dirname(path), { recursive: true });
    const meta = sessionMetaFromBrokerState(
      { cwd, storageCwd: cwd, signIns: { anthropic: "x1" } },
      {
        provider: "anthropic",
        model: "claude-fable-5-2",
        effort: null,
        fastMode: false,
        ultracode: false,
        multiProvider: true,
      },
      "2026-11-12T00:00:00.000Z",
    );
    writeFileSync(
      path,
      `${serializeRecord(meta, new SessionChain(), { sessionId: "session-closed", cwd })}\n`,
    );
    const spec: ForkSpec = {
      name: "resumed-fork",
      body: "Answer for the fixture.",
      allowSet: new Set(),
      prompt: "Continue the fixture task.",
      ctx: context("session-closed"),
    };
    expect((await runForkLoopInContext(spec, "fork-resumed", spec.ctx)).isError).toBe(false);
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) {
      expect(request.authorization).toBe(`Bearer ${ONE_TOKEN}`);
      if (request.deviceId !== undefined) expect(request.deviceId).toBe(DEVICE_ONE);
    }
  });

  it("stops a session whose sign-in was removed and sends nothing with the standard sign-in", async () => {
    await removeExtraSignIn("anthropic", "x1");
    const turn = await queryModel(context("session-one"), { userPrompt: "Answer." });
    expect(turn).toEqual({ error: new SessionSignInStop("gone", "anthropic", "x1").message });
    await expect(
      searchAnthropic(
        { query: "fixture", allowedDomains: [], blockedDomains: [] },
        context("session-one"),
      ),
    ).rejects.toBeInstanceOf(SessionSignInStop);
    expect(sent).toEqual([]);
  });
});
