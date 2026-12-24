import { expect, it } from "bun:test";
import { consumeForkStream } from "@/engine/background/subagents/fork/stream-consumer.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { ProviderHttpError, RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const meta: ErrorMeta = {
  source: "stream-retry",
  errorClass: "api-retryable-exhausted",
  modal: false,
  retryable: false,
  title: "Request failed",
  summary: "fixture unavailable",
  rawDetail: "fixture unavailable",
  actions: [],
  providerContext: { provider: "anthropic", model: "fixture-model", status: 503, attempt: 10 },
};

it("lets the fork recover a thrown Codex context refusal without recording a terminal error", async () => {
  const ctx = { provider: "codex", model: "gpt-6.2-astra" } as RequestContext;
  const error = "Your input exceeds the context window of this model.";
  const refusal = new ProviderHttpError({
    provider: ctx.provider,
    status: 400,
    body: JSON.stringify({ error: { code: "context_length_exceeded", message: error } }),
  });
  const stream = async function* (): AsyncGenerator<ProviderEvent> {
    yield { kind: "message_start" };
    throw refusal;
  };
  const records: SessionRecord[] = [];
  const outcome = await consumeForkStream({
    stream: stream(),
    ctx,
    forkId: "fixture",
    parentRef: {},
    emit: () => {},
    finish: async (_event, result) => result,
    appendSidechainRecord: (record) => records.push(record),
  });
  expect(outcome).toMatchObject({ kind: "context_full" });
  expect(records).toEqual([]);
});

for (const path of ["throw", "event", "quota"] as const) {
  it(`keeps structured request failure metadata on the fork ${path} result`, async () => {
    const stream = async function* (): AsyncGenerator<ProviderEvent> {
      yield { kind: "message_start" };
      if (path === "throw")
        throw new RequestRetryExhaustedError(
          "fixture unavailable",
          meta,
          new Error("fixture failure"),
        );
      if (path === "event") yield { kind: "error", error: "fixture unavailable", meta };
      else
        yield {
          kind: "quota_exhausted",
          provider: "anthropic",
          model: "fixture-model",
          resetEpochMs: null,
          message: "fixture unavailable",
          reason: "rate_limited",
          meta,
        };
    };
    const records: SessionRecord[] = [];
    const outcome = await consumeForkStream({
      stream: stream(),
      ctx: { provider: "anthropic", model: "fixture-model" } as RequestContext,
      forkId: "fixture-fork",
      parentRef: {},
      emit: () => {},
      finish: async (_event, result) => result,
      appendSidechainRecord: (record) => records.push(record),
    });
    expect(outcome).toMatchObject({
      kind: "finished",
      result: { isError: true, requestError: { message: "fixture unavailable", meta } },
    });
    if (path === "throw") {
      expect(records).toMatchObject([{ type: "api_error" }]);
      expect(JSON.stringify(sessionRecordsToMessages(records))).not.toContain(
        "fixture unavailable",
      );
    }
  });
}
