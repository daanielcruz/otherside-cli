import { type ImportLedger, LEDGER_VERSION, writeLedger } from "../ledger.ts";
import { AGENT_STORE_KIND } from "../source.ts";

/** Records sessions already copied under `directory` as imported, in that project's ledger. */
export function markImported(directory: string, sessionIds: readonly string[]): void {
  const ledger: ImportLedger = {
    version: LEDGER_VERSION,
    source: { kind: AGENT_STORE_KIND, root: "/fixture/source-store" },
    project: {
      sourceFolder: "-fixture-project",
      recordedDirectory: directory,
      directory,
      evidence: "session-cwd",
    },
    runs: [{ kind: "import", at: "2027-01-02T03:04:05.000Z", client: "otherside test" }],
    items: sessionIds.map((sourceId) => ({
      kind: "session",
      sourceId,
      sourceBytes: 1,
      sourceSha256: "0".repeat(64),
      sourceOpenAtCopy: false,
      clientVersions: [],
      unknownRecordKinds: {},
      lastActivityAt: null,
      files: [],
      importedAt: "2027-01-02T03:04:05.000Z",
      state: "imported",
    })),
    continuations: [],
  };
  writeLedger(ledger);
}
