import { afterEach, describe, expect, it } from "bun:test";
import { PROVIDERS } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { composeSessionTitle } from "@/engine/session/title/generate.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const route = PROVIDERS.find(({ plugin }) => plugin.id === "antigravity")!.plugin;

const ctx: RequestContext = {
  provider: route.id,
  model: "fixture-model",
  effort: null,
  permissionMode: "default",
  sessionId: "title-stream-end-session",
  cwd: "/workspace/fixture",
};

const TITLE = { kind: "text_delta", text: '{"title":"Comet connection"}' } as const;
const STOP = { kind: "message_stop", stop_reason: "stop" } as const;

interface Reading {
  readToEnd: boolean;
  requests: number;
}

/** Answers every title request with `events`, then `after`; records whether the stream was read to its end. */
function answering(events: ProviderEvent[], after: () => Promise<ProviderEvent[]>): Reading {
  const reading: Reading = { readToEnd: false, requests: 0 };
  providers.register({
    ...route,
    translateRequest: () => ({ model: "fixture-model" }),
    startStreamAttempt: () => {
      reading.requests += 1;
      return {
        events: (async function* () {
          yield* events;
          yield* await after();
          reading.readToEnd = true;
        })(),
        abort: () => {},
      };
    },
  });
  return reading;
}

afterEach(() => {
  providers.register(route);
});

describe("session title stream end", () => {
  it("reads a finished reply to the end of its stream", async () => {
    const reading = answering([TITLE, STOP], async () => {
      await Bun.sleep(1);
      return [];
    });
    expect(await composeSessionTitle(ctx, "Fix the comet connection")).toBe("Comet connection");
    expect(reading).toEqual({ readToEnd: true, requests: 1 });
  });

  it("keeps the title when the stream fails after the reply finished", async () => {
    const reading = answering([TITLE, STOP], async () => {
      throw new Error("connection closed after the reply");
    });
    expect(await composeSessionTitle(ctx, "Fix the comet connection")).toBe("Comet connection");
    expect(reading.requests).toBe(1);
  });

  it("stops reading at an event that follows the finished reply", async () => {
    const reading = answering([TITLE, STOP], async () => [
      { kind: "stream_reset", reason: "late failure", attempt: 2 },
      { kind: "text_delta", text: '{"title":"Other"}' },
    ]);
    expect(await composeSessionTitle(ctx, "Fix the comet connection")).toBe("Comet connection");
    expect(reading).toEqual({ readToEnd: false, requests: 1 });
  });
});
