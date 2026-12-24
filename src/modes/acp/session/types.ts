import type { Agent } from "@/engine/queue/index.ts";
import type { Session } from "@/engine/session/record/state.ts";
import type { NamespacedMcpRuntime } from "@/kernel/mcp/runtime/manager.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import type { SessionContext } from "./context.ts";

export interface OpenSession {
  session: Session;
  agent: Agent;
  broker: Broker;
  mcp: NamespacedMcpRuntime;
  /** How full the context window is, as the client was last told. */
  context: SessionContext;
  /** A title was asked for, or the session came with a conversation it is already named by. */
  titleAttempted: boolean;
}
