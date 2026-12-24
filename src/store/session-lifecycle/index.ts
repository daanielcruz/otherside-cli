import type { SessionMetaRecord } from "@/engine/session/index.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";

// Session-lifecycle state owned outside the render root: the pending broker meta
// and a flag that suppresses broker persistence while a rewind/resume rewrites the session.
export const suppressBrokerPersistenceRef: MutableRef<boolean> = { current: false };
export const pendingBrokerMetaRef: MutableRef<SessionMetaRecord | null> = { current: null };
