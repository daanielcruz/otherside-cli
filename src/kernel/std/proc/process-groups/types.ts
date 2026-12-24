export interface ProcessIdentity {
  pid: number;
  started: string;
}

export interface ProcessRow extends ProcessIdentity {
  parent: number;
  group: number;
  zombie: boolean;
  stopped: boolean;
  /** Lowercased executable name. */
  name: string;
}

/** One reading of the system, shared by every decision of a sweep. */
export interface ProcessSnapshot {
  /** When the reading began: what started after that is missing from it. */
  takenAt: number;
  table: readonly ProcessRow[];
  /** The ownership marker each process carries, when its environment is readable. */
  markers: ReadonlyMap<number, string> | null;
  /** Other live runtimes and everything below them: never another runtime's to stop. */
  spared: ReadonlySet<number>;
}

/**
 * `command` groups run to completion and are watched continuously so a descendant
 * is captured before its parent exits; `service` groups (servers, monitors) live
 * for the session and are verified only when they exit or are stopped.
 */
export const GROUP_KINDS = ["command", "service"] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

export interface GroupOwnership {
  ownerId?: string | undefined;
  sessionId?: string | undefined;
  command?: string | undefined;
  kind?: GroupKind | undefined;
}

export interface OwnedProcessGroup {
  pgid: number;
  ownerId: string | null;
  sessionId: string;
  startedAt: number;
  command: string;
  kind: GroupKind;
  leaderStart: string | null;
  /** Environment token every descendant inherits, so one that left the group stays provably ours. */
  marker: string | null;
  /** When the leader exited, on the clock `ps` uses; a process carrying the marker counts only if it started by then. */
  leaderEndedAt: number | null;
  members: Map<number, ProcessIdentity>;
  /** When a reading last found nothing of it; only a reading begun after that proves it gone. */
  emptySince?: number | undefined;
  exitGate?: string | undefined;
}
