import {
  markPreTurnMetaEntriesRecorded,
  peekPreTurnMetaEntries,
} from "@/engine/queue/meta-messages.ts";
import { appendRecord, appendRecords } from "@/engine/session/append.ts";
import { metaEntryRecords } from "@/engine/session/meta-message.ts";
import {
  type AssistantRequestUsage,
  nowIso,
  type UserMessageRecord,
} from "@/engine/session/record/schema.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";
import { mcpCallIdentity } from "@/kernel/mcp/runtime/manager.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import {
  type ContentBlock,
  type Message,
  type MessageUsageSnapshot,
  withoutSpeech,
} from "@/kernel/std/types/message.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";
import type { PromptContent } from "@/modes/acp/protocol/schema.ts";
import { promptAttachments } from "./content.ts";

function recordedUsage(usage: MessageUsageSnapshot | undefined): AssistantRequestUsage | undefined {
  if (!usage) return undefined;
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    thought_tokens: usage.thoughtTokens ?? 0,
    cache_creation_input_tokens: usage.cacheCreationInputTokens,
    cache_read_input_tokens: usage.cacheReadInputTokens,
    request_count: 1,
    ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
  };
}

export class ConversationRecords {
  private readonly recorded = new WeakSet<Message>();
  private readonly calls = new Set<string>();

  constructor(
    private readonly session: Session,
    private readonly route: BrokerState,
  ) {
    for (const message of session.messages) this.recorded.add(message);
  }

  async prompt(
    blocks: ContentBlock[],
    options: {
      messageId?: string;
      prompt?: PromptContent[];
      additionalContext?: readonly string[];
      accept?: () => boolean;
      /** The user spoke it; it is never a shell line, and recorded speech is not kept. */
      fromVoice?: boolean;
    },
  ): Promise<void> {
    const kept = withoutSpeech(blocks);
    const record: UserMessageRecord = {
      ...this.promptRecord(kept, options.messageId ?? crypto.randomUUID(), options.prompt),
      modelContent: withHookContext(kept, options.additionalContext ?? []),
      ...(options.fromVoice ? { fromVoice: true } : {}),
      ...(kept.length < blocks.length ? { speechAttached: true } : {}),
    };
    const preTurnEntries = peekPreTurnMetaEntries(this.session.id);
    if (preTurnEntries.length === 0) {
      await appendRecord(
        this.session,
        record,
        options.accept ? { accept: options.accept } : undefined,
      );
      return;
    }
    const preTurnRecords = metaEntryRecords(preTurnEntries, record.ts, this.route);
    let accepted = options.accept === undefined;
    const accept = options.accept
      ? () => {
          accepted = options.accept?.() === true;
          return accepted;
        }
      : undefined;
    await appendRecords(this.session, [...preTurnRecords, record], accept ? { accept } : undefined);
    if (accepted) markPreTurnMetaEntriesRecorded(this.session.id, preTurnEntries.length);
  }

  promptRecord(
    blocks: ContentBlock[],
    messageId: string,
    prompt?: PromptContent[],
  ): UserMessageRecord {
    return {
      type: "user_message",
      ts: nowIso(),
      uuid: messageId,
      content: blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
      modelContent: blocks,
      ...promptAttachments(prompt),
      permissionMode: this.route.permissionMode,
      provider: this.route.provider,
      model: this.route.model,
    };
  }

  async event(event: AgentEvent): Promise<void> {
    if (event.kind === "turn_end") {
      if (event.stopReason !== "refusal") await this.assistant();
      return;
    }
    if (event.kind === "tool_dispatch_start" || event.kind === "tool_dispatch_skipped")
      await this.call(event);
    if (event.kind === "tool_dispatch_skipped")
      await appendRecord(this.session, {
        type: "tool_result",
        ts: nowIso(),
        call_id: event.id,
        result: event.content,
        is_error: true,
      });
    if (event.kind === "tool_dispatch_complete")
      await appendRecord(this.session, {
        type: "tool_result",
        ts: nowIso(),
        call_id: event.id,
        result:
          event.resultContent ??
          (event.toolReferences
            ? event.toolReferences.map((name) => ({ type: "tool_reference", tool_name: name }))
            : event.content),
        is_error: event.isError,
        ...(event.meta ? { meta: event.meta } : {}),
      });
  }

  /** Records a call once, when it starts or when it is skipped without running. */
  private async call(event: { id: string; name: string; input: unknown }): Promise<void> {
    if (this.calls.has(event.id)) return;
    this.calls.add(event.id);
    const identity = mcpCallIdentity(event.name);
    await appendRecord(this.session, {
      type: "tool_call",
      ts: nowIso(),
      call_id: event.id,
      tool_name: event.name,
      args: event.input,
      provider: this.route.provider,
      model: this.route.model,
      ...(identity ? { mcpIdentity: identity } : {}),
    });
  }

  private async assistant(): Promise<void> {
    const message = this.session.messages.findLast((entry) => entry.role === "assistant");
    if (!message || this.recorded.has(message)) return;
    this.recorded.add(message);
    const textRuns = message.content.flatMap((block) =>
      block.type === "text"
        ? [{ text: block.text, ...(block.phase ? { phase: block.phase } : {}) }]
        : [],
    );
    const thoughts = message.content.filter((block) => block.type === "thinking");
    const thinking = thoughts.map((block) => block.text).join("");
    const signature = thoughts.map((block) => block.signature ?? "").join("");
    const usage = recordedUsage(message.usage);
    if (textRuns.length === 0 && !thinking && !signature && !usage) return;
    await appendRecord(this.session, {
      type: "assistant_message",
      ts: nowIso(),
      ...(message.id ? { uuid: message.id } : {}),
      content: textRuns.map((run) => run.text).join(""),
      textRuns,
      ...(thinking ? { thinking } : {}),
      ...(signature ? { thinkingSignature: signature } : {}),
      ...(usage ? { usage } : {}),
      provider: message.producedBy ?? this.route.provider,
      model: message.producedModel ?? this.route.model,
      ...(message.producedAccount ? { producedAccount: message.producedAccount } : {}),
      ...(message.requestId ? { requestId: message.requestId } : {}),
    });
  }
}
