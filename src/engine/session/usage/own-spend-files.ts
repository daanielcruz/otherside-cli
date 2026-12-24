import { importedSessionMarks } from "@/engine/import/ledger.ts";
import { listSessionFileRefs, type SessionFileRef } from "@/engine/session/paths.ts";

/** Session files whose usage this client spent: an imported session's figures stay on the import. */
export function ownSpendSessionFiles(): SessionFileRef[] {
  const imported = importedSessionMarks();
  return listSessionFileRefs().filter((ref) => !imported.has(ref.id));
}
