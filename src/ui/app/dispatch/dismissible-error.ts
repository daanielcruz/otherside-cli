import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { describeSessionWriteFailure } from "@/engine/transport/errors.ts";
import { errorMessage } from "@/kernel/std/errno.ts";

/**
 * Opens the error panel for a failure that belongs to no failed turn. Dismissing it
 * only closes it: it never revokes, retries or compacts anything.
 */
export type ShowDismissibleError = (meta: ErrorMeta) => void;

/**
 * Queued input a promotion failed to send, as when its records cannot be written.
 * Nothing was accepted, so it stays queued; retrying from the panel would start a
 * turn without it, so dismissing is the only action.
 */
export function unsentQueuedInputError(error: unknown): ErrorMeta {
  const failure = describeFailure(error);
  return dismissibleError({
    title: "Queued input was not sent",
    summary: `It is still queued: ${failure.summary}`,
    detail: failure.detail,
  });
}

/** A failure no turn handled, shown instead of ending the process. */
export function unhandledFailureError(error: unknown): ErrorMeta {
  const failure = describeFailure(error);
  return dismissibleError({
    title: "Something went wrong",
    summary: failure.summary,
    detail: failure.detail,
  });
}

/**
 * Runs work no caller awaits. A failure that escapes it reaches the error panel
 * instead of becoming an unhandled rejection, which would end the process.
 */
export function showEscapedFailure(work: Promise<unknown>, show: ShowDismissibleError): void {
  work.catch((error: unknown) => show(unhandledFailureError(error)));
}

function dismissibleError(text: { title: string; summary: string; detail: string }): ErrorMeta {
  return {
    source: "turn-loop",
    errorClass: "other",
    modal: true,
    retryable: false,
    title: text.title,
    summary: text.summary,
    rawDetail: text.detail,
    actions: [{ id: "cancel", label: "Dismiss" }],
  };
}

// A session file the disk refused says what to fix; anything else shows its own message.
function describeFailure(error: unknown): { summary: string; detail: string } {
  const sessionWrite = describeSessionWriteFailure(error);
  if (sessionWrite) return sessionWrite;
  const message = errorMessage(error);
  return { summary: message, detail: message };
}
