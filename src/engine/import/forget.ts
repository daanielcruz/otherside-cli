import {
  type ImportLedger,
  readAllLedgers,
  readLedger,
  withLedgerLock,
  writeLedger,
} from "./ledger.ts";

/**
 * Drops a deleted session from every ledger that names it, as an imported session
 * or as a copy continued from one, so nothing lists, undoes or reuses a session
 * that is gone. A later import of its project brings an imported one back.
 */
export async function forgetDeletedSession(sessionId: string): Promise<void> {
  const directories = readAllLedgers()
    .filter((ledger) => namesSession(ledger, sessionId))
    .map((ledger) => ledger.project.directory);
  for (const directory of directories) {
    await withLedgerLock(directory, async () => {
      const ledger = readLedger(directory);
      if (ledger === null || !namesSession(ledger, sessionId)) return;
      writeLedger({
        ...ledger,
        items: ledger.items.filter((item) => item.sourceId !== sessionId),
        continuations: ledger.continuations.filter(
          (continuation) => continuation.sessionId !== sessionId,
        ),
      });
    });
  }
}

function namesSession(ledger: ImportLedger, sessionId: string): boolean {
  return (
    ledger.items.some((item) => item.sourceId === sessionId) ||
    ledger.continuations.some((continuation) => continuation.sessionId === sessionId)
  );
}
