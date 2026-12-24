import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as providers from "@/engine/providers/registry.ts";
import {
  lineToRecords,
  SessionChain,
  type SessionRecord,
  serializeRecord,
} from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import {
  assembleProviderTurn,
  clearSessionOpening,
  sanitizeMessages,
} from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { sessionAvailability } from "../current.ts";
import { announceAvailability, availabilityNoticeRecord } from "../delivery.ts";

const HARBOR_TOOL = "mcp__harbor__beacon_status";
const ROUTES: { provider: ProviderId; model: string }[] = [
  { provider: "anthropic", model: "claude-opus-5-5" },
  { provider: "anthropic", model: "claude-opus-4-6" },
  { provider: "zai", model: "glm-5.3" },
  { provider: "kimi", model: "kimi-k2.6" },
  { provider: "deepseek", model: "deepseek-v4-pro" },
  { provider: "minimax", model: "MiniMax-M2.7" },
  { provider: "codex", model: "gpt-6.1-terra" },
  { provider: "xai", model: "grok-4.6" },
  { provider: "antigravity", model: "gemini-4-carbon" },
  { provider: "openai", model: "gpt-5.5" },
];

beforeAll(() => {
  registerAllBuiltins();
});

afterEach(() => {
  clearSessionOpening("availability-wire-stability");
  tools.unregister(HARBOR_TOOL);
});

function context(route: { provider: ProviderId; model: string }): RequestContext {
  return {
    ...route,
    effort: null,
    permissionMode: "default",
    sessionId: "availability-wire-stability",
    cwd: "/workspace/fixture",
  };
}

function registerHarborTool(): void {
  tools.register({
    schema: {
      name: HARBOR_TOOL,
      description: "Reports a fictional harbor beacon.",
      inputSchema: { type: "object", properties: {} },
    },
    run: async (call) => ({ tool_use_id: call.id, content: "steady" }),
  });
}

/** One round as the turn loop runs it: the notice joins the end, then the request is built. */
function request(ctx: RequestContext, messages: Message[]): Record<string, unknown> {
  const provider = providers.get(ctx.provider);
  const declared = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config: DEFAULT_CONFIG,
    currentDate: "2026-01-01",
  }).tools.map((tool) => tool.name);
  announceAvailability(messages, sessionAvailability(ctx, declared));
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages,
    injections: makeQueue(),
    config: DEFAULT_CONFIG,
    currentDate: "2026-01-01",
  });
  return withoutBreakpoints(
    sentBody(ctx, provider.translateRequest(ctx, turn.messages, turn.tools)),
  ) as Record<string, unknown>;
}

function sentBody(ctx: RequestContext, body: unknown): unknown {
  const record = body as Record<string, unknown>;
  return ctx.provider === "openai" ? record.chat : body;
}

/**
 * What a later request may legitimately change in an earlier one: the trailing
 * cache breakpoint moves to the newest message, a system turn that loses that
 * breakpoint is written as plain text instead of one text block, and a request
 * carries its own identity labels.
 */
function withoutBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control" && key !== "labels")
      .map(([key, entry]) => [
        key,
        key === "content" && typeof entry === "string"
          ? [{ text: entry, type: "text" }]
          : withoutBreakpoints(entry),
      ]),
  );
}

const CONVERSATION_KEYS = ["messages", "input", "contents"] as const;

function conversationKey(body: Record<string, unknown>): (typeof CONVERSATION_KEYS)[number] {
  const key = CONVERSATION_KEYS.find((candidate) => Array.isArray(body[candidate]));
  if (key === undefined) throw new Error(`no conversation in ${Object.keys(body).join(",")}`);
  return key;
}

function split(body: Record<string, unknown>): { conversation: unknown[]; rest: unknown } {
  const key = conversationKey(body);
  const { [key]: conversation, ...rest } = body;
  return { conversation: conversation as unknown[], rest };
}

function nextRound(messages: Message[], reply: string, input: string): void {
  messages.push({ role: "assistant", content: [{ type: "text", text: reply }] });
  messages.push({ role: "user", content: [{ type: "text", text: input }] });
}

