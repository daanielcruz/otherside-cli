import type { SessionNews, WorkReply, WorkStep } from "@/engine/voice/conversation/contract.ts";
import { spokenRequestWords } from "@/engine/voice/voice-chat.ts";
import {
  type ModelCatalog,
  modelCatalogResponse,
  type ReportedStep,
  type RunStatus,
  readWorkMessage,
  requestedHistorySteps,
  type StateUpdate,
  stateUpdateResponse,
  type WorkMessage,
} from "./tunnel-wire.ts";
import type { TunnelCall, TunnelReply } from "./wire.ts";

/** The most recent user/model exchanges the voice is given at start by default. */
export const HISTORY_EXCHANGE_LIMIT = 20;
const HISTORY_STEPS_PER_EXCHANGE = 20;
export const HISTORY_MIN_BYTES = 32_000;
const HISTORY_BYTES_PER_EXCHANGE = 1_600;
export const HISTORY_TEXT_LIMIT = 6_000;
const ERROR_TEXT_LIMIT = 2_000;
export const TOOL_ARGUMENTS_LIMIT = 2_000;
export const MESSAGE_TEXT_LIMIT = 8_000;

const STATUS_OK = { code: 0, message: "" };
const STATUS_CANCELLED = { code: 1, message: "context canceled" };
const STATUS_NOT_SUPPORTED = { code: 12, message: "not supported" };
const CUT_MARKER = " [...] ";

/** One earlier line of the session, as the voice is told of it. */
export interface HistoryLine {
  speaker: "user" | "model";
  text: string;
}

export interface AgentTunnelOptions {
  trajectoryId: string;
  catalog: ModelCatalog;
  history(): readonly HistoryLine[];
  send(reply: TunnelReply): void;
  /** The voice hands work to the session; the id names it in the replies that follow. */
  onWork(id: string, message: WorkMessage): void;
  onCancelWork(): void;
}

/** Keeps the head and the tail of a text longer than the limit. */
export function clipText(text: string, limit: number): string {
  const characters = Array.from(text.trim());
  if (characters.length <= limit) return characters.join("");
  const half = Math.floor(limit / 2);
  return `${characters.slice(0, half).join("")}${CUT_MARKER}${characters.slice(-half).join("")}`;
}

function seedUserText(text: string): string {
  if (text.includes("<talker_agent_context>") || text.includes("<voice_instructions>")) {
    return spokenRequestWords(text) || text.trim();
  }
  return text.trim();
}

interface RawExchange {
  user: string[];
  model: string[];
}

/**
 * Reduces session history into recent alternating user/model exchanges within the service's
 * exchange and byte budget, dropping orphan model lines and stale markup wrappers.
 */
export function seedHistory(
  lines: readonly HistoryLine[],
  requestedSteps: number | null,
  includePending = false,
): ReportedStep[] {
  if (requestedSteps === 0) return [];
  const maxExchanges =
    requestedSteps === null
      ? HISTORY_EXCHANGE_LIMIT
      : Math.max(1, Math.floor(requestedSteps / HISTORY_STEPS_PER_EXCHANGE));
  let remainingBytes = Math.max(HISTORY_MIN_BYTES, HISTORY_BYTES_PER_EXCHANGE * maxExchanges);

  const exchanges: RawExchange[] = [];
  for (const line of lines) {
    if (line.speaker === "user") {
      const text = seedUserText(line.text);
      if (text === "") continue;
      const last = exchanges.at(-1);
      if (!last || last.model.length > 0) exchanges.push({ user: [text], model: [] });
      else last.user.push(text);
      continue;
    }
    const text = line.text.trim();
    const last = exchanges.at(-1);
    if (text === "" || !last) continue;
    last.model.push(text);
  }

  const kept: Array<{ user: string; model: string | null }> = [];
  for (let index = exchanges.length - 1; index >= 0 && kept.length < maxExchanges; index -= 1) {
    const exchange = exchanges[index];
    if (!exchange) continue;
    const pending = exchange.model.length === 0;
    if (pending && (!includePending || index !== exchanges.length - 1)) continue;
    const user = clipText(exchange.user.join("\n"), HISTORY_TEXT_LIMIT);
    const model = pending ? null : clipText(exchange.model.join("\n\n"), HISTORY_TEXT_LIMIT);
    remainingBytes -=
      Buffer.byteLength(user, "utf8") + (model === null ? 0 : Buffer.byteLength(model, "utf8"));
    if (remainingBytes < 0) break;
    kept.push({ user, model });
  }
  kept.reverse();

  const steps: ReportedStep[] = [];
  for (const exchange of kept) {
    steps.push({ status: "DONE", userInput: { text: exchange.user, tags: [] } });
    if (exchange.model !== null) {
      steps.push({ status: "DONE", modelResponse: { text: exchange.model, toolNames: [] } });
    }
  }
  return steps;
}

