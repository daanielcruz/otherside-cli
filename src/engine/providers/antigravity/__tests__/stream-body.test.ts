import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as auth from "@/engine/providers/antigravity/auth.ts";
import { antigravityStream } from "@/engine/providers/antigravity/stream.ts";
import * as usage from "@/engine/providers/antigravity/usage.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import * as configModule from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: null,
  permissionMode: "default",
  sessionId: "stream-body-session",
  cwd: "/fixture",
} as unknown as RequestContext;

const request = {
  contents: [{ role: "user", parts: [{ text: "one, two" }] }],
  sessionId: "-3750763034362895579",
};

async function* finished(): AsyncIterable<Uint8Array> {
  yield Buffer.from('data: {"response":{}}\n\n');
}

describe("the streamed request body", () => {
  let spies: Mock<(...args: never[]) => unknown>[] = [];
  let sent: transport.Http1RequestInput[] = [];

  beforeEach(() => {
    sent = [];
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
      spyOn(usage, "refreshAntigravityQuotaWarning").mockResolvedValue(undefined),
      spyOn(transport, "sendChunkedRequest").mockImplementation(async (input) => {
        sent.push(input);
        return { status: 200, headers: new Map(), body: finished() };
      }),
    ] as Mock<(...args: never[]) => unknown>[];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  it("writes the body as the declared build does, leaving spaces inside strings alone", async () => {
    const controller = new AbortController();
    await Array.fromAsync(antigravityStream(ctx, request, controller.signal));
    const payload = sent[0]?.payload.toString("utf8") ?? "";
    expect(payload).toStartWith('{"project":"fixture-project","requestId":"agent/');
    expect(payload).toContain(
      '"request":{"contents":[{"role":"user","parts":[{"text":"one, two"}]}],"sessionId":"-3750763034362895579"},"model":"gemini-4-carbon-medium","userAgent":"antigravity","requestType":"agent"}',
    );
  });
});
