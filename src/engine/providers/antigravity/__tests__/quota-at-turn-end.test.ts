import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as auth from "@/engine/providers/antigravity/auth.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { antigravityStream } from "@/engine/providers/antigravity/stream.ts";
import {
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
  setQuotaRefreshNowForTests,
} from "@/engine/providers/quota-refresh.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import * as configModule from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: "medium",
  permissionMode: "default",
  sessionId: "quota-at-turn-end-session",
  cwd: "/fixture",
} as unknown as RequestContext;

async function* finished(): AsyncIterable<Uint8Array> {
  yield Buffer.from(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n',
  );
}

let fetches = 0;
let now = 0;
let spies: Mock<(...args: never[]) => unknown>[] = [];

beforeEach(() => {
  fetches = 0;
  now = 1_000_000;
  resetQuotaRefreshMetaForTests();
  setQuotaRefreshNowForTests(() => now);
  setQuotaRefresherForTests("antigravity", {
    fetch: async () => {
      fetches += 1;
      return null;
    },
    apply: () => {},
  });
  spies = [
    spyOn(auth, "currentTokens").mockResolvedValue({
      accessToken: "fixture-token",
      refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000,
      scopes: [],
    }),
    spyOn(auth, "resolveProjectId").mockResolvedValue("fixture-project"),
    spyOn(auth, "authorizationHeader").mockResolvedValue("Bearer fixture-token"),
    spyOn(configModule, "loadConfig").mockResolvedValue({} as never),
    spyOn(transport, "sendChunkedRequest").mockImplementation(async () => ({
      status: 200,
      headers: new Map(),
      body: finished(),
    })),
  ] as Mock<(...args: never[]) => unknown>[];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  setQuotaRefresherForTests("antigravity", null);
  resetQuotaRefreshMetaForTests();
});

async function turnEnds(atMs: number): Promise<void> {
  now = atMs;
  config.onTurnEnd?.({ completed: true });
  await Bun.sleep(5);
}

describe("quota reads around a turn", () => {
  it("reads no quota while a reply streams", async () => {
    await Array.fromAsync(antigravityStream(ctx, { contents: [] }, new AbortController().signal));
    await Bun.sleep(5);
    expect(fetches).toBe(0);
  });

  it("does not start a quota read after an incomplete turn", async () => {
    config.onTurnEnd?.({ completed: false });
    await Bun.sleep(5);
    expect(fetches).toBe(0);
  });

  it("reads the quota when a turn ends, at most once a minute", async () => {
    // Turn ends 34 s and 68 s after a read: only the later one reads again.
    await turnEnds(1_000_000);
    expect(fetches).toBe(1);
    await turnEnds(1_034_000);
    expect(fetches).toBe(1);
    await turnEnds(1_068_000);
    expect(fetches).toBe(2);
  });
});
