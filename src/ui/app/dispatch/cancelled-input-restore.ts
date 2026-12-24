import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { Session, UserMessageRecord } from "@/engine/session/record/index.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { revokeLastUnansweredUserMessage } from "@/engine/session/revoke.ts";
import type { InterruptedInput } from "@/ui/app/dispatch/stop-turn.ts";

interface CancelledInput extends InterruptedInput {
  sessionId: string;
  row: TranscriptEntry;
  record: UserMessageRecord;
  rows: TranscriptEntry[];
  records: UserMessageRecord[];
}

export function createCancelledInputRestore(deps: {
  session: Session;
  turnGuard: TurnGuard;
  hasDraft: () => boolean;
  hasQueue: () => boolean;
  isMainView: () => boolean;
  getEntries: () => readonly TranscriptEntry[];
  setTranscript: (value: TranscriptWrite) => void;
  restoreInput: (row: TranscriptEntry, record: UserMessageRecord) => void;
}): { prepare: (interrupted: InterruptedInput) => void; finish: (generation: number) => void } {
  let pending: CancelledInput | null = null;
  const canRestore = (input: CancelledInput): boolean => {
    if (
      deps.hasDraft() ||
      deps.hasQueue() ||
      !deps.isMainView() ||
      deps.session.id !== input.sessionId
    )
      return false;
    const entries = deps.getEntries();
    const rowIndex = entries.findIndex((row) => row.id === input.row.id);
    if (rowIndex < 0) return false;
    if (
      entries
        .slice(rowIndex + 1)
        .some(
          (row) =>
            row.isError === true ||
            (!input.rows.some((submitted) => submitted.id === row.id) &&
              ![
                "thinking",
                "system",
                "compact_done",
                "task_notice",
                "instructions_loaded",
              ].includes(row.kind)),
        )
    )
      return false;
    const recordIndex = deps.session.records.indexOf(input.record);
    if (recordIndex < 0) return false;
    return deps.session.records.slice(recordIndex + 1).every((record) => {
      if (record.type === "assistant_message") return !record.content.trim();
      if (
        record.type === "tool_call" ||
        record.type === "tool_result" ||
        record.type === "api_error"
      )
        return false;
      return (
        record.type !== "user_message" ||
        record.isMeta === true ||
        record.submissionId === input.record.submissionId
      );
    });
  };
  return {
    prepare: (interrupted) => {
      const entries = deps.getEntries();
      const row = entries.findLast((entry) => entry.kind === "user");
      const record = deps.session.records.findLast(
        (entry): entry is UserMessageRecord =>
          entry.type === "user_message" && entry.isMeta !== true,
      );
      if (!row || !record?.submissionId || !record.uuid || row.anchor !== record.uuid) return;
      const records = deps.session.records.filter(
        (entry): entry is UserMessageRecord =>
          entry.type === "user_message" &&
          entry.submissionId === record.submissionId &&
          !entry.isMeta,
      );
      const anchors = new Set(records.map((entry) => entry.uuid));
      const rows = entries.filter((entry) => entry.kind === "user" && anchors.has(entry.anchor));
      // A queued batch takes the id of its first row. A hidden turn owns no visible row.
      if (rows.length !== records.length || rows[0]?.id !== interrupted.turnUserId) return;
      const input = {
        ...interrupted,
        sessionId: deps.session.id,
        row: rows[0],
        record: records[0]!,
        rows,
        records,
      };
      if (canRestore(input)) pending = input;
    },
    finish: (generation) => {
      const input = pending;
      if (!input || input.generation !== generation) return;
      pending = null;
      if (
        deps.turnGuard.active ||
        deps.turnGuard.generation !== generation + 1 ||
        !canRestore(input)
      )
        return;
      if (
        !revokeLastUnansweredUserMessage(deps.session, input.record.submissionId, {
          tailOnly: true,
        })
      )
        return;
      // During image preparation the prompt has no model message yet, so the
      // submission splice has no starting point for its interruption marker.
      const markerIndex = deps.session.messages.indexOf(input.marker);
      if (markerIndex >= 0) deps.session.messages.splice(markerIndex, 1);
      const removed = new Set(input.rows.map((row) => row.id));
      removed.add(input.interruptId);
      deps.setTranscript((entries) => {
        const start = entries.findIndex((row) => row.id === input.turnUserId);
        return entries.filter(
          (row, index) => index < start || (!removed.has(row.id) && row.kind !== "thinking"),
        );
      });
      deps.restoreInput(
        { ...input.row, text: input.rows.map((row) => row.text).join("\n") },
        {
          ...input.record,
          pastedImages: input.records.flatMap((record) => record.pastedImages ?? []),
        },
      );
    },
  };
}
