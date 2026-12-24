import {
  computeInterruptionResult,
  type InterruptionResult,
  type InterruptionSnapshot,
} from "@/engine/queue/runtime/cancellation.ts";
import { appendRecord, type Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/ui/transcript/types.ts";

export interface ApplyInterruptionDeps {
  session: Session;
  setTranscript: (value: readonly TranscriptEntry[]) => void;
  setStreamingId: (value: string | null) => void;
  setStreamingText: (value: string) => void;
  setStreamingThinking: (value: string) => void;
  setStreamingCommittedLen: (value: number) => void;
}

export function applyInterruptionResult(
  result: InterruptionResult,
  deps: ApplyInterruptionDeps,
): void {
  deps.setTranscript(result.nextEntries);
  if (result.assistantRecordToAppend !== null) {
    void appendRecord(deps.session, result.assistantRecordToAppend).catch(() => {});
  }
  if (result.assistantMessageToPush !== null) {
    deps.session.messages.push(result.assistantMessageToPush);
  }
  const marker = result.userMessageToPush;
  if (marker !== null) deps.session.messages.push(marker);
  if (result.userRecordToAppend !== null) {
    // Settlement can revoke this exact marker before its append commits.
    const sessionId = deps.session.id;
    void appendRecord(deps.session, result.userRecordToAppend, {
      accept: () =>
        deps.session.id === sessionId &&
        (marker === null || deps.session.messages.includes(marker)),
    }).catch(() => {});
  }
  deps.setStreamingId(null);
  deps.setStreamingText("");
  deps.setStreamingThinking("");
  deps.setStreamingCommittedLen(0);
}

export type { InterruptionResult, InterruptionSnapshot };
export { computeInterruptionResult };
