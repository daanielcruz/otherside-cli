import { appendRecordRaw } from "@/engine/session/append.ts";
import { type UsageStoreDelta, usageRecordFromDelta } from "./store.ts";

/**
 * Writes one request a delegated agent made into the session it works for, as a
 * sidechain usage record: the session file is where every spend fold reads, so
 * the request counts once whichever mode runs the session.
 */
export function appendDelegatedSpend(delta: UsageStoreDelta & { cwd: string }): Promise<void> {
  return appendRecordRaw(
    delta.cwd,
    delta.sessionId,
    usageRecordFromDelta({ ...delta, isSidechain: true }),
  );
}
