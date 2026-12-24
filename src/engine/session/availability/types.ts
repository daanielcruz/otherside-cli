import type {
  ConnectingServer,
  FailedServer,
  ServerInstruction,
} from "@/kernel/std/types/availability-notice.ts";

/** What ToolSearch can load for a conversation, in the order it is announced. */
export interface LoadableTools {
  /** Bundled tools, in catalog order. */
  readonly builtin: readonly string[];
  /** Tools a connected server offers, in name order. */
  readonly server: readonly string[];
}

/** Where the session's servers stand, in name order. */
export interface ServerStanding {
  readonly connecting: readonly ConnectingServer[];
  readonly failed: readonly FailedServer[];
}

/**
 * What a conversation can load and must know about its servers right now. A
 * part that is absent is not this conversation's to announce: what it heard of
 * it before still stands.
 */
export interface CurrentAvailability {
  readonly tools?: LoadableTools;
  readonly servers?: ServerStanding;
  readonly instructions?: readonly ServerInstruction[];
}
