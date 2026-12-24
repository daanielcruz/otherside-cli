import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionResolver } from "@/engine/agents/agent-context.ts";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, ToolCall } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { canonicalize } from "@/kernel/storage/memory/walker.ts";
import type { OpenSession } from "@/modes/acp/session/index.ts";
import { ConversationRecords } from "@/modes/acp/turn/records.ts";

const ENV_KEYS = [
  "HOME",
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_POLICY_DIR",
  "OTHERSIDE_SCRATCHPAD_DIR",
  "OTHERSIDE_EPHEMERAL_SESSIONS_DIR",
  "OTHERSIDE_TOOL_RESULTS_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND",
  "OTHERSIDE_PROMPT_CACHE_DIAG",
  "OTHERSIDE_SESSION_KIND",
  "OTHERSIDE_CLI_FORK_SESSION",
  "OTHERSIDE_CLI_RESUME_ACTIVE",
  "OTHERSIDE_CLI_SESSION_ID",
] as const;

/** A route the fixture can answer for, with the credential that opens it. */
export interface FixtureRoute {
  readonly provider: ProviderId;
  readonly model: string;
}

export const CLAUDE_ROUTE: FixtureRoute = { provider: "anthropic", model: "claude-opus-5-5" };
export const GROK_ROUTE: FixtureRoute = { provider: "xai", model: "grok-4.6" };

/** A disposable home, configuration and project folder; `restore` puts the environment back. */
export interface ForkWorkspace {
  readonly root: string;
  readonly project: string;
  restore(): void;
}

export function forkWorkspace(route: FixtureRoute): ForkWorkspace {
  const priorCwd = process.cwd();
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const root = canonicalize(mkdtempSync(join(tmpdir(), "otherside-fork-prefix-")));
  const folder = (name: string): string => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const project = folder("project");
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = folder("home");
  process.env.OTHERSIDE_CONFIG_DIR = folder("config");
  process.env.OTHERSIDE_POLICY_DIR = folder("policy");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = folder("sessions");
  process.env.OTHERSIDE_TOOL_RESULTS_DIR = folder("tool-results");
  process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
  writeFileSync(
    join(root, "config", "settings.json"),
    JSON.stringify({
      defaultProvider: route.provider,
      defaultModel: route.model,
      defaultMode: "yolo",
      memoryRecall: false,
    }),
  );
  writeFileSync(
    join(root, "config", "credentials.json"),
    JSON.stringify({
      anthropic: {
        accessToken: "fixture-access-token",
        refreshToken: "fixture-refresh-token",
        expiresAt: 4e12,
        accountUuid: "acct-fixture",
      },
      xai: { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: 4e12 },
    }),
  );
  writeFileSync(join(project, "OTHERSIDE.md"), "Keep answers short.\n");
  writeFileSync(join(project, "notes.txt"), "first line\nsecond line\n");
  process.chdir(project);
  return {
    root,
    project,
    restore: () => {
      process.chdir(priorCwd);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeScratch(root);
    },
  };
}

export interface SentRequest {
  readonly ctx: RequestContext;
  readonly body: Record<string, unknown>;
}

/** Shaped like a signed thought, so the translator treats it as one it may replay. */
export function fixtureSignature(label: string): string {
  return Buffer.from(label.padEnd(400, "0")).toString("base64").replace(/=+$/, "");
}

let replies = 0;

export function thoughtReply(text: string, calls: readonly ToolCall[] = []): ProviderEvent[] {
  replies += 1;
  return [
    { kind: "thinking_delta", text: `Thought ${replies}.` },
    { kind: "thinking_signature", signature: fixtureSignature(`thought-${replies}-`) },
    { kind: "text_delta", text },
    ...calls.map((call): ProviderEvent => ({ kind: "tool_call_complete", ...call })),
    { kind: "message_stop", stop_reason: calls.length > 0 ? "tool_calls" : "stop" },
  ];
}

/**
 * The real provider with the network replaced by the next scripted reply, or a
 * plain thoughtful one when the script is spent. Every request sent is kept.
 */
export function scriptProvider(
  provider: ProviderId,
  script: (readonly ProviderEvent[])[] = [],
): SentRequest[] {
  const sent: SentRequest[] = [];
  providers.removeOverride(provider);
  const real = providers.get(provider);
  providers.register({
    ...real,
    startStreamAttempt: (ctx, body) => {
      if (!isRecord(body)) throw new Error("The provider built no request body");
      sent.push({ ctx, body: structuredClone(body) });
      const events =
        script.shift() ??
        thoughtReply("The notes hold two lines and nothing in them needs to change right now.");
      const order = sent.length;
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: `msg-${order}-${crypto.randomUUID()}` };
          yield { kind: "usage" as const, inputTokens: 900, outputTokens: 40 };
          yield* events;
        })(),
        abort: () => {},
      };
    },
  } as Provider);
  return sent;
}

