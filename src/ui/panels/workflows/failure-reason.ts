import type { WorkflowFailureCategory } from "@/engine/background/workflows/runtime/failures.ts";
import { scrubForDebug } from "@/kernel/std/stream/debug-capture.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";

const FAILURE_LABELS: Record<WorkflowFailureCategory, string> = {
  refusal: "refused",
  quota_or_routing: "quota / unavailable",
  error: "error",
  schema: "schema",
  cancelled: "cancelled",
};
export function workflowFailureLabel(category?: WorkflowFailureCategory): string {
  return FAILURE_LABELS[category ?? "error"];
}

export function workflowFailureReason(message = ""): string {
  const firstLine = stripAnsi(message).split(/[\r\n\u2028\u2029]/, 1)[0] ?? "";
  const scrubbed = scrubForDebug(firstLine)
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\/(?:Users|home)\/[^/\s]+/g, "/[home]")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .trim();
  return truncateEllipsis(scrubbed || "No failure reason recorded.", 200);
}
