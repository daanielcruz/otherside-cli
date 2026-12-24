import { spyOn } from "bun:test";
import type { Provider } from "@/engine/contract/types.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import * as providers from "@/engine/providers/registry.ts";
import { setProviderQuotaObservation } from "@/engine/session/usage/limits.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** The reset instant a `quota-reset` prompt's provider reports. */
export const FIXTURE_QUOTA_RESET_EPOCH_MS = Date.parse("2099-01-01T00:00:00.000Z");

const QUOTA_BODY = JSON.stringify({
  error: { message: "You exceeded your current quota.", type: "insufficient_quota" },
});

const wrapped = new WeakSet<Provider>();
const prompts = new WeakMap<object, string>();
const throttled = new WeakSet<object>();

function lastQuotaPrompt(messages: Message[]): string {
  return (
    messages
      .filter((message) => message.role === "user")
      .flatMap((message) => message.content)
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .findLast((text) => /^(quota|throttle)/.test(text)) ?? ""
  );
}

function quotaFailure(provider: string, prompt: string): ProviderHttpError | null {
  if (prompt === "quota" || prompt === "quota-reset")
    return new ProviderHttpError({
      provider,
      status: 429,
      body: QUOTA_BODY,
      quotaExhausted: true,
      quotaResetEpochMs: prompt === "quota-reset" ? FIXTURE_QUOTA_RESET_EPOCH_MS : null,
    });
  if (prompt === "throttle-spent")
    return new ProviderHttpError({
      provider,
      status: 429,
      body: QUOTA_BODY,
      quotaExhausted: false,
    });
  return null;
}

function withQuotaPrompts(provider: Provider): Provider {
  if (wrapped.has(provider)) return provider;
  const next: Provider = {
    ...provider,
    translateRequest: (ctx, messages, tools) => {
      prompts.set(ctx, lastQuotaPrompt(messages));
      return provider.translateRequest(ctx, messages, tools);
    },
    startStreamAttempt: (ctx, body) => {
      const prompt = prompts.get(ctx) ?? "";
      const failure = quotaFailure(ctx.provider, prompt);
      if (failure)
        return {
          abort: () => {},
          events: (async function* () {
            yield* [];
            throw failure;
          })(),
        };
      if (prompt === "throttle" && !throttled.has(ctx)) {
        throttled.add(ctx);
        return {
          abort: () => {},
          events: (async function* () {
            yield* [];
            throw new ProviderHttpError({
              provider: ctx.provider,
              status: 429,
              body: JSON.stringify({
                error: { message: "Rate limit reached.", type: "rate_limit" },
              }),
              retryAfterHeader: "0",
              quotaExhausted: false,
            });
          })(),
        };
      }
      return provider.startStreamAttempt(ctx, body);
    },
  };
  wrapped.add(next);
  return next;
}

const register = providers.register;
spyOn(providers, "register").mockImplementation((provider) => register(withQuotaPrompts(provider)));

process.on("message", (message: unknown) => {
  if (!isRecord(message) || message.kind !== "quota-fixture") return;
  if (!isProviderId(message.provider)) return;
  setProviderQuotaObservation(message.provider, {
    warning: null,
    routing: {
      trackingStatus: "tracked",
      balanceStatus: message.exhausted === true ? "exhausted" : "available",
      ...(typeof message.resetsAtEpochMs === "number"
        ? { resetsAtEpochMs: message.resetsAtEpochMs }
        : {}),
    },
  });
  process.send?.({ kind: "provider-request", operation: `quota-${message.provider}` });
});
