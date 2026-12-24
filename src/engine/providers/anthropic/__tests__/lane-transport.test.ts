import { describe, expect, it } from "bun:test";
import {
  currentValue,
  providerContentIdleTimeoutMs,
  providerEmitsKeepalive,
  providerUsageDetails,
  readyWebSearch,
} from "@/engine/contract/provider-fields.ts";
import type { ProviderServiceContext } from "@/engine/contract/types.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { directTransport } from "@/engine/providers/anthropic/direct-transport.ts";
import {
  dispatchToLane,
  type LaneDispatchedConfig,
  type LaneTransport,
} from "@/engine/providers/anthropic/lane-transport.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const MEMBER_KINDS = {
  fingerprint: "call",
  translateRequest: "call",
  translateResponse: "call",
  stream: "call",
  recoverableError: "call",
  createRequestRecovery: "call",
  retryBudget: "call",
  webSearch: "call",
  usageDetails: "value",
  composeMessages: "call",
  applyTrailingCacheControl: "call",
  composeForkSystem: "call",
  composeForkUserBlock: "call",
  modelAvailable: "call",
  streamEmitsKeepalive: "value",
  contentIdleTimeoutMs: "value",
} as const satisfies Record<Exclude<keyof LaneTransport, "failureText">, "call" | "value">;

type MemberName = keyof typeof MEMBER_KINDS;
const MEMBER_NAMES = Object.keys(MEMBER_KINDS) as MemberName[];

interface RecordedCall {
  transport: string;
  member: string;
  args: unknown[];
}

function recordingTransport(label: string, calls: RecordedCall[]): LaneTransport {
  const transport: Record<string, unknown> = {
    usageDetails: { sourceLabel: `${label}-source` },
    streamEmitsKeepalive: label === "first",
    contentIdleTimeoutMs: label === "first" ? 1_000 : 2_000,
  };
  for (const member of MEMBER_NAMES) {
    if (MEMBER_KINDS[member] !== "call") continue;
    transport[member] = (...args: unknown[]) => {
      calls.push({ transport: label, member, args });
      return { label: `${label}:${member}` };
    };
  }
  return transport as unknown as LaneTransport;
}

function callDispatched(dispatched: LaneDispatchedConfig, member: MemberName): unknown {
  const field = dispatched[member] as (...args: unknown[]) => unknown;
  return field("arg-1", "arg-2", "arg-3");
}

/** A lane-dispatched field read for one request, as the provider builder reads it. */
function requestField(
  dispatched: LaneDispatchedConfig,
  name: "streamEmitsKeepalive" | "contentIdleTimeoutMs",
  requestCtx: RequestContext,
): unknown {
  return (dispatched[name] as (ctx: RequestContext) => unknown)(requestCtx);
}

function labelOf(result: unknown): unknown {
  return (result as { label?: unknown }).label;
}

const ctx = { sessionId: "fixture-session" } as RequestContext;
const signal = new AbortController().signal;

