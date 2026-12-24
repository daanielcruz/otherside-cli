import {
  type AssistantPhase,
  type AssistantTextRun,
  appendAssistantTextRun,
  applyAssistantTextPhase,
  type HostedToolCompletion,
  type MessageUsageSnapshot,
  persistedTextRuns,
  type ToolCall,
} from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export type AttemptUsage = MessageUsageSnapshot;

/**
 * Everything one request to the provider produced.
 *
 * A provider may re-stream a turn from scratch after partial content, which
 * restarts the same attempt. That makes "discard what this attempt collected"
 * a real operation, and `restart` is its only home: a field added here is
 * cleared there by construction, where a hand-written reset would let the next
 * added field survive a re-send and double the committed message or leave a
 * tool_use block with no matching result.
 */
export class TurnAttempt {
  text = "";
  textRuns: AssistantTextRun[] = [];
  thinking = "";
  thinkingSignature = "";
  toolCalls: ToolCall[] = [];
  hostedTools: HostedToolCompletion[] = [];
  stopReason = "stop";
  refusalExplanation: string | undefined;
  /** Set when the service did not confirm that the reply ended normally. */
  unconfirmedEnd: { finishReason?: string } | undefined;
  messageId: string | undefined;
  requestId: string | undefined;
  producedProvider: ProviderId | undefined;
  producedModel: string | undefined;
  /** The account of the sign-in that signed the request, taken with the producing provider. */
  producedAccount: string | undefined;
  charCapTripped = false;
  usage: AttemptUsage | null = null;
  providerError: string | undefined;

  addTextDelta(delta: { text: string; phase?: AssistantPhase; itemId?: string }): void {
    this.text += delta.text;
    appendAssistantTextRun(this.textRuns, delta);
  }

  setTextPhase(itemId: string, phase: AssistantPhase): void {
    applyAssistantTextPhase(this.textRuns, itemId, phase);
  }

  committedTextRuns(): Array<{ text: string; phase?: AssistantPhase }> {
    return persistedTextRuns(this.textRuns);
  }

  restart(): void {
    this.text = "";
    this.textRuns = [];
    this.thinking = "";
    this.thinkingSignature = "";
    this.toolCalls = [];
    this.hostedTools = [];
    this.stopReason = "stop";
    this.refusalExplanation = undefined;
    this.unconfirmedEnd = undefined;
    this.messageId = undefined;
    this.requestId = undefined;
    this.producedProvider = undefined;
    this.producedModel = undefined;
    this.charCapTripped = false;
    this.usage = null;
    this.providerError = undefined;
  }

  /** The tool names this attempt asked for, as the diagnostics record them. */
  toolCallRefs(): { id: string; name: string }[] {
    return this.toolCalls.map((call) => ({ id: call.id, name: call.name }));
  }

  producedNothing(): boolean {
    return (
      this.text.trim().length === 0 && this.toolCalls.length === 0 && this.hostedTools.length === 0
    );
  }
}
