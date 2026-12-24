import { findModel } from "@/engine/model/catalog.ts";
import { formatDuration } from "@/kernel/std/text/format.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/**
 * What a session's main request is waiting on, published once a wait has lasted
 * `WAIT_VISIBLE_AFTER_MS` and cleared the moment data arrives. Readers count the
 * elapsed time from `since`; the state itself is refreshed only every
 * `WAIT_REFRESH_MS`, so a slow link carries one small update per wait, not a clock.
 */
export const WAIT_PHASES = ["sending", "awaiting_response", "stalled", "retry_wait"] as const;
export type WaitPhase = (typeof WAIT_PHASES)[number];

export interface RetryWait {
  /** The attempt that failed, counted from 1. */
  attempt: number;
  /** The attempts this failure may use in all. */
  maxAttempts: number;
  /** When the next attempt starts, epoch ms. */
  nextAttemptAt: number;
}

export interface TurnWait {
  phase: WaitPhase;
  /** When this phase began, epoch ms. */
  since: number;
  provider: string;
  model: string;
  /** For `stalled`: what of the reply had arrived before it stopped. */
  received?: { text: boolean; thinking: boolean; toolCall: boolean };
  /** The last failure's retry, kept until the retried attempt sends data. */
  retry?: RetryWait;
  /** The state as one plain sentence, with the elapsed time as of `at`. */
  message: string;
  /** When `message` was written, epoch ms. */
  at: number;
}

export const WAIT_VISIBLE_AFTER_MS = 2_000;
export const WAIT_REFRESH_MS = 15_000;
const WAIT_CHECK_MS = 1_000;

type WaitListener = (sessionId: string) => void;

const visibleWaits = new Map<string, TurnWait>();
const listeners = new Set<WaitListener>();
const interruptedWaits = new Map<string, TurnWait>();

export function currentWait(sessionId: string): TurnWait | undefined {
  return visibleWaits.get(sessionId);
}

