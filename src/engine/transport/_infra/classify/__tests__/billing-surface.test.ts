import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { classifyError } from "@/engine/transport/_infra/classify/error-classifier.ts";
import type { StreamRunner } from "@/engine/transport/_infra/classify/retry.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// Wire shape captured from the service: a 400 whose message names the credit
// balance, with no retry and no reset window.
const CREDIT_REFUSAL_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "invalid_request_error",
    message:
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
  },
});

function creditRefusal(): ProviderHttpError {
  return new ProviderHttpError({
    provider: "anthropic",
    status: 400,
    body: CREDIT_REFUSAL_BODY,
    shouldRetryHeader: "false",
  });
}

describe("a credit refusal", () => {
  it("classifies as a billing failure no window resets", () => {
    const decision = classifyProviderError(creditRefusal(), {
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
    expect(decision).toMatchObject({
      kind: "fail",
      quotaExhausted: true,
      failure: "billing",
    });
  });

  it("surfaces an honest billing panel, not a wait-for-reset quota chooser", () => {
    const err = creditRefusal();
    const decision = classifyProviderError(err, {
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
    if (decision.kind !== "fail") throw new Error("expected a terminal decision");
    const meta = classifyError({
      err,
      decision,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      attempt: 1,
      source: "stream-retry",
    });
    expect(meta.title).toBe("Credit balance too low");
    expect(meta.summary.toLowerCase()).not.toContain("reset");
    expect(meta.retryable).toBe(false);
    expect(meta.actions.map((action) => action.id)).toEqual(["switch-model", "cancel"]);
  });
});

describe("a credit refusal surfacing through a guided fail decision", () => {
  it("keeps the billing panel when provider guidance rewrites the message", async () => {
    // The provider's recoverableError wraps the refusal with its own user
    // message; the quota meaning must survive that rewrite.
    const err = creditRefusal();
    const provider: StreamRunner = {
      startStreamAttempt: () => ({
        // biome-ignore lint/correctness/useYield: throws before any yield
        events: (async function* (): AsyncIterable<ProviderEvent> {
          throw err;
        })(),
        abort: () => {},
      }),
      recoverableError: () => ({
        kind: "fail" as const,
        reason: "quota_exhausted",
        failure: "billing" as const,
        userMessage:
          "quota exhausted (anthropic/claude-haiku-5-5): Your credit balance is too low.",
        status: 400,
        quotaExhausted: true,
        quotaResetEpochMs: null,
      }),
    };
    const ctx = {
      provider: "anthropic",
      model: "claude-haiku-5-5",
    } as unknown as RequestContext;
    const events: ProviderEvent[] = [];
    for await (const ev of streamWithRetry(ctx, provider, () => ({}))) events.push(ev);
    const quota = events.find(
      (ev): ev is Extract<ProviderEvent, { kind: "quota_exhausted" }> =>
        ev.kind === "quota_exhausted",
    );
    if (!quota) throw new Error("expected a quota_exhausted event");
    expect(quota.reason).toBe("quota");
    expect(quota.meta?.title).toBe("Credit balance too low");
    expect(quota.meta?.actions.map((action) => action.id)).toEqual(["switch-model", "cancel"]);
  });
});
