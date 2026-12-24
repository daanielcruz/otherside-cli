import { afterEach, expect, it, spyOn } from "bun:test";
import { buildProvider } from "@/engine/contract/build.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { Session } from "@/engine/session/record/state.ts";
import { streamWithRetry } from "@/engine/transport/retry.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { retryProgressRows } from "@/ui/chrome/string-view-progress.ts";

const savedOverride = process.env.OTHERSIDE_MAX_RETRIES;
afterEach(() => {
  if (savedOverride === undefined) delete process.env.OTHERSIDE_MAX_RETRIES;
  else process.env.OTHERSIDE_MAX_RETRIES = savedOverride;
});

for (const attempt of [1, 2, 3]) {
  it(`publishes retry ${attempt} immediately and selects its headline`, async () => {
    const states: unknown[] = [];
    const state = {
      provider: "anthropic",
      model: "fixture",
      effort: "high",
      permissionMode: "default",
      fastMode: false,
      multiProvider: false,
    } as const;
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        {
          session: new Session("retry-banner", "/fixture"),
          broker: { read: () => state, dispatch: () => {} },
          turnState: state,
        },
        {
          dispatch: (action) => {
            if (action.type === "view/setRetryStatus") states.push(action.status);
          },
        },
      ),
    );
    await observer.retry_status?.({
      kind: "retry_status",
      attempt,
      maxAttempts: 11,
      delayMs: 2100,
      reason: "fixture unavailable",
      status: 500,
      message: "fixture unavailable",
    });
    expect(states.at(-1)).toMatchObject({ attempt, maxAttempts: 11 });
    const rows = retryProgressRows(
      {
        attempt,
        maxAttempts: 11,
        delayMs: 2100,
        startedAt: 0,
        reason: "fixture unavailable",
        status: 500,
        message: "fixture unavailable",
      },
      110,
      0,
    ).map(stripAnsi);
    expect(rows.join("\n")).toContain(
      `${attempt < 3 ? "API error" : "500 fixture unavailable"} · Retrying in 3s · attempt ${attempt}/10`,
    );
    expect(rows.filter(Boolean)).toHaveLength(1);
  });
}
it("shows detail on the last retry of a shorter budget", () => {
  const rows = retryProgressRows(
    {
      attempt: 1,
      maxAttempts: 2,
      delayMs: 500,
      startedAt: 0,
      reason: "refused",
      status: 529,
      message: "fixture overloaded",
    },
    110,
    0,
  ).map(stripAnsi);
  expect(rows.join("\n")).toContain("529 fixture overloaded · Retrying in 1s · attempt 1/1");
});

for (const override of [undefined, "3"]) {
  it(`keeps the foreground request's attempt budget despite elapsed time${override ? " with an explicit override" : ""}`, async () => {
    if (override) process.env.OTHERSIDE_MAX_RETRIES = override;
    else delete process.env.OTHERSIDE_MAX_RETRIES;
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let calls = 0;
    const provider = {
      ...buildProvider(config),
      startStreamAttempt: () => {
        calls += 1;
        now += 200_000;
        return {
          events: (async function* (): AsyncGenerator<ProviderEvent> {
            yield { kind: "message_start" };
            throw new ProviderHttpError({
              provider: "anthropic",
              status: 500,
              body: '{"error":{"type":"api_error","message":"fixture unavailable"}}',
            });
          })(),
          abort: () => {},
        };
      },
      recoverableError: () => ({ kind: "retry" as const, delayMs: 0 }),
    };
    try {
      let failure: unknown;
      try {
        for await (const _ of streamWithRetry(
          { provider: "anthropic", model: "fixture" } as RequestContext,
          provider,
          {},
        )) {
        }
      } catch (err) {
        failure = err;
      }
      expect(calls).toBe(override ? 3 : 11);
      expect(failure).toMatchObject({
        meta: { providerContext: { status: 500, attempt: override ? 3 : 11 } },
      });
    } finally {
      clock.mockRestore();
    }
  });
}