export function subscribeWaits(listener: WaitListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The wait a cancelled request was in when it stopped, handed out once. */
export function takeInterruptedWait(sessionId: string): TurnWait | undefined {
  const wait = interruptedWaits.get(sessionId);
  interruptedWaits.delete(sessionId);
  return wait;
}

function publish(sessionId: string, wait: TurnWait | undefined): void {
  if (wait === undefined) {
    if (!visibleWaits.delete(sessionId)) return;
  } else {
    visibleWaits.set(sessionId, wait);
  }
  for (const listener of listeners) listener(sessionId);
}

function modelLabel(provider: string, model: string): string {
  if (!isProviderId(provider)) return model;
  return findModel({ provider, model })?.displayName ?? model;
}

/** The wait as a sentence, its elapsed time read at `now`. */
export function waitSentence(wait: Omit<TurnWait, "message" | "at">, now: number): string {
  const model = modelLabel(wait.provider, wait.model);
  const elapsed = formatDuration(Math.max(0, now - wait.since));
  const attempt = wait.retry
    ? ` (attempt ${wait.retry.attempt + 1} of ${wait.retry.maxAttempts})`
    : "";
  switch (wait.phase) {
    case "sending":
      return `Sending the request to ${model}${attempt}: ${elapsed}.`;
    case "awaiting_response":
      return `Waiting for ${model} to start answering${attempt}: ${elapsed}.`;
    case "stalled": {
      const hint = wait.received?.toolCall
        ? " It is still writing a tool call."
        : wait.received?.text
          ? " It may be preparing a long tool call."
          : wait.received?.thinking
            ? " It may still be thinking."
            : "";
      return `Waiting for ${model}: no data for ${elapsed}.${hint}`;
    }
    case "retry_wait": {
      const retry = wait.retry;
      if (retry === undefined) return `Waiting to send the request to ${model} again.`;
      const inSeconds = Math.max(0, Math.ceil((retry.nextAttemptAt - now) / 1_000));
      return `The request to ${model} failed (attempt ${retry.attempt} of ${retry.maxAttempts}). Trying again in ${inSeconds} s.`;
    }
  }
}

/** How a wait that a cancel ended is written into the session for later reading. */
export function interruptedWaitText(wait: TurnWait, now: number): string {
  const model = modelLabel(wait.provider, wait.model);
  const elapsed = formatDuration(Math.max(0, now - wait.since));
  switch (wait.phase) {
    case "sending":
      return `Interrupted while sending the request to ${model}, after ${elapsed}.`;
    case "awaiting_response":
      return `Interrupted after waiting ${elapsed} for ${model} to start answering.`;
    case "stalled":
      return `Interrupted after ${elapsed} with no data from ${model}; its reply had started.`;
    case "retry_wait":
      return `Interrupted while waiting to send the request to ${model} again.`;
  }
}

type Received = NonNullable<TurnWait["received"]>;

/**
 * Follows one request's attempts and publishes the wait it is in. Data is
 * reported per chunk, so a report only stamps a time; a slow interval decides
 * what is visible.
 */
export class RequestWaitTracker {
  private phase: WaitPhase | "streaming" = "awaiting_response";
  private since = Date.now();
  private retry: RetryWait | undefined;
  private received: Received = { text: false, thinking: false, toolCall: false };
  private published: TurnWait | undefined;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly ctx: RequestContext) {
    this.timer = setInterval(() => this.review(), WAIT_CHECK_MS);
    this.timer.unref?.();
    attemptProgressListeners.set(ctx, (progress) => {
      if (progress === "sending") this.enter("sending");
      else if (progress === "sent") {
        if (this.phase === "sending") this.enter("awaiting_response");
      } else this.data();
    });
  }

  /** A new attempt goes out; a retry keeps its count on show until data arrives. */
  attemptStarted(): void {
    this.received = { text: false, thinking: false, toolCall: false };
    this.enter("awaiting_response");
  }

  /** What arrived: data proves the reply is moving; its kind shapes a later hint. */
  event(kind: string): void {
    if (kind === "text_delta") this.received.text = true;
    else if (kind === "thinking_delta") this.received.thinking = true;
    else if (kind === "tool_call_start") this.received.toolCall = true;
    else if (kind === "tool_call_complete") this.received.toolCall = false;
    this.data();
  }

  retryWaiting(retry: RetryWait): void {
    this.retry = retry;
    this.enter("retry_wait");
  }

  /** The request ended; a cancel keeps the wait it was in for the session to record. */
  finish(cancelled: boolean): void {
    clearInterval(this.timer);
    attemptProgressListeners.delete(this.ctx);
    const now = Date.now();
    const phase = this.visiblePhase(now);
    if (cancelled && phase !== null) {
      interruptedWaits.set(this.ctx.sessionId, this.snapshot(phase, now));
    }
    this.clear();
  }

  private data(): void {
    this.since = Date.now();
    this.retry = undefined;
    if (this.phase === "streaming") return;
    this.phase = "streaming";
    this.clear();
  }

  private enter(phase: WaitPhase): void {
    this.phase = phase;
    this.since = Date.now();
    this.clear();
    if (phase === "retry_wait") this.review();
  }

  private clear(): void {
    if (this.published === undefined) return;
    this.published = undefined;
    publish(this.ctx.sessionId, undefined);
  }

  /** The wait as readers should see it now, or null while it is too short to show. */
  private visiblePhase(now: number): WaitPhase | null {
    const phase = this.phase === "streaming" ? "stalled" : this.phase;
    // A retry is shown however short, with its count against the real bound.
    if (phase === "retry_wait") return phase;
    return now - this.since >= WAIT_VISIBLE_AFTER_MS ? phase : null;
  }

  private review(): void {
    const now = Date.now();
    const phase = this.visiblePhase(now);
    if (phase === null) return;
    if (this.published?.phase === phase && now - this.published.at < WAIT_REFRESH_MS) return;
    if (this.phase === "streaming") this.phase = "stalled";
    this.published = this.snapshot(phase, now);
    publish(this.ctx.sessionId, this.published);
  }

  private snapshot(phase: WaitPhase, now: number): TurnWait {
    const wait = {
      phase,
      since: this.since,
      provider: this.ctx.provider,
      model: this.ctx.model,
      ...(phase === "stalled" ? { received: { ...this.received } } : {}),
      ...(phase !== "stalled" && this.retry ? { retry: { ...this.retry } } : {}),
    };
    return { ...wait, message: waitSentence(wait, now), at: now };
  }
}

/** What a transport can say about one attempt: it is uploading, it finished uploading, data arrived. */
export type AttemptProgress = "sending" | "sent" | "data";

const attemptProgressListeners = new WeakMap<RequestContext, (progress: AttemptProgress) => void>();

/** Called by a provider's transport; a request nobody tracks ignores it. */
export function reportAttemptProgress(ctx: RequestContext, progress: AttemptProgress): void {
  attemptProgressListeners.get(ctx)?.(progress);
}
