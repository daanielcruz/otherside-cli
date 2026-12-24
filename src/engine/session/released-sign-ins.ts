import { releaseRemovedSignIns } from "@/engine/accounts/session-sign-in.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";

type BrokerReader = Pick<BrokerHandle, "read">;

/** Records the session's sign-ins as they are now, so a resume opens on them. */
export function saveSessionSignIns(session: Session, broker: BrokerReader): Promise<void> {
  return appendRecord(session, sessionMetaFromBrokerState(session, broker.read(), nowIso()));
}

/**
 * A session fixed to an extra sign-in that is no longer stored cannot send on
 * that provider again. This lets the sign-in go and records the session without
 * it, so the provider runs on its standard sign-in from here on, also after a
 * resume. Says whether anything was let go.
 */
export async function letGoOfRemovedSignIns(
  session: Session,
  broker: BrokerReader,
): Promise<boolean> {
  if (!releaseRemovedSignIns(session)) return false;
  await saveSessionSignIns(session, broker);
  return true;
}
