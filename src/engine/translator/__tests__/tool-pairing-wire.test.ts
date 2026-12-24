import { beforeAll, describe, expect, it } from "bun:test";
import { PROVIDERS, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { recordsFromParsedLine } from "@/engine/session/record/reader.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { sanitizeMessages } from "@/engine/translator/sanitize.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { Message, ToolResultContentBlock } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

beforeAll(() => registerAllProviders());

const FIRST_CALL = "toolu_fixture_first";
const SECOND_CALL = "toolu_fixture_second";
const IMAGE: ToolResultContentBlock = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};
const HARNESS: ComposedHarness = {
  layers: [],
  combined: "fixture system",
  systemBlocks: [{ text: "fixture system" }],
  userPrepend: [],
  midSystemPromotion: "off",
};

function line(uuid: string, parentUuid: string | null, body: Record<string, unknown>): string {
  return JSON.stringify({ uuid, parentUuid, timestamp: "2026-01-01T00:00:00.000Z", ...body });
}

function assistantLine(uuid: string, parentUuid: string, callId: string, opensRequest: boolean) {
  return line(uuid, parentUuid, {
    type: "assistant",
    message: {
      id: uuid,
      role: "assistant",
      model: "claude-fixture",
      content: [{ type: "tool_use", id: callId, name: "Read", input: { file_path: "/f.png" } }],
    },
    _os: {
      provider: "anthropic",
      model: "claude-fixture",
      ...(opensRequest ? { requestCount: 1 } : {}),
    },
  });
}

function resultLine(uuid: string, parentUuid: string, callId: string): string {
  return line(uuid, parentUuid, {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: callId, content: "[image: image/png]" }],
    },
    _os: { toolResultMeta: { kind: "image", bytes: 12 } },
  });
}

function queuedLine(uuid: string, parentUuid: string, text: string, queueId: string): string {
  return line(uuid, parentUuid, {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    _os: { provider: "antigravity", model: "claude-fixture", queueId },
  });
}

/**
 * One parallel call persisted the way the turn writes it: each call its own
 * assistant record, each result its own user record, then two messages the
 * user queued while the tools ran, delivered right after the results.
 */
function splitParallelTurn(): SessionRecord[] {
  const lines = [
    line("u1", null, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "compare both images" }] },
    }),
    assistantLine("a1", "u1", FIRST_CALL, true),
    assistantLine("a2", "a1", SECOND_CALL, false),
    resultLine("r1", "a2", FIRST_CALL),
    resultLine("r2", "r1", SECOND_CALL),
    queuedLine("q1", "r2", "also check the third one", "q_fixture_0"),
    queuedLine("q2", "q1", "with the newer palette", "q_fixture_1"),
  ];
  return lines.flatMap((text) => recordsFromParsedLine(JSON.parse(text)));
}

/** What the live turn holds: the tool results still carry the image they read. */
function withLiveImages(messages: Message[]): Message[] {
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block) =>
      block.type === "tool_result" ? { ...block, content: [IMAGE] } : block,
    ),
  }));
}

interface WireTurn {
  calls: string[];
  results: string[];
}

type WireEntry = Record<string, unknown>;

function ids(values: unknown, read: (value: WireEntry) => unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value: WireEntry) => {
    const id = read(value);
    return typeof id === "string" ? [id] : [];
  });
}

/** Anthropic-shaped messages and Gemini contents: one turn per entry. */
function blockTurn(entry: WireEntry): WireTurn {
  const blocks = entry.content ?? entry.parts;
  return {
    calls: ids(blocks, (b) =>
      b.type === "tool_use" ? b.id : (b.functionCall as WireEntry | undefined)?.id,
    ),
    results: ids(blocks, (b) =>
      b.type === "tool_result" ? b.tool_use_id : (b.functionResponse as WireEntry | undefined)?.id,
    ),
  };
}

/** Chat and Responses dialects: one entry per call or result, grouped by run. */
function itemTurns(items: WireEntry[]): WireTurn[] {
  const turns: WireTurn[] = [];
  for (const item of items) {
    const calls = [
      ...ids(item.tool_calls, (call) => call.id),
      ...(item.type === "function_call" ? [String(item.call_id)] : []),
    ];
    const results =
      item.role === "tool"
        ? [String(item.tool_call_id)]
        : item.type === "function_call_output"
          ? [String(item.call_id)]
          : [];
    const last = turns.at(-1);
    const continuesCalls = calls.length > 0 && last?.calls.length && last.results.length === 0;
    const continuesResults = results.length > 0 && last?.results.length && last.calls.length === 0;
    if (last && (continuesCalls || continuesResults)) {
      last.calls.push(...calls);
      last.results.push(...results);
    } else {
      turns.push({ calls, results });
    }
  }
  return turns;
}

function wireTurns(body: WireEntry): WireTurn[] {
  if (Array.isArray(body.contents)) return (body.contents as WireEntry[]).map(blockTurn);
  if (Array.isArray(body.input)) return itemTurns(body.input as WireEntry[]);
  const messages = ((body.chat as WireEntry | undefined)?.messages ?? body.messages) as WireEntry[];
  const itemDialect = messages.some((m) => m.role === "tool" || Array.isArray(m.tool_calls));
  return itemDialect ? itemTurns(messages) : messages.map(blockTurn);
}

/** Every call whose result is not in the turn right after it, as the service reports it. */
function unansweredCalls(body: WireEntry): string[] {
  const turns = wireTurns(body);
  return turns.flatMap((turn, index) => {
    if (turn.calls.length === 0) return [];
    const answered = new Set([...turn.results, ...(turns[index + 1]?.results ?? [])]);
    return turn.calls.filter((id) => !answered.has(id));
  });
}

function requestBody(id: ProviderId, model: string, messages: Message[]): WireEntry {
  const provider = providers.get(id);
  const ctx = {
    provider: id,
    model,
    sessionId: `tool-pairing-${id}`,
    cwd: "/workspace/fixture",
    effort: null,
  } as unknown as RequestContext;
  return provider.translateRequest(
    ctx,
    provider.composeMessages(HARNESS, messages, ctx),
    [],
  ) as WireEntry;
}

describe("a parallel tool turn persisted as separate records", () => {
  it("projects one assistant message and one result message before the queued input", () => {
    const messages = sanitizeMessages(sessionRecordsToMessages(splitParallelTurn()));
    const assistant = messages.findIndex((message) => message.role === "assistant");
    expect(messages[assistant]?.content.map((block) => block.type)).toEqual([
      "tool_use",
      "tool_use",
    ]);
    const results = messages[assistant + 1]?.content ?? [];
    expect(results.slice(0, 2)).toMatchObject([
      { type: "tool_result", tool_use_id: FIRST_CALL },
      { type: "tool_result", tool_use_id: SECOND_CALL },
    ]);
  });

  // The turn ran on Anthropic; the next request goes to each route in turn,
  // including Claude served through Antigravity.
  it.each([
    ...PROVIDERS.map(({ config }) => [config.provider.id, "its default model"] as const),
    ["antigravity", "claude-opus-5-5"] as const,
  ])("answers every call right after it on %s with %s", (id, model) => {
    const history = withLiveImages(sanitizeMessages(sessionRecordsToMessages(splitParallelTurn())));
    const route = model === "its default model" ? providers.get(id).defaultModelId() : model;
    const body = requestBody(id, route, history);
    expect(wireTurns(body).some((turn) => turn.calls.length === 2)).toBe(true);
    expect(unansweredCalls(body)).toEqual([]);
  });
});
