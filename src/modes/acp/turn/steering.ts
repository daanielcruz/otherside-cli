import type { WaitingPrompts } from "@/engine/queue/runtime/turn/send-now.ts";
import { queuedInputParts } from "@/engine/queue/runtime/turn-prompts.ts";
import { userContentParts } from "@/engine/queue/runtime/user-content-seam.ts";
import { appendRecords } from "@/engine/session/append.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { PromptContent } from "@/modes/acp/protocol/schema.ts";
import type { ProtocolClient } from "@/modes/acp/protocol/types.ts";
import { promptBlocks } from "./content.ts";
import type { ScreenedPrompt, SessionPromptHooks } from "./prompt-hooks.ts";
import type { ConversationRecords } from "./records.ts";
import type { TurnUpdates } from "./updates.ts";

interface ScreeningSteer {
  messageId: string;
  order: number;
}

interface PendingSteer extends ScreeningSteer {
  prompt: PromptContent[];
  message: DrainedQueuedMessage;
  screened: ScreenedPrompt;
}

type SteerParts = (messages: DrainedQueuedMessage[]) => ContentBlock[][];

export class TurnSteering {
  private readonly pending = new Map<string, PendingSteer>();
  private readonly screening = new Map<string, ScreeningSteer>();
  private readonly delivered = new Map<string, PromptContent[]>();
  private nextOrder = 0;
  private committing = 0;
  private open = true;
  private wake = new AbortController();
  private continuationInput: ContentBlock[] | null = null;

  constructor(
    private readonly options: {
      session: Session;
      client: ProtocolClient;
      signal: AbortSignal;
      hooks: SessionPromptHooks;
      messageId?: string;
    },
  ) {}

  get hasPending(): boolean {
    return this.selected().length > 0;
  }

  get wakeSignal(): AbortSignal {
    return this.wake.signal;
  }

  /**
   * Steers not yet delivered. They are unsettled while one's hooks still run, and
   * while a delivery is being written: a turn cut then would leave the delivered
   * steers unanswered.
   */
  get waiting(): WaitingPrompts {
    return {
      count: this.pending.size + this.screening.size,
      unsettled: this.screening.size > 0 || this.committing > 0,
    };
  }

  requireActive(): void {
    if (!this.open || this.options.signal.aborted)
      throw new ProtocolError(-32600, "There is no active turn; send a session/prompt instead.");
  }

  async accept(
    messageId: string,
    prompt: PromptContent[],
    validate: () => Promise<void>,
  ): Promise<void> {
    this.requireActive();
    if (
      messageId === this.options.messageId ||
      this.pending.has(messageId) ||
      this.screening.has(messageId) ||
      this.delivered.has(messageId)
    )
      throw new ProtocolError(-32602, "The messageId already identifies a prompt or steer.");
    const entry = { messageId, order: this.nextOrder++ };
    this.screening.set(messageId, entry);
    try {
      await validate();
      this.requireScreening(entry);
      const blocks = promptBlocks(prompt);
      const text = blocks
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      for (;;) {
        const result = this.options.hooks.screen(text, messageId);
        const screened = result instanceof Promise ? await result : result;
        this.requireScreening(entry);
        if (!this.options.hooks.fresh(screened)) continue;
        if (screened.decision.blocked) throw new ProtocolError(-32000, screened.decision.reason);
        this.pending.set(messageId, {
          ...entry,
          prompt,
          screened,
          message: {
            text,
            blocks,
            queueId: messageId,
            hookContext: screened.decision.additionalContext,
          },
        });
        return;
      }
    } finally {
      if (this.screening.get(messageId) === entry) this.screening.delete(messageId);
      this.wake.abort();
      this.wake = new AbortController();
    }
  }

  private requireScreening(entry: ScreeningSteer): void {
    if (!this.open || this.options.signal.aborted || this.screening.get(entry.messageId) !== entry)
      throw new ProtocolError(-32600, "The turn ended; send a session/prompt instead.");
  }

  async withdraw(messageId: string): Promise<void> {
    if (!this.pending.delete(messageId))
      throw new ProtocolError(-32602, "The steer is unknown or already delivered.");
    await this.changed(messageId, "discarded");
  }

  private selected(): PendingSteer[] {
    const firstScreening = Math.min(...[...this.screening.values()].map((entry) => entry.order));
    return [...this.pending.values()]
      .filter((entry) => entry.order < firstScreening)
      .sort((left, right) => left.order - right.order);
  }

  async drain(records: ConversationRecords): Promise<DrainedQueuedMessage[]> {
    if (!this.hasPending) return [];
    return (await this.commit(records, queuedInputParts)).messages;
  }