describe("Anthropic lane dispatch", () => {
  it("answers every lane-dependent field from the transport in use", () => {
    const calls: RecordedCall[] = [];
    const transport = recordingTransport("first", calls);
    const dispatched = dispatchToLane(() => transport);
    expect(Object.keys(dispatched).sort()).toEqual([...MEMBER_NAMES, "webSearchReady"].sort());
    for (const member of MEMBER_NAMES) {
      const result = callDispatched(dispatched, member);
      if (MEMBER_KINDS[member] === "value") {
        expect(result).toEqual(transport[member]);
        continue;
      }
      expect(labelOf(result)).toBe(`first:${member}`);
      const arity = (dispatched[member] as (...args: unknown[]) => unknown).length;
      expect(calls.at(-1)).toEqual({
        transport: "first",
        member,
        args: ["arg-1", "arg-2", "arg-3"].slice(0, arity),
      });
    }
    expect(dispatched.webSearchReady(ctx)).toBe(true);
  });

  it("answers each field from the transport of the request it is read for", () => {
    const calls: RecordedCall[] = [];
    const first = recordingTransport("first", calls);
    const second = recordingTransport("second", calls);
    const other = { sessionId: "fixture-other-session" } as RequestContext;
    const seen: (ProviderServiceContext | null)[] = [];
    const dispatched = dispatchToLane((requestCtx) => {
      seen.push(requestCtx);
      return requestCtx === other ? second : first;
    });
    const messages: Message[] = [];
    expect(labelOf(dispatched.composeMessages({} as never, messages, other))).toBe(
      "second:composeMessages",
    );
    expect(labelOf(dispatched.composeMessages({} as never, messages, ctx))).toBe(
      "first:composeMessages",
    );
    expect(labelOf(dispatched.composeForkSystem({} as never, other))).toBe(
      "second:composeForkSystem",
    );
    expect(labelOf(dispatched.composeForkUserBlock("fixture", other))).toBe(
      "second:composeForkUserBlock",
    );
    expect(labelOf(dispatched.applyTrailingCacheControl(messages, other))).toBe(
      "second:applyTrailingCacheControl",
    );
    expect(requestField(dispatched, "streamEmitsKeepalive", other)).toBe(false);
    expect(requestField(dispatched, "streamEmitsKeepalive", ctx)).toBe(true);
    expect(requestField(dispatched, "contentIdleTimeoutMs", other)).toBe(2_000);
    expect(currentValue(dispatched.usageDetails, other)).toEqual({ sourceLabel: "second-source" });
    expect(currentValue(dispatched.usageDetails, null)).toEqual({ sourceLabel: "first-source" });
    expect(seen).toContain(null);
  });

  it("reads the transport again on every call", () => {
    const calls: RecordedCall[] = [];
    let current = recordingTransport("first", calls);
    const dispatched = dispatchToLane(() => current);
    expect(requestField(dispatched, "streamEmitsKeepalive", ctx)).toBe(true);
    current = recordingTransport("second", calls);
    for (const member of MEMBER_NAMES) {
      if (MEMBER_KINDS[member] === "call")
        expect(labelOf(callDispatched(dispatched, member))).toBe(`second:${member}`);
    }
    expect(requestField(dispatched, "streamEmitsKeepalive", ctx)).toBe(false);
    expect(requestField(dispatched, "contentIdleTimeoutMs", ctx)).toBe(2_000);
    expect(currentValue(dispatched.usageDetails, ctx)).toEqual({ sourceLabel: "second-source" });
  });

  it("treats the transport's optional members as absent when it has none", () => {
    const {
      createRequestRecovery: _recovery,
      retryBudget: _budget,
      webSearch: _search,
      applyTrailingCacheControl: _cache,
      ...required
    } = recordingTransport("first", []);
    const dispatched = dispatchToLane(() => required);
    expect(dispatched.createRequestRecovery(ctx)).toBeUndefined();
    expect(dispatched.retryBudget(ctx)).toBeUndefined();
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "fixture" }] }];
    expect(dispatched.applyTrailingCacheControl(messages, ctx)).toBe(messages);
    expect(dispatched.webSearchReady(ctx)).toBe(false);
    expect(() =>
      dispatched.webSearch({ query: "fixture", allowedDomains: [], blockedDomains: [] }, ctx),
    ).toThrow("WebSearch is not available");
  });

  it("sends, reads and judges a request with the transport that built it", () => {
    let current = recordingTransport("first", []);
    const dispatched = dispatchToLane(() => current);
    const body = dispatched.translateRequest(ctx, [], []) as Record<string, unknown>;
    current = recordingTransport("second", []);
    expect(labelOf(dispatched.stream(ctx, body, signal))).toBe("first:stream");
    expect(labelOf(dispatched.stream({ ...ctx }, body, signal))).toBe("first:stream");
    expect(labelOf(dispatched.stream(ctx, { ...body }, signal))).toBe("first:stream");
    expect(labelOf(dispatched.translateResponse([] as never, { ctx, body }))).toBe(
      "first:translateResponse",
    );
    expect(labelOf(dispatched.recoverableError(new Error("fixture"), ctx, 1))).toBe(
      "first:recoverableError",
    );
    expect(labelOf(dispatched.stream({ ...ctx }, { ...body }, signal))).toBe("second:stream");
    const rebuilt = dispatched.translateRequest(ctx, [], []);
    expect(labelOf(rebuilt)).toBe("second:translateRequest");
    expect(labelOf(dispatched.stream(ctx, rebuilt, signal))).toBe("second:stream");
  });

  it("keeps a body its recovery prepared with the transport that built it", () => {
    const first: LaneTransport = {
      ...recordingTransport("first", []),
      createRequestRecovery: () => ({
        prepare: (body) => ({ ...(body as object), prepared: true }),
        recover: () => null,
      }),
    };
    let current = first;
    const dispatched = dispatchToLane(() => current);
    const recovery = dispatched.createRequestRecovery(ctx);
    const body = dispatched.translateRequest(ctx, [], []);
    current = recordingTransport("second", []);
    const prepared = recovery?.prepare(body);
    expect(prepared).toEqual({ label: "first:translateRequest", prepared: true });
    expect(labelOf(dispatched.stream({ ...ctx }, prepared, signal))).toBe("first:stream");
  });

  it("serves the Anthropic config from the direct transport", () => {
    expect(providerEmitsKeepalive(config, ctx)).toBe(directTransport.streamEmitsKeepalive);
    expect(providerContentIdleTimeoutMs(config, ctx)).toBe(directTransport.contentIdleTimeoutMs);
    expect(providerUsageDetails(config, ctx)).toEqual(directTransport.usageDetails);
    expect(providerUsageDetails(config, null)).toEqual(directTransport.usageDetails);
    expect(readyWebSearch(config, ctx)).toBe(config.webSearch);
    expect(config.modelAvailable?.("claude-opus-5-5", ctx)).toBe(true);
  });
});