describe.each(ROUTES)("availability on the $provider wire ($model)", (route) => {
  test("an unchanged catalog sends the previous request plus only the new messages", () => {
    const ctx = context(route);
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
    const first = split(request(ctx, messages));
    nextRound(messages, "Mapped the north side.", "Now the south side.");
    const second = split(request(ctx, messages));

    expect(second.rest).toEqual(first.rest);
    expect(second.conversation.slice(0, first.conversation.length)).toEqual(first.conversation);
    expect(second.conversation.length).toBeGreaterThan(first.conversation.length);
    expect(JSON.stringify(second.conversation.slice(first.conversation.length))).not.toContain(
      "deferred tools",
    );
  });

  test("a tool that appears is one notice at the end and the start never moves", () => {
    const ctx = context(route);
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
    const first = split(request(ctx, messages));
    expect(JSON.stringify(first.conversation)).toContain("deferred tools are now available");
    expect(JSON.stringify(first.rest)).not.toContain("deferred tools are now available");

    registerHarborTool();
    nextRound(messages, "Mapped the north side.", "Now the south side.");
    const second = split(request(ctx, messages));

    expect(second.rest).toEqual(first.rest);
    expect(second.conversation.slice(0, first.conversation.length)).toEqual(first.conversation);
    const added = JSON.stringify(second.conversation.slice(first.conversation.length));
    expect(added.split(HARBOR_TOOL)).toHaveLength(2);
    expect(added.lastIndexOf(HARBOR_TOOL)).toBeGreaterThan(added.indexOf("Now the south side."));
  });

  test("a tool that leaves is announced removed at the end", () => {
    const ctx = context(route);
    registerHarborTool();
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
    const first = split(request(ctx, messages));
    tools.unregister(HARBOR_TOOL);
    nextRound(messages, "Mapped the north side.", "Now the south side.");
    const second = split(request(ctx, messages));

    expect(second.conversation.slice(0, first.conversation.length)).toEqual(first.conversation);
    expect(JSON.stringify(second.conversation.slice(first.conversation.length))).toContain(
      "no longer available (their MCP server disconnected)",
    );
  });
});

/** Every block a body sends, in order, with where each message starts. */
function sentBlocks(body: Record<string, unknown>): string[] {
  const blocks: string[] = [];
  for (const message of split(body).conversation as { role: string; content: unknown[] }[]) {
    blocks.push(`<${message.role}>`);
    for (const block of message.content) blocks.push(JSON.stringify(block));
  }
  return blocks;
}

/** True when `later` sends every block `earlier` sent, in the same places, before anything new. */
function extendsRequest(earlier: string[], later: string[]): boolean {
  return earlier.every((block, index) => later[index] === block);
}

describe("notices on a model that reads them as system messages", () => {
  const route = { provider: "anthropic", model: "claude-opus-5-5" } as const;
  const wrappedRoute = { provider: "anthropic", model: "claude-sonnet-4-6" } as const;
  const LATE_TOOL = "mcp__harbor__tide_table";

  afterEach(() => {
    tools.unregister(LATE_TOOL);
  });

  function registerLateTool(): void {
    tools.register({
      schema: {
        name: LATE_TOOL,
        description: "Reads a fictional tide table.",
        inputSchema: { type: "object", properties: {} },
      },
      run: async (call) => ({ tool_use_id: call.id, content: "high" }),
    });
  }

  test.each([
    route,
    wrappedRoute,
  ])("a retry after another change adds a block and leaves the sent one as it was ($model)", (target) => {
    const ctx = context(target);
    const messages: Message[] = [
      { role: "user", id: "s1", content: [{ type: "text", text: "Map it." }] },
    ];
    request(ctx, messages);
    messages.push({ role: "assistant", content: [{ type: "text", text: "Mapped." }] });
    registerHarborTool();
    messages.push({ role: "user", id: "s2", content: [{ type: "text", text: "Again." }] });
    const sent = sentBlocks(request(ctx, messages));
    registerLateTool();
    const retried = sentBlocks(request(ctx, messages));
    expect(extendsRequest(sent, retried)).toBe(true);
    expect(retried.length).toBeGreaterThan(sent.length);
  });

  test.each([
    route,
    wrappedRoute,
  ])("a first round retried after a change leaves the opening system text as it was ($model)", (target) => {
    const ctx = context(target);
    const messages: Message[] = [
      { role: "user", id: "s1", content: [{ type: "text", text: "Map it." }] },
    ];
    const sent = sentBlocks(request(ctx, messages));
    registerLateTool();
    const retried = sentBlocks(request(ctx, messages));
    expect(extendsRequest(sent, retried)).toBe(true);
    expect(retried.length).toBeGreaterThan(sent.length);
  });

  test("an interruption before any reply folds the notice back into the user turn where it stood", () => {
    const ctx = context(route);
    const messages: Message[] = [
      { role: "user", id: "s1", content: [{ type: "text", text: "Map it." }] },
    ];
    request(ctx, messages);
    messages.push({ role: "assistant", content: [{ type: "text", text: "Mapped." }] });
    registerHarborTool();
    messages.push({ role: "user", id: "s2", content: [{ type: "text", text: "Again." }] });
    request(ctx, messages);
    messages.push({
      role: "user",
      content: [{ type: "text", text: "[Request interrupted by user]" }],
    });
    messages.push({ role: "user", id: "s3", content: [{ type: "text", text: "Go on." }] });
    const body = request(ctx, messages);
    const last = (split(body).conversation as { role: string; content: { text?: string }[] }[]).at(
      -1,
    );
    expect(last?.role).toBe("user");
    expect(last?.content.map((block) => block.text?.split("\n")[0])).toEqual([
      "Again.",
      "<system-reminder>",
      "[Request interrupted by user]",
      "Go on.",
    ]);
  });
});