interface TurnSteps {
  composingIndex: number | null;
  toolIndices: Map<string, number>;
}

interface PendingWork extends TurnSteps {
  message: WorkMessage;
}

interface SessionTurn extends TurnSteps {
  replied: boolean;
  error: string | null;
}

/**
 * Answers the calls the voice service makes through the stream from the session's own
 * state: its history at start, the model list, a request for work and its progress, a
 * cancellation, and typed session turns beside the call. Every report states what the
 * session did, under the session's own names.
 */
export class AgentTunnel {
  private stateCall: number | null = null;
  private stepCount = 0;
  private cancelling = false;
  private sessionRunning = false;
  private sessionTurn: SessionTurn | null = null;
  private readonly pending = new Map<string, PendingWork>();

  constructor(private readonly options: AgentTunnelOptions) {}

  /** Whether the service still listens for the session's state. */
  get subscribed(): boolean {
    return this.stateCall !== null;
  }

  handle(call: TunnelCall): void {
    const { callId, start } = call;
    if (start === null) {
      if (callId !== this.stateCall) return;
      this.stateCall = null;
      this.options.send({ callId, end: STATUS_CANCELLED });
      return;
    }
    switch (start.method) {
      case "STREAM_AGENT_STATE_UPDATES":
        this.stateCall = callId;
        this.sendHistory(requestedHistorySteps(start.request));
        return;
      case "GET_CASCADE_MODEL_CONFIG_DATA":
        this.answer(callId, modelCatalogResponse(this.options.catalog));
        return;
      case "SEND_USER_CASCADE_MESSAGE": {
        const message = readWorkMessage(start.request);
        const id = `voice-work-${callId}`;
        this.pending.set(id, { message, composingIndex: null, toolIndices: new Map() });
        this.answer(callId, Buffer.alloc(0));
        this.update({});
        this.options.onWork(id, message);
        return;
      }
      case "CANCEL_CASCADE_INVOCATION":
        this.answer(callId, Buffer.alloc(0));
        if (this.pending.size === 0) return;
        this.cancelling = true;
        this.update({});
        this.options.onCancelWork();
        return;
      // Nothing is granted, denied or answered by speech: a prompt stays on the screen.
      default:
        this.options.send({ callId, end: STATUS_NOT_SUPPORTED });
    }
  }

  /** What the session does beside the voice's requests while the call runs. */
  reportSession(news: SessionNews): void {
    switch (news.kind) {
      case "activity": {
        if (news.running) {
          if (this.sessionRunning) return;
          this.sessionRunning = true;
          if (this.pending.size === 0) this.update({});
          return;
        }
        const wasRunning = this.sessionRunning;
        const turn = this.sessionTurn;
        this.sessionRunning = false;
        this.sessionTurn = null;
        if (this.pending.size > 0) return;
        if (turn !== null) {
          if (turn.error !== null) {
            this.update({ error: { message: clipText(turn.error, ERROR_TEXT_LIMIT) } });
          } else {
            this.update({ termination: "NO_TOOL_CALL" });
          }
          this.update({});
          return;
        }
        if (wasRunning) this.update({});
        return;
      }
      case "message":
        this.sessionRunning = true;
        this.sessionTurn = {
          composingIndex: null,
          toolIndices: new Map(),
          replied: false,
          error: null,
        };
        this.reportAt(this.newIndex(), {
          status: "DONE",
          userInput: { text: clipText(news.text, MESSAGE_TEXT_LIMIT), tags: [] },
        });
        return;
      case "step":
        if (!this.sessionTurn || this.pending.size > 0) return;
        if (
          news.step.kind === "message" &&
          news.step.text.trim() !== "" &&
          news.step.tools.length === 0
        ) {
          this.sessionTurn.replied = true;
        }
        this.reportStep(this.sessionTurn, news.step);
        return;
      case "answer":
        if (!this.sessionTurn || this.pending.size > 0) return;
        if (news.failed) {
          this.sessionTurn.error = news.text;
        } else if (!this.sessionTurn.replied && news.text.trim() !== "") {
          this.sessionTurn.replied = true;
          this.reportStep(this.sessionTurn, { kind: "message", text: news.text, tools: [] });
        }
        return;
    }
  }

