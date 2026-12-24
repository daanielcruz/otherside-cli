import type { SessionRecord, UserMessageRecord } from "@/engine/session/index.ts";
import type { ToolCallRecord } from "@/engine/session/record/schema.ts";
import type { WorkReply, WorkStep } from "@/engine/voice/conversation/contract.ts";
import { toolLabelFor } from "@/kernel/channels/tool-label.ts";

type TurnResult = Omit<Extract<WorkReply, { kind: "final" }>, "kind">;
type ToolStep = Extract<WorkStep, { kind: "tool" }>;
interface ModelMessage {
  kind: "message";
  text: string;
  tools: string[];
}

export function isMainConversation(record: SessionRecord): boolean {
  return (
    !("isSidechain" in record && record.isSidechain) && !("agentId" in record && record.agentId)
  );
}

/** A message the user wrote or spoke, not one the session made for itself. */
export function isUserWords(record: SessionRecord): record is UserMessageRecord {
  return (
    record.type === "user_message" &&
    record.isMeta !== true &&
    record.modelOnly !== true &&
    record.agentMessage === undefined &&
    record.content.trim().length > 0
  );
}

/** Whether a record is a background task's completion notification in the main conversation. */
export function isTaskOutcome(record: SessionRecord): boolean {
  return (
    record.type === "attachment" &&
    record.agentMessage === undefined &&
    record.attachment.type === "queued_command" &&
    record.attachment.commandMode === "task-notification"
  );
}

/**
 * The moves of the session's model in a turn's records, each once, in order: its message
 * with the tools it asked for, each tool asked for and finished, composing again after the
 * tools. A message is reported after the records written with it, so the tools it asked for
 * are named in the same report. Every turn of the session is read this way.
 */
export class TurnSteps {
  private message: ModelMessage | null = null;
  private pendingMessage: ModelMessage | null = null;
  private readonly pending: WorkStep[] = [];
  private readonly openTools = new Map<string, ToolStep>();
  private answer: TurnResult | null = null;
  private failure: TurnResult | null = null;

  /** A request fails if an error followed the last words. */
  get latestResult(): TurnResult | null {
    return this.failure ?? this.answer;
  }

  /** Session news reports the last words even if an error followed them. */
  get answerOrFailure(): TurnResult | null {
    return this.answer ?? this.failure;
  }

  /** A request joining someone else's work inherits its failure but not its earlier words. */
  discardAnswer(): void {
    this.answer = null;
  }

  take(record: SessionRecord): void {
    switch (record.type) {
      case "assistant_message": {
        const text = record.content.trim();
        if (!text) return;
        this.answer = { text };
        this.failure = null;
        this.message = { kind: "message", text, tools: [] };
        this.messageStep();
        return;
      }
      case "api_error":
        this.failure = { text: `The work failed: ${record.content}`, failed: true };
        return;
      case "tool_call":
        if (record.modelOnly !== true) this.startTool(record);
        return;
      case "tool_result":
        if (record.modelOnly !== true) this.finishTool(record.call_id);
    }
  }

  private startTool(record: ToolCallRecord): void {
    this.messageStep().tools.push(record.tool_name);
    const asked: ToolStep = {
      kind: "tool",
      id: record.call_id,
      name: record.tool_name,
      input: record.args,
      title: toolLabelFor({
        name: record.tool_name,
        args: record.args,
        mcpIdentity: record.mcpIdentity,
      }),
      done: false,
    };
    this.openTools.set(asked.id, asked);
    this.pending.push(asked);
  }

  private finishTool(callId: string): void {
    const asked = this.openTools.get(callId);
    if (!asked) return;
    this.openTools.delete(callId);
    this.pending.push({ ...asked, done: true });
    if (this.openTools.size === 0) {
      this.message = null;
      this.pending.push({ kind: "composing" });
    }
  }

  private messageStep(): ModelMessage {
    this.message ??= { kind: "message", text: "", tools: [] };
    if (this.pendingMessage !== this.message) {
      this.pendingMessage = this.message;
      this.pending.push(this.message);
    }
    return this.message;
  }

  drain(): WorkStep[] {
    this.pendingMessage = null;
    return this.pending
      .splice(0)
      .map((step) => (step.kind === "message" ? { ...step, tools: [...step.tools] } : step));
  }
}
