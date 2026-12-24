import type { CompactState } from "@/engine/queue/runtime/compact/orchestration.ts";
import type { UsageSnapshot } from "@/engine/session/compact/token-count.ts";
import type { Session } from "@/engine/session/index.ts";
import type { InjectionQueue } from "@/harness/composer/injections.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import type { BrokerHandle, RequestContext } from "@/kernel/std/types/request.ts";

export interface AgentDeps extends Pick<RequestContext, "sessionMcpInstructions"> {
  broker: BrokerHandle;
  session: Session;
  config: UserConfig;
  getLastUsage?: () => UsageSnapshot | null;
  userInputAvailable?: boolean;
}

/** What the command that opened the turn asks for beyond its text. */
export interface TurnDirective {
  workflowRequested: true;
}

export interface TurnLoopHost {
  cancelled: boolean;
  currentTurnId: string | null;
  /** The prompt the running turn answers; unset before the first turn. */
  currentPromptPosition?: PromptPosition;
  activeAbortController: AbortController | null;
  readonly activeToolAbortControllers: Set<AbortController>;
  readonly injections: InjectionQueue;
  readonly deps: AgentDeps;
  readonly compactState: CompactState;
  readonly sessionAllowedToolPatterns: Set<string>;
  /**
   * Queued user input the turn takes in, asked only after a round of tool results
   * (never when a reply ends or a goal or Stop check runs). It resolves with the
   * input that left its queue for this turn; anything it does not return stays queued.
   */
  readonly pendingUserInputDrainer: (() => Promise<DrainedQueuedMessage[]>) | null;
  cancel(): void;
}
