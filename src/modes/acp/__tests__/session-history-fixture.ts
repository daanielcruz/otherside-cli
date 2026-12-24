import { appendFileSync, mkdirSync, readdirSync, readFileSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  SessionChain,
  type SessionRecord,
  type SessionStamp,
  serializeRecord,
} from "@/engine/session/record/index.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type Frame, ProtocolPeer } from "./protocol-peer.ts";

export const ID = {
  ask: "00000000-0000-4000-8000-000000000001",
  answer: "00000000-0000-4000-8000-000000000002",
  edit: "00000000-0000-4000-8000-000000000003",
  edited: "00000000-0000-4000-8000-000000000004",
  error: "00000000-0000-4000-8000-000000000005",
  compaction: "00000000-0000-4000-8000-000000000007",
  notice: "00000000-0000-4000-8000-000000000008",
  delegate: "00000000-0000-4000-8000-00000000000a",
  agentCall: "00000000-0000-4000-8000-00000000000b",
  agentResult: "00000000-0000-4000-8000-00000000000c",
  picture: "00000000-0000-4000-8000-00000000000d",
  closing: "00000000-0000-4000-8000-00000000000e",
} as const;

export const SUBAGENT_ID = "fixture-agent-1";
export const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** A session the agent created and closed, whose transcript a test then writes to. */
export class FixtureTranscript {
  readonly chain = new SessionChain();

  constructor(
    readonly path: string,
    readonly stamp: SessionStamp,
  ) {}

  static async create(peer: ProtocolPeer): Promise<FixtureTranscript> {
    const sessionId = await peer.session();
    await peer.result("session/close", { sessionId });
    const relative = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((path) =>
      path.endsWith(`${sessionId}.jsonl`),
    );
    if (!relative) throw new Error("Missing session transcript");
    const path = join(peer.root, relative);
    const head: unknown = JSON.parse(readFileSync(path, "utf8").split("\n")[0] ?? "");
    if (!isRecord(head) || typeof head.cwd !== "string") throw new Error("Missing session cwd");
    return new FixtureTranscript(path, { sessionId, cwd: head.cwd });
  }

  get sessionId(): string {
    return this.stamp.sessionId;
  }

  append(records: SessionRecord[]): void {
    appendFileSync(
      this.path,
      records.map((record) => `${serializeRecord(record, this.chain, this.stamp)}\n`).join(""),
    );
  }

  appendRaw(line: string): void {
    appendFileSync(this.path, line);
  }

  size(): number {
    return readFileSync(this.path).length;
  }

  truncate(bytes: number): void {
    truncateSync(this.path, bytes);
  }

