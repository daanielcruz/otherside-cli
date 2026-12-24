import { afterEach, describe, expect, test } from "bun:test";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { takeMetaMessages, waitForMetaMessages } from "@/engine/queue/meta-messages.ts";
import { beginMainModelRequest } from "@/engine/session/usage/model-request.ts";
import {
  _resetHookEntryProviderForTests,
  registerHookEntryProvider,
} from "@/kernel/hooks/handler.ts";
import { payloadFor } from "@/kernel/hooks/payload.ts";
import { registerHookSessionContext } from "@/kernel/hooks/session-context.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { authorizeModelSwitch, modelSwitchContext, startModelSwitchSubscriber } from "../index.ts";

const from = { provider: "openai" as const, model: "fictional-a" };
const to = { provider: "openai" as const, model: "fictional-b" };
const context = {
  ...modelSwitchContext(from, to, "command", "fictional-alias"),
  sessionId: "fictional-session",
  cwd: "/fictional/project",
};

afterEach(_resetHookEntryProviderForTests);

describe("model switch hooks", () => {
  test("startup usage estimates do not warm a fresh session", () => {
    const stop = registerHookSessionContext(() => ({ sessionId: "fictional-fresh-request" }));
    try {
      dispatch({
        type: "usage/setMainLastContext",
        value: {
          inputTokens: 13000,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
      });
      const fresh = modelSwitchContext(from, to, "command", null);
      expect(fresh.context_tokens).toBe(0);
      expect(fresh.prompt_cache_warm).toBe(false);
      expect(fresh.cache_ttl).toBeUndefined();
    } finally {
      stop();
    }
  });
  test.each([
    "5m",
    "1h",
  ] as const)("uses actual %s request cache duration and reported usage", (ttl) => {
    const id = `fictional-request-${ttl}`;
    const stop = registerHookSessionContext(() => ({ sessionId: id }));
    try {
      const record = beginMainModelRequest(id, {
        messages: [{ content: [{ cache_control: { type: "ephemeral", ttl } }] }],
      });
      record({ inputTokens: 40, cacheReadInputTokens: 100, cacheCreationInputTokens: 20 });
      record({ outputTokens: 10 });
      const warm = modelSwitchContext(from, to, "picker", null);
      expect(warm.context_tokens).toBe(170);
      expect(warm.prompt_cache_warm).toBe(true);
      expect(warm.cache_ttl).toBe(ttl);
      beginMainModelRequest(
        id,
        { cache_control: { type: "ephemeral", ttl } },
        Date.now() - 3600001,
      )({ contextTokens: 81 });
      const expired = modelSwitchContext(from, to, "picker", null);
      expect(expired.context_tokens).toBe(81);
      expect(expired.prompt_cache_warm).toBe(false);
    } finally {
      stop();
    }
  });
  test("uncached request has no invented TTL", () => {
    const stop = registerHookSessionContext(() => ({ sessionId: "fictional-uncached" }));
    try {
      beginMainModelRequest("fictional-uncached", { model: "fictional" })({ contextTokens: 200 });
      const result = modelSwitchContext(from, to, "picker", null);
      expect(result.cache_ttl).toBeUndefined();
      expect(result.prompt_cache_warm).toBe(false);
      expect(result.context_tokens).toBe(200);
    } finally {
      stop();
    }
  });
  test("canonical destination matches even when the payload keeps a dated deployment ID", async () => {
    registerHookEntryProvider((event) =>
      event === "preModelSwitch" ? [{ matcher: "claude-sonnet-4-5", command: "exit 2" }] : [],
    );
    expect(
      await authorizeModelSwitch({
        ...context,
        to_model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0[1m]",
      }),
    ).toBe("Model switch blocked by a hook");
  });
  test.each([
    "preModelSwitch",
    "postModelSwitch",
  ] as const)("serializes %s payload fields without stringifying numbers", (kind) => {
    expect(payloadFor({ kind, ctx: context })).toEqual({
      hook_event_name: kind === "preModelSwitch" ? "PreModelSwitch" : "PostModelSwitch",
      session_id: "fictional-session",
      cwd: "/fictional/project",
      from_model: "fictional-a",
      to_model: "fictional-b",
      requested_model: "fictional-alias",
      source: "command",
      context_tokens: context.context_tokens,
      prompt_cache_warm: context.prompt_cache_warm,
      estimated_cache_write_usd: context.estimated_cache_write_usd,
      pricing: context.pricing,
    });
  });
  test("no configured guard preserves the synchronous route", () => {
    expect(authorizeModelSwitch(context)).toBeUndefined();
  });
  test("a blocking pre-switch verdict prevents approval", async () => {
    registerHookEntryProvider((event) =>
      event === "preModelSwitch"
        ? [
            {
              matcher: "fictional-b",
              command: `printf '%s' '{"decision":"block","reason":"Fictional stop"}'`,
            },
          ]
        : [],
    );
    expect(await authorizeModelSwitch(context)).toBe("Fictional stop");
  });
  test("pre-switch matchers use the destination and allow an unrelated route", async () => {
    registerHookEntryProvider((event) =>
      event === "preModelSwitch" ? [{ matcher: "fictional-c", command: "exit 2" }] : [],
    );
    expect(await authorizeModelSwitch(context)).toBeUndefined();
  });
  test("a completed broker route runs post-switch once and preserves its source", async () => {
    const seen: string[] = [];
    registerHookEntryProvider((event) => {
      if (event === "postModelSwitch") seen.push(event);
      return event === "postModelSwitch"
        ? [
            {
              matcher: "fictional-b",
              command: `printf '%s' '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"Fictional note"}}'`,
            },
          ]
        : [];
    });
    const broker = new Broker(
      {
        ...from,
        effort: null,
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      },
      {
        findModel: (route) => route,
        effortLevelsForModel: () => [],
        defaultEffortForModel: () => null,
        defaultModelForProvider: () => "fictional-a",
      },
    );
    const stop = startModelSwitchSubscriber(broker);
    const sources: string[] = [];
    const stopSources = broker.subscribeRoute((_next, source) => sources.push(source));
    try {
      broker.dispatch({
        kind: "set_route",
        route: to,
        source: "picker",
        requestedModel: "fictional-b",
      });
      await waitForMetaMessages(getActiveSessionId() ?? "");
      expect(seen).toEqual(["postModelSwitch"]);
      expect(sources).toEqual(["picker"]);
      expect(takeMetaMessages(getActiveSessionId() ?? "")).toContain("Fictional note");
      broker.dispatch({ kind: "set_route", route: to });
      expect(seen).toHaveLength(1);
    } finally {
      stopSources();
      stop();
      broker.release();
    }
  });
});
