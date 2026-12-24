import { appendDiagnosticLine, diagnosticPath, isStreamEnabled } from "@/devtools/diagnostics.ts";

/**
 * Process supervision runs during startup, inside the interactive frame and at
 * exit, where any stderr line lands in the user's terminal. Its warnings go only
 * to the opt-in `process-groups` diagnostics stream (`OTHERSIDE_DEBUG_PROCESS_GROUPS`).
 */
export function reportProcessGroupWarning(...parts: unknown[]): void {
  if (!isStreamEnabled("process-groups")) return;
  const line = parts
    .map((part) =>
      part instanceof Error ? part.message : typeof part === "string" ? part : JSON.stringify(part),
    )
    .join(" ");
  appendDiagnosticLine(
    diagnosticPath({ stream: "process-groups" }),
    `${new Date().toISOString()} ${line}`,
  );
}