const allowEverything: PermissionResolver = async () => "allow";

/** One user turn, recorded to the transcript the way a client records it. */
export async function userTurn(opened: OpenSession, text: string): Promise<void> {
  const blocks: ContentBlock[] = [{ type: "text", text }];
  const records = new ConversationRecords(opened.session, opened.broker.read());
  await records.prompt(blocks, {});
  await runWithPermissionResolver(allowEverything, async () => {
    for await (const event of opened.agent.runTurn(blocks)) {
      if (event.kind === "error") throw new Error(event.error);
      await records.event(event);
    }
  });
}

export function lastSent(sent: readonly SentRequest[]): SentRequest {
  const last = sent.at(-1);
  if (last === undefined) throw new Error("No request was sent");
  return last;
}

export interface PrefixDifference {
  /** Bytes of the parent's request the child repeats, in the order a provider reads them. */
  readonly sharedBytes: number;
  readonly parentBytes: number;
  /** The part of the request that differs first. */
  readonly part: string;
  readonly parentText: string;
  readonly childText: string;
}

const CONTEXT_CHARS = 60;

/**
 * The first place the child's request stops repeating the parent's, reading both
 * as a provider does: tools, system prompt, then the conversation. Cache markers
 * are not content, and the billing line is the one block that names a request.
 * Null when the child repeats the parent's whole request.
 */
export function firstDifference(
  parent: Pick<SentRequest, "body">,
  child: Pick<SentRequest, "body">,
): PrefixDifference | null {
  const parentParts = requestParts(parent.body);
  const childParts = requestParts(child.body);
  const parentBytes = parentParts.reduce((sum, part) => sum + part.text.length, 0);
  let sharedBytes = 0;
  for (const [index, { name, text }] of parentParts.entries()) {
    const other = childParts[index]?.text ?? "";
    if (text === other) {
      sharedBytes += text.length;
      continue;
    }
    let at = 0;
    while (at < text.length && text[at] === other[at]) at += 1;
    const from = Math.max(0, at - CONTEXT_CHARS);
    return {
      sharedBytes: sharedBytes + at,
      parentBytes,
      part: name,
      parentText: text.slice(from, at + CONTEXT_CHARS),
      childText: other.slice(from, at + CONTEXT_CHARS),
    };
  }
  return null;
}

function requestParts(body: Record<string, unknown>): { name: string; text: string }[] {
  const parts: { name: string; text: string }[] = [];
  const add = (name: string, value: unknown): void => {
    if (value === undefined) return;
    const entries = Array.isArray(value) ? value : [value];
    for (const [index, raw] of entries.entries()) {
      const entry = isRecord(raw) && typeof raw.content === "string" ? asBlocks(raw) : raw;
      if (name === "messages" && isRecord(entry) && Array.isArray(entry.content)) {
        for (const [at, block] of entry.content.entries()) {
          parts.push({
            name: `messages[${index}].content[${at}]`,
            text: `${String(entry.role)}:${withoutMarkers(block)}`,
          });
        }
        continue;
      }
      if (isRecord(entry) && isBillingLine(entry)) continue;
      parts.push({ name: `${name}[${index}]`, text: withoutMarkers(entry) });
    }
  };
  add("tools", body.tools);
  add("system", body.system ?? body.instructions);
  add("messages", body.messages ?? body.input);
  return parts;
}

/** A one-block system message travels as a plain string unless it holds the last marker. */
function asBlocks(message: Record<string, unknown>): Record<string, unknown> {
  return { ...message, content: [{ type: "text", text: message.content }] };
}

function isBillingLine(block: Record<string, unknown>): boolean {
  return typeof block.text === "string" && block.text.startsWith("x-anthropic-billing-header");
}

function withoutMarkers(value: unknown): string {
  return JSON.stringify(value, (key, field) => (key === "cache_control" ? undefined : field));
}

/** Every signed thought or reasoning item a request replays, in order. */
export function replayedThinking(request: Pick<SentRequest, "body">): string[] {
  const conversation = request.body.messages ?? request.body.input;
  if (!Array.isArray(conversation)) return [];
  return conversation.filter(isRecord).flatMap((entry) => {
    if (typeof entry.encrypted_content === "string") return [entry.encrypted_content];
    if (!Array.isArray(entry.content)) return [];
    return entry.content
      .filter(isRecord)
      .flatMap((block) => (typeof block.signature === "string" ? [block.signature] : []));
  });
}

export function recordsOfType<T extends SessionRecord["type"]>(
  records: readonly SessionRecord[],
  type: T,
): Extract<SessionRecord, { type: T }>[] {
  return records.filter(
    (record): record is Extract<SessionRecord, { type: T }> => record.type === type,
  );
}
