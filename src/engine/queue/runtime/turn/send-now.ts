import { moveForegroundMcpCallsToBackground } from "@/engine/mcp/auto-background.ts";

/** How often a send-now request looks again while it waits for a safe point. */
export const SEND_NOW_RECHECK_MS = 200;
/** Looks a running tool that cannot move to the background gets before the turn is cut. */
const UNMOVABLE_GRACE_TICKS = 2;
/** Looks a request gets to see queued input arrive, as a draft sent with it queues. */
const ARRIVAL_TICKS = 1;

/** The plain prompts waiting for the running turn; commands wait for their own turn. */
export interface WaitingPrompts {
  count: number;
  /** One of them is not ready to go yet: its prompt hooks still run. */
  unsettled: boolean;
}

export interface SendNowDeps {
  /** The running turn's generation, or null while no turn runs. */
  liveTurnGeneration: () => number | null;
  waitingPrompts: () => WaitingPrompts;
  /** Whether the turn is running tools rather than streaming its reply. */
  toolsRunning: () => boolean;
  /**
   * Whether a permission prompt waits on the user. Its call has not started, so
   * there is nothing to move, and cutting the turn would strand the prompt.
   */
  permissionPending: () => boolean;
  /**
   * Moves the main conversation's running calls other than MCP calls to the
   * background; false when there is nothing to move.
   */
  backgroundCurrentTool: () => boolean;
  /**
   * Ends the turn where it stands, keeping the reply streamed so far and adding no
   * interruption notice, so what is queued goes next as a turn of its own.
   */
  endTurnForQueuedInput: () => void;
  schedule?: (callback: () => void, ms: number) => () => void;
}

interface SendNowRequest {
  generation: number;
  arrivalTicks: number;
  graceTicks: number;
  cancelTimer: (() => void) | null;
}

/**
 * Sending the queue now: while a turn runs, the queued prompts go now instead of
 * at the turn's next boundary. It is the only thing that moves a running tool
 * aside for them; a prompt queued with plain Enter waits for the tool to finish. A
 * prompt whose hooks still run is waited for, and so is an open permission
 * prompt. Every running tool that can move goes to the background, so the turn
 * reaches its next boundary and takes the prompts in there; one that cannot move
 * gets a short grace before the turn is cut. A streaming reply is cut at once,
 * keeping what it already said. The request lapses when its turn ends or nothing
 * is left to send. Answers whether a turn was running to send into.
 */
export function createSendNow(deps: SendNowDeps): () => boolean {
  const schedule =
    deps.schedule ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    });
  let request: SendNowRequest | null = null;

  const stop = (): void => {
    request?.cancelTimer?.();
    request = null;
  };

  const lookAgain = (current: SendNowRequest): void => {
    current.cancelTimer = schedule(() => {
      current.cancelTimer = null;
      look();
    }, SEND_NOW_RECHECK_MS);
  };

  // Queued messages are on their way in: a running MCP call of the main
  // conversation moves aside for them too, and says so in its result.
  const moveRunningCalls = (): boolean => {
    const movedMcpCall = moveForegroundMcpCallsToBackground();
    return deps.backgroundCurrentTool() || movedMcpCall;
  };

  /** What the request does on this look: wait for the next one, lapse, or cut the turn. */
  const decide = (current: SendNowRequest): "wait" | "lapse" | "cut" => {
    if (deps.liveTurnGeneration() !== current.generation) return "lapse";
    const prompts = deps.waitingPrompts();
    if (prompts.count === 0) {
      if (current.arrivalTicks >= ARRIVAL_TICKS) return "lapse";
      current.arrivalTicks += 1;
      return "wait";
    }
    if (prompts.unsettled) return "wait";
    if (deps.permissionPending()) return "wait";
    if (!deps.toolsRunning()) return "cut";
    if (moveRunningCalls()) return "wait";
    if (current.graceTicks >= UNMOVABLE_GRACE_TICKS) return "cut";
    current.graceTicks += 1;
    return "wait";
  };

  const look = (): void => {
    const current = request;
    if (current === null) return;
    const decision = decide(current);
    if (decision === "wait") {
      lookAgain(current);
      return;
    }
    stop();
    if (decision === "cut") deps.endTurnForQueuedInput();
  };

  return () => {
    const generation = deps.liveTurnGeneration();
    if (generation === null) return false;
    stop();
    request = { generation, arrivalTicks: 0, graceTicks: 0, cancelTimer: null };
    look();
    return true;
  };
}
