import { describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { config } from "@/engine/providers/codex/config.ts";
import { translateResponseCodex } from "@/engine/providers/codex/stream.ts";
import type { CodexSessionState } from "@/engine/providers/codex/transport/state.ts";
import { buildWsFrameRouter } from "@/engine/providers/codex/transport/ws-router.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { classifyError } from "@/engine/transport/_infra/classify/error-classifier.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const MESSAGE =
  "This organization cannot be used for Codex usage because it is enrolled in the monthly API Credits benefit with ChatGPT subscriptions. To enable Codex usage, an Organization Owner must cancel the benefit on https://platform.openai.com/settings/organization/billing/overview.";

const ERROR = {
  type: "invalid_request_error",
  code: "codex_byok_restricted_by_api_credit_promo",
  message: MESSAGE,
};

const CTX = {
  provider: "codex",
  model: "gpt-6.2-astra",
  effort: null,
  permissionMode: "default",
  sessionId: "00000000-0000-4000-8000-00000000f300",
  cwd: "/tmp",
} as RequestContext;

/** The failure the stream translator raises for a WebSocket error frame. */
async function webSocketFailure(): Promise<unknown> {
  const queue: Uint8Array[] = [];
  const route = buildWsFrameRouter({
    queue,
    drain: () => {},
    setSawTerminal: () => {},
    setClosed: () => {},
    session: {} as CodexSessionState,
    prewarmIds: new Set(),
  });
  route(Buffer.from(JSON.stringify({ type: "error", status: 400, error: ERROR })));
  async function* frames(): AsyncIterable<Uint8Array> {
    yield* queue;
  }
  try {
    for await (const _ of translateResponseCodex(frames())) {
    }
  } catch (error) {
    return error;
  }
  throw new Error("the error frame did not fail the stream");
}

function httpFailure(): ProviderHttpError {
  return new ProviderHttpError({
    provider: "codex",
    status: 400,
    body: JSON.stringify({ error: ERROR }),
  });
}

describe("Codex organization refused by its API Credits benefit", () => {
  it.each([
    ["HTTP", async () => httpFailure()],
    ["WebSocket", webSocketFailure],
  ])("fails over %s without a retry and shows the server's message whole", async (_, failure) => {
    const decision = config.recoverableError?.(await failure(), CTX, 1);
    expect(decision).toMatchObject({ kind: "fail", failure: "rejected", message: MESSAGE });
    expect(decision?.kind === "fail" ? decision.userMessage : "").toContain(MESSAGE);
  });

  it("is not an authentication failure, so no new sign-in is asked for", async () => {
    const err = httpFailure();
    const meta = classifyError({
      err,
      decision: classifyProviderError(err, { attempt: 1, provider: "codex" }),
      provider: "codex",
      model: "gpt-6.2-astra",
      attempt: 1,
      source: "stream-retry",
    });
    expect(meta.errorClass).not.toBe("auth");
    expect(meta.providerContext?.failure).toBe("rejected");
    expect(`${meta.title} ${meta.summary}`).not.toMatch(/sign in|login|expired/i);
  });
});