  /** What the session reports about work the voice handed over. */
  workReply(id: string, reply: WorkReply): void {
    const work = this.pending.get(id);
    if (!work || reply.kind === "progress" || reply.kind === "joinedOthersWork") return;
    if (reply.kind === "step") {
      this.reportStep(work, reply.step, work.message);
      return;
    }
    this.pending.delete(id);
    const cancelled = this.cancelling;
    if (this.pending.size > 0) {
      this.update({});
      return;
    }
    this.cancelling = false;
    this.sessionRunning = false;
    this.sessionTurn = null;
    // Nothing to add ends the run as an answer does, with no step of its own.
    const failed = reply.kind === "final" && reply.failed === true;
    if (cancelled) this.update({ termination: "USER_CANCELED" });
    else if (failed) this.update({ error: { message: clipText(reply.text, ERROR_TEXT_LIMIT) } });
    else this.update({ termination: "NO_TOOL_CALL" });
    this.update({});
  }

  private status(): RunStatus {
    if (this.pending.size > 0) return this.cancelling ? "CANCELING" : "RUNNING";
    return this.sessionRunning ? "RUNNING" : "IDLE";
  }

  private answer(callId: number, response: Buffer): void {
    this.options.send({ callId, response });
    this.options.send({ callId, end: STATUS_OK });
  }

  private update(parts: Pick<StateUpdate, "termination" | "steps" | "error">): void {
    if (this.stateCall === null) return;
    this.options.send({
      callId: this.stateCall,
      response: stateUpdateResponse({
        trajectoryId: this.options.trajectoryId,
        status: this.status(),
        ...parts,
      }),
    });
  }

  private sendHistory(requested: number | null): void {
    const steps = seedHistory(this.options.history(), requested, this.sessionRunning);
    this.stepCount = steps.length;
    this.update({
      steps: { changed: steps.map((step, index) => ({ index, step })), total: steps.length },
    });
  }

  private reportStep(turn: TurnSteps, step: WorkStep, message?: WorkMessage): void {
    switch (step.kind) {
      case "accepted":
        if (!message) return;
        this.reportAt(this.newIndex(), {
          status: "DONE",
          userInput: { text: message.text, tags: message.tags },
        });
        return;
      case "composing":
        turn.composingIndex = this.newIndex();
        this.reportAt(turn.composingIndex, { status: "GENERATING" });
        return;
      case "message":
        turn.composingIndex ??= this.newIndex();
        this.reportAt(turn.composingIndex, {
          status: "DONE",
          modelResponse: {
            text: clipText(step.text, MESSAGE_TEXT_LIMIT),
            toolNames: step.tools,
          },
        });
        return;
      case "tool": {
        const index = turn.toolIndices.get(step.id) ?? this.newIndex();
        turn.toolIndices.set(step.id, index);
        const toolCall = {
          name: step.name,
          argumentsJson: clipText(JSON.stringify(step.input ?? {}), TOOL_ARGUMENTS_LIMIT),
        };
        this.reportAt(
          index,
          step.done
            ? { status: "DONE", toolCall, toolTitle: { prefix: "", text: step.title } }
            : { status: "PENDING", toolCall },
        );
      }
    }
  }

  private newIndex(): number {
    this.stepCount += 1;
    return this.stepCount - 1;
  }

  private reportAt(index: number, step: ReportedStep): void {
    this.update({ steps: { changed: [{ index, step }], total: this.stepCount } });
  }
}