  /** Writes a subagent transcript beside the session, started by `parentToolCallId`. */
  writeSubagent(agentId: string, parentToolCallId: string, records: SessionRecord[]): void {
    const path = join(dirname(this.path), this.sessionId, "subagents", `agent-${agentId}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    const chain = new SessionChain();
    appendFileSync(
      path,
      records
        .map((record) => ({
          ...record,
          isSidechain: true,
          parentToolCallId,
          agentId: "general-purpose",
        }))
        .map((record) => `${serializeRecord(record as SessionRecord, chain, this.stamp)}\n`)
        .join(""),
    );
  }
}

const TS = "2026-01-02T03:04:05.000Z";

/** One of every kind the conversation shows, in the order a session writes them. */
export function conversationRecords(cwd: string): SessionRecord[] {
  return [
    { type: "user_message", ts: TS, uuid: ID.ask, content: "Please change the note" },
    {
      type: "assistant_message",
      ts: TS,
      uuid: ID.answer,
      content: "I will change it.",
      thinking: "The note needs one word changed.",
      thinkingSignature: "fixture-signature",
    },
    {
      type: "tool_call",
      ts: TS,
      uuid: ID.edit,
      call_id: "call-edit",
      tool_name: "Edit",
      args: { file_path: join(cwd, "note.txt"), old_string: "old", new_string: "new" },
    },
    {
      type: "tool_result",
      ts: TS,
      uuid: ID.edited,
      call_id: "call-edit",
      result: "The file was updated.",
      is_error: false,
      meta: { kind: "file_edit", path: join(cwd, "note.txt"), oldText: "old\n", newText: "new\n" },
    },
    {
      type: "api_error",
      ts: TS,
      uuid: ID.error,
      content: "The provider is overloaded.",
      error: "overloaded",
      status: 529,
    },
    { type: "turn_completion", ts: TS, durationMs: 4200 },
    {
      type: "compaction_mark",
      ts: TS,
      uuid: ID.compaction,
      summary_ref: "Summary of the earlier conversation.",
      trigger: "manual",
      preTokens: 1234,
    },
    {
      type: "attachment",
      ts: TS,
      uuid: ID.notice,
      attachment: { type: "turn_notice", text: "Stopped at the output limit.", level: "warning" },
    },
    { type: "injection_queued", ts: TS, text: "A queued follow-up", queueId: "queue-1" },
    { type: "user_message", ts: TS, uuid: ID.delegate, content: "Ask a helper" },
    {
      type: "tool_call",
      ts: TS,
      uuid: ID.agentCall,
      call_id: "call-agent",
      tool_name: "Agent",
      args: { description: "Helper", prompt: "Look around" },
    },
    {
      type: "tool_result",
      ts: TS,
      uuid: ID.agentResult,
      call_id: "call-agent",
      result: "The helper finished.",
      is_error: false,
    },
    {
      type: "user_message",
      ts: TS,
      uuid: ID.picture,
      content: "See the picture",
      inlineImages: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: PIXEL_PNG } },
      ],
    },
    { type: "assistant_message", ts: TS, uuid: ID.closing, content: "Done." },
  ];
}

export function subagentRecords(): SessionRecord[] {
  return [
    {
      type: "user_message",
      ts: TS,
      content: "Look around",
      provider: "fixture-provider",
      model: "fixture-model",
    },
    { type: "assistant_message", ts: TS, content: "The helper looked around." },
  ];
}

/** Updates about the session's own state, which arrive whenever the agent settles, not with the history. */
const STATE_UPDATES = new Set(["config_option_update", "usage_update"]);

/** The history updates a peer received, in order. */
export function sessionUpdates(peer: ProtocolPeer): Frame[] {
  return peer.updates().filter((update) => !STATE_UPDATES.has(String(update.sessionUpdate)));
}

export interface ReadItem {
  id: string;
  ts: string;
  update: Frame;
}

export async function opened(
  version = 2,
): Promise<{ peer: ProtocolPeer; fixture: FixtureTranscript }> {
  const peer = new ProtocolPeer();
  await peer.initialize(version);
  const fixture = await FixtureTranscript.create(peer);
  fixture.append(conversationRecords(peer.cwd));
  fixture.writeSubagent(SUBAGENT_ID, "call-agent", subagentRecords());
  return { peer, fixture };
}

export function read(peer: ProtocolPeer, sessionId: string, params: Frame = {}): Promise<Frame> {
  return peer.result("_otherside/session_read", { sessionId, ...params });
}

export function itemsOf(page: Frame): ReadItem[] {
  if (!Array.isArray(page.items)) throw new Error("Missing items");
  return page.items.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !isRecord(item.update))
      throw new Error("Invalid item");
    return { id: item.id, ts: String(item.ts), update: item.update };
  });
}

export function nextOf(page: Frame): Frame {
  if (!isRecord(page.next)) throw new Error("Missing next position");
  return page.next;
}

export function updatesOf(page: Frame, kind: string): Frame[] {
  return itemsOf(page)
    .map((item) => item.update)
    .filter((update) => update.sessionUpdate === kind);
}

export function textOf(update: Frame): unknown {
  return isRecord(update.content) ? update.content.text : undefined;
}