  async continuation(records: ConversationRecords, updates: TurnUpdates): Promise<ContentBlock[]> {
    if (!this.hasPending) return [];
    const delivered = await this.commit(records, (messages) =>
      userContentParts(
        messages.map((message) => withHookContext(message.blocks, message.hookContext ?? [])),
      ),
    );
    const input = delivered.parts.flat();
    if (input.length > 0) this.continuationInput = input;
    await this.publish(delivered.messages, updates);
    return input;
  }

  startInput(input: ContentBlock[]): void {
    if (this.continuationInput === input) this.continuationInput = null;
  }

  retainContinuation(): void {
    if (!this.continuationInput) return;
    // Acceptance outlives cancellation while delivery notifications are in flight.
    this.options.session.messages.push({ role: "user", content: this.continuationInput });
    this.continuationInput = null;
  }

  private async approvedSelection(): Promise<PendingSteer[]> {
    for (;;) {
      if (!this.open || this.options.signal.aborted) return [];
      const selected = this.selected();
      for (const entry of selected) {
        if (this.options.hooks.fresh(entry.screened)) continue;
        const screened = await this.options.hooks.screen(entry.message.text, entry.messageId);
        if (!this.open || this.options.signal.aborted) return [];
        if (this.pending.get(entry.messageId) !== entry) continue;
        if (screened.decision.blocked) {
          this.pending.delete(entry.messageId);
          await this.changed(entry.messageId, "discarded", screened.decision.reason);
        } else {
          entry.screened = screened;
          entry.message = { ...entry.message, hookContext: screened.decision.additionalContext };
        }
      }
      const fresh = this.selected();
      if (fresh.every((entry) => this.options.hooks.fresh(entry.screened))) return fresh;
    }
  }

  private async commit(
    records: ConversationRecords,
    partsFor: SteerParts,
  ): Promise<{ messages: DrainedQueuedMessage[]; parts: ContentBlock[][] }> {
    this.committing += 1;
    try {
      return await this.commitSelection(records, partsFor);
    } finally {
      this.committing -= 1;
    }
  }

  private async commitSelection(
    records: ConversationRecords,
    partsFor: SteerParts,
  ): Promise<{ messages: DrainedQueuedMessage[]; parts: ContentBlock[][] }> {
    for (;;) {
      const selected = await this.approvedSelection();
      if (selected.length === 0 || !this.open || this.options.signal.aborted)
        return { messages: [], parts: [] };
      const parts = partsFor(selected.map((entry) => entry.message));
      const payload = selected.map((entry, index) => {
        const images = entry.message.blocks.filter((block) => block.type === "image");
        return {
          ...records.promptRecord(entry.message.blocks, entry.messageId, entry.prompt),
          modelContent: parts[index] ?? [],
          queueId: entry.messageId,
          ...(images.length > 0 ? { inlineImages: images } : {}),
        };
      });
      let accepted = false;
      await appendRecords(this.options.session, payload, {
        accept: () => {
          if (
            !this.open ||
            this.options.signal.aborted ||
            selected.some(
              (entry) =>
                this.pending.get(entry.messageId) !== entry ||
                !this.options.hooks.fresh(entry.screened),
            )
          )
            return false;
          // Publication and withdrawal share this decision, after the entire payload is durable.
          for (const entry of selected) {
            this.pending.delete(entry.messageId);
            this.delivered.set(entry.messageId, entry.prompt);
          }
          accepted = true;
          return true;
        },
      });
      if (accepted)
        return {
          messages: selected.map((entry) => ({ ...entry.message, recordUuid: entry.messageId })),
          parts,
        };
      if (
        !selected.some(
          (entry) =>
            this.pending.get(entry.messageId) === entry &&
            !this.options.hooks.fresh(entry.screened),
        )
      )
        return { messages: [], parts: [] };
    }
  }

  async publish(messages: readonly DrainedQueuedMessage[], updates: TurnUpdates): Promise<void> {
    for (const message of messages) {
      const id = message.recordUuid;
      if (!id) continue;
      const prompt = this.delivered.get(id);
      if (!prompt) continue;
      for (const content of prompt)
        await updates.send({
          sessionUpdate: "user_message_chunk",
          content,
          ...(updates.version === 2 ? { messageId: id } : {}),
        });
      await this.changed(id, "delivered");
    }
  }

  async close(): Promise<void> {
    this.open = false;
    this.retainContinuation();
    const ids = [...this.pending.keys()];
    const screening = [...this.screening.keys()];
    this.pending.clear();
    this.screening.clear();
    for (const id of ids) await this.changed(id, "discarded");
    for (const id of screening)
      await this.changed(id, "discarded", "The turn ended before prompt screening completed.");
  }

  private changed(
    messageId: string,
    status: "delivered" | "discarded",
    reason?: string,
  ): Promise<void> {
    return this.options.client.notify("_otherside/session_steer_changed", {
      sessionId: this.options.session.id,
      messageId,
      status,
      ...(reason !== undefined ? { reason } : {}),
    });
  }
}