describe("availability across a route switch", () => {
  type Route = { provider: ProviderId; model: string };
  const SWITCHES: { from: Route; to: Route }[] = [
    {
      from: { provider: "zai", model: "glm-5.3" },
      to: { provider: "anthropic", model: "claude-opus-5-5" },
    },
    {
      from: { provider: "anthropic", model: "claude-opus-5-5" },
      to: { provider: "zai", model: "glm-5.3" },
    },
  ];

  test.each(SWITCHES)("a switch from $from.provider to $to.provider takes no declared tool away", ({
    from,
    to,
  }) => {
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
    request(context(from), messages);
    nextRound(messages, "Mapped the north side.", "Now the south side.");
    const before = messages.length;
    const body = request(context(to), messages);
    const told = JSON.stringify(messages.slice(before - 1));
    expect(told).not.toContain("no longer");
    expect(told).not.toContain("Do not call them");
    const declared = (body.tools as { name?: string }[] | undefined) ?? [];
    expect(declared.map((tool) => tool.name)).toContain("Read");
  });
});

describe("tools on the wire", () => {
  test("only the provider that loads deferred schemas marks any; the others hear of them in text", () => {
    for (const route of ROUTES) {
      const ctx = context(route);
      const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
      const body = request(ctx, messages);
      const deferring = JSON.stringify(body).includes('"defer_loading":true');
      expect({ route, deferring }).toEqual({ route, deferring: route.provider === "anthropic" });
      expect(JSON.stringify(split(body).conversation)).toContain("WebFetch");
    }
  });
});

describe("availability across a restart", () => {
  const stamp = { sessionId: "availability-resume", cwd: "/workspace/fixture", version: "test" };

  function persisted(records: SessionRecord[]): SessionRecord[] {
    const chain = new SessionChain();
    return records.flatMap((record) => lineToRecords(serializeRecord(record, chain, stamp)));
  }

  function liveConversation(): { messages: Message[]; records: SessionRecord[] } {
    const ctx = context({ provider: "codex", model: "gpt-6.1-terra" });
    const declared = ["ToolSearch"];
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Map it." }] }];
    const records: SessionRecord[] = [
      { type: "user_message", ts: "2026-01-01T00:00:00.000Z", content: "Map it." },
    ];
    const first = announceAvailability(messages, sessionAvailability(ctx, declared));
    if (first !== null) records.push(availabilityNoticeRecord(first));
    messages.push({ role: "assistant", content: [{ type: "text", text: "Mapped." }] });
    records.push({ type: "assistant_message", ts: "2026-01-01T00:00:01.000Z", content: "Mapped." });
    messages.push({ role: "user", content: [{ type: "text", text: "Again." }] });
    records.push({ type: "user_message", ts: "2026-01-01T00:00:02.000Z", content: "Again." });
    registerHarborTool();
    const second = announceAvailability(messages, sessionAvailability(ctx, declared));
    if (second !== null) records.push(availabilityNoticeRecord(second));
    return { messages, records };
  }

  test("a resumed conversation holds the notices where the live one had them", () => {
    const { messages, records } = liveConversation();
    expect(sanitizeMessages(sessionRecordsToMessages(persisted(records)))).toEqual(
      sanitizeMessages(messages),
    );
  });

  test("a resumed conversation announces nothing it was already told", () => {
    const { records } = liveConversation();
    const resumed = sanitizeMessages(sessionRecordsToMessages(persisted(records)));
    const ctx = context({ provider: "codex", model: "gpt-6.1-terra" });
    expect(announceAvailability(resumed, sessionAvailability(ctx, ["ToolSearch"]))).toBeNull();
  });

  test("a session saved before notices existed hears the full set on its next round", () => {
    const resumed = sessionRecordsToMessages(
      persisted([
        { type: "user_message", ts: "2026-01-01T00:00:00.000Z", content: "Map it." },
        { type: "assistant_message", ts: "2026-01-01T00:00:01.000Z", content: "Mapped." },
      ]),
    );
    const ctx = context({ provider: "codex", model: "gpt-6.1-terra" });
    const notice = announceAvailability(resumed, sessionAvailability(ctx, ["ToolSearch"]));
    expect(notice?.builtinTools?.added).toContain("WebFetch");
    expect(resumed.at(-1)?.role).toBe("user");
  });

  test("after a compaction the next round announces the current set again", () => {
    const { records } = liveConversation();
    const compacted = sessionRecordsToMessages(
      persisted([
        ...records,
        {
          type: "compaction_mark",
          ts: "2026-01-01T00:00:03.000Z",
          uuid: "00000000-0000-4000-8000-000000000001",
          summary_ref: "The harbor was mapped.",
        },
      ]),
    );
    const ctx = context({ provider: "codex", model: "gpt-6.1-terra" });
    const notice = announceAvailability(compacted, sessionAvailability(ctx, ["ToolSearch"]));
    expect(notice?.builtinTools?.added).toContain("WebFetch");
    expect(notice?.serverTools?.added).toEqual([HARBOR_TOOL]);
    expect(notice?.serverTools?.restored).toEqual([]);
  });
});
