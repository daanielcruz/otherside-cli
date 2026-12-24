import { isMcpCallEntry } from "@/ui/transcript/mcp-call-group.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";

/**
 * Whether the entry still reads differently on every paint. A running sync tool derives
 * its elapsed readout and its pulsing bullet from the clock, and a sync agent task keeps
 * feeding its row, and so does a slash-command skill whose fork is still running, so none
 * of them is finished text: committing it to the document would mean rewriting the
 * document to correct one row on every update — and once the history outgrows the
 * screen, each rewrite physically strands a ghost copy in scrollback.
 * A call still waiting for its turn or its prompt is not finished either: it will
 * read as running, then as its result.
 * Backgrounded agent rows are NOT in flight: they settle at launch with a frozen
 * projection (their ticking lives in the footer bullets), so they never hold the
 * text after them out of the document.
 */
function isInFlight(entry: SettledEntry): boolean {
  if (entry.kind === "skill") return entry.isActive === true;
  if (entry.kind === "bash_input") return entry.elapsedMs !== undefined;
  if (entry.kind !== "tool") return false;
  const { data } = entry;
  return (
    data.elapsedMs !== undefined ||
    data.taskRunning === true ||
    (data.status === "queued" && data.isBackgrounded !== true)
  );
}

/** Where the document ends — the first changing entry holds back everything after it. */
function inFlightBoundary(entries: readonly SettledEntry[]): number {
  const index = entries.findIndex(isInFlight);
  return index === -1 ? entries.length : index;
}

/**
 * Where a conversation that can still add calls ends. A trailing MCP run can still
 * gain calls, and the round's results can still be restamped before the next request,
 * so the whole run stays live rather than rewriting native scrollback per call.
 */
function growingBoundary(entries: readonly SettledEntry[]): number {
  let boundary = inFlightBoundary(entries);
  if (boundary < entries.length && !isMcpCallEntry(entries[boundary])) return boundary;
  while (boundary > 0 && isMcpCallEntry(entries[boundary - 1])) boundary -= 1;
  return boundary;
}

function prefix(entries: readonly SettledEntry[], boundary: number): readonly SettledEntry[] {
  return boundary === entries.length ? entries : entries.slice(0, boundary);
}

export function settledEntriesOf(entries: readonly SettledEntry[]): readonly SettledEntry[] {
  return prefix(entries, growingBoundary(entries));
}

/** The settled entries of a conversation that has ended: nothing can join its last MCP run. */
export function settledEntriesOfEnded(entries: readonly SettledEntry[]): readonly SettledEntry[] {
  return prefix(entries, inFlightBoundary(entries));
}

export function isSettledAppend(
  current: readonly SettledEntry[],
  next: readonly SettledEntry[],
): boolean {
  if (next.length < current.length) return false;
  for (let index = 0; index < current.length; index++) {
    const previousEntry = current[index];
    const nextEntry = next[index];
    if (previousEntry === nextEntry) continue;
    if (JSON.stringify(previousEntry) !== JSON.stringify(nextEntry)) return false;
  }
  return true;
}
