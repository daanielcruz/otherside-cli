import { randomUUID } from "node:crypto";
import { ExtRefusal } from "./refusal.ts";
import type { ExtOperation } from "./types.ts";

const MAX_RUNNING_OPERATIONS = 8;
const FINISHED_KEPT_MS = 60_000;
const PROGRESS_INTERVAL_MS = 100;
const EXPIRED_MESSAGE = "Timed out waiting for the browser.";

export type OperationWaitPrompt = NonNullable<ExtOperation["wait"]>;

/** What an operation waits on the person for, until when, and who takes what they paste. */
export interface OperationWait {
  prompt: OperationWaitPrompt;
  /** On the store's clock; a wait still open then ends the operation `expired`. */
  deadline: number;
  /** Checks pasted input: a sentence refuses it and the wait goes on; nothing accepts it. */
  accept?: (input: string) => Promise<string | undefined>;
}

/** What the work of an operation is handed: where to report, and what tells it to stop. */
export interface OperationProgress {
  readonly signal: AbortSignal;
  step(step: string, progress?: { done: number; total: number }): void;
  /** The operation reads `waiting` with the prompt until `resume`. */
  wait(wait: OperationWait): void;
  /** Back to `running` at this step. */
  resume(step: string): void;
}

export interface OperationSpec {
  area: string;
  action: string;
  /** The rows the work is about; each has at most one operation at a time. */
  rowIds?: string[];
  directory?: string | undefined;
  title: string;
  step?: string;
  progress?: { done: number; total: number };
  cancellable: boolean;
  reload: boolean;
  /** The work; its result is the final sentence. A throw ends the operation `failed`. */
  run(progress: OperationProgress): Promise<{ message: string }>;
  /** Stops work the abort signal cannot reach on its own, such as a connection being opened. */
  stop?(): Promise<void>;
}

/** Why an operation could not do what it was asked, in a sentence and its scrubbed detail. */
export class OperationFailure extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

interface OpenWait extends OperationWait {
  /** Pasted input is being checked; a second submission is refused meanwhile. */
  checking: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface Running {
  operation: ExtOperation;
  spec: OperationSpec;
  controller: AbortController;
  begin: () => void;
  settled: Promise<void>;
  finishedAt?: number;
  notifiedAt: number;
  waiting?: OpenWait | undefined;
  /** The work was stopped because its wait outlived the deadline. */
  expired?: boolean;
}

function isFinal(operation: ExtOperation): boolean {
  return operation.status !== "running" && operation.status !== "waiting";
}

/**
 * The long-running work of one connection. Each operation reports every change through
 * `notify`, is cancelled on request, and is cancelled when the connection closes.
 */
export class OperationStore {
  private readonly operations = new Map<string, Running>();
  private closed = false;

  constructor(
    private readonly notify: (operation: ExtOperation) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Files the operation; its work starts when `begin` is called, after the reply that names it. */
  start(spec: OperationSpec): { operation: ExtOperation; begin: () => void } {
    const active = [...this.operations.values()].filter((entry) => !isFinal(entry.operation));
    const busy = spec.rowIds?.map((rowId) => this.activeFor(rowId)).find(Boolean);
    if (busy)
      throw new ExtRefusal("busy", `${busy.title} is already in progress.`, {
        operationId: busy.id,
      });
    if (active.length >= MAX_RUNNING_OPERATIONS)
      throw new ExtRefusal("too_many_operations", "Wait for a running operation to finish.");
    const operation: ExtOperation = {
      id: `op_${randomUUID()}`,
      area: spec.area,
      action: spec.action,
      ...(spec.rowIds?.length === 1 ? { rowId: spec.rowIds[0] } : {}),
      ...(spec.rowIds?.length ? { rowIds: [...spec.rowIds] } : {}),
      ...(spec.directory !== undefined ? { directory: spec.directory } : {}),
      title: spec.title,
      status: "running",
      ...(spec.step !== undefined ? { step: spec.step } : {}),
      ...(spec.progress !== undefined ? { progress: spec.progress } : {}),
      cancellable: spec.cancellable,
      reload: spec.reload,
    };
    const ready = Promise.withResolvers<void>();
    const entry: Running = {
      operation,
      spec,
      controller: new AbortController(),
      begin: () => ready.resolve(),
      settled: ready.promise.then(() => this.work(entry)),
      notifiedAt: 0,
    };
    this.operations.set(operation.id, entry);
    return { operation: { ...operation }, begin: entry.begin };
  }

  private async work(entry: Running): Promise<void> {
    const { signal } = entry.controller;
    const progress: OperationProgress = {
      signal,
      step: (step, counts) => {
        if (signal.aborted || isFinal(entry.operation)) return;
        const onlyProgress = entry.operation.step === step;
        entry.operation.step = step;
        if (counts) entry.operation.progress = counts;
        if (onlyProgress && this.now() - entry.notifiedAt < PROGRESS_INTERVAL_MS) return;
        this.publish(entry);
      },
      wait: (wait) => {
        if (signal.aborted || isFinal(entry.operation)) return;
        this.closeWait(entry);
        const timer = setTimeout(
          () => void this.expire(entry),
          Math.max(0, wait.deadline - this.now()),
        );
        timer.unref?.();
        entry.waiting = { ...wait, checking: false, timer };
        const { step: _step, progress: _progress, ...rest } = entry.operation;
        entry.operation = { ...rest, status: "waiting", wait: wait.prompt };
        this.publish(entry);
      },
      resume: (step) => {
        if (signal.aborted || isFinal(entry.operation)) return;
        this.closeWait(entry);
        const { wait: _wait, ...rest } = entry.operation;
        entry.operation = { ...rest, status: "running", step };
        this.publish(entry);
      },
    };
    try {
      if (signal.aborted) throw signal.reason;
      const { message } = await entry.spec.run(progress);
      if (signal.aborted) this.finish(entry, this.stopped(entry));
      else this.finish(entry, { status: "succeeded", message });
    } catch (error) {
      if (signal.aborted) this.finish(entry, this.stopped(entry));
      else {
        const message = error instanceof OperationFailure ? error.message : "The operation failed.";
        const detail = error instanceof OperationFailure ? error.detail : undefined;
        this.finish(entry, {
          status: "failed",
          message,
          error: { message, ...(detail ? { detail } : {}) },
        });
      }
    }
  }

  private stopped(entry: Running): Pick<ExtOperation, "status" | "message"> {
    return entry.expired
      ? { status: "expired", message: EXPIRED_MESSAGE }
      : { status: "cancelled", message: "Cancelled." };
  }

  private closeWait(entry: Running): void {
    if (entry.waiting) clearTimeout(entry.waiting.timer);
    entry.waiting = undefined;
  }

  private finish(
    entry: Running,
    outcome: Pick<ExtOperation, "status" | "message" | "error">,
  ): void {
    this.closeWait(entry);
    const { step: _step, progress: _progress, wait: _wait, ...rest } = entry.operation;
    entry.operation = { ...rest, ...outcome, cancellable: false };
    entry.finishedAt = this.now();
    this.publish(entry);
  }

  private publish(entry: Running): void {
    entry.notifiedAt = this.now();
    if (!this.closed) this.notify({ ...entry.operation });
  }

  /** The operation not yet final that works on the row, if there is one. */
  activeFor(rowId: string): ExtOperation | undefined {
    for (const entry of this.operations.values())
      if (!isFinal(entry.operation) && entry.spec.rowIds?.includes(rowId)) return entry.operation;
    return undefined;
  }

  /** Every operation not final, and those that became final in the last minute. */
  list(): ExtOperation[] {
    const now = this.now();
    for (const [id, entry] of this.operations)
      if (entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_KEPT_MS)
        this.operations.delete(id);
    return [...this.operations.values()].map((entry) => ({ ...entry.operation }));
  }

  private active(id: string): Running {
    const entry = this.operations.get(id);
    if (!entry || isFinal(entry.operation))
      throw new ExtRefusal("unknown_operation", "Unknown or finished operation.");
    return entry;
  }

  /** Stops the work and returns once it has stopped and `cancelled` was announced. */
  async cancel(id: string): Promise<void> {
    const entry = this.active(id);
    if (!entry.operation.cancellable)
      throw new ExtRefusal(
        "not_cancellable",
        "This step cannot be interrupted; it will finish shortly.",
      );
    await this.stop(entry);
  }

  /**
   * Hands pasted input to the operation's wait and returns once it was accepted or refused. A
   * refusal leaves the operation waiting; a wait past its deadline has expired instead.
   */
  async submit(id: string, input: string): Promise<void> {
    const entry = this.operations.get(id);
    if (entry?.waiting && this.now() >= entry.waiting.deadline) await this.expire(entry);
    const waiting = entry?.waiting;
    if (!waiting?.accept || !waiting.prompt.supportsPaste)
      throw new ExtRefusal("not_waiting", "This operation is not waiting for input.");
    if (waiting.checking) throw new ExtRefusal("already_submitted", "Input was already submitted.");
    waiting.checking = true;
    try {
      const refusal = await waiting.accept(input);
      if (refusal !== undefined) throw new ExtRefusal("field", refusal, { field: "input" });
    } finally {
      waiting.checking = false;
    }
  }

  /** A wait outlived its deadline: the work is stopped and the operation ends `expired`. */
  private async expire(entry: Running): Promise<void> {
    if (isFinal(entry.operation) || entry.expired) return entry.settled;
    entry.expired = true;
    await this.stop(entry);
  }

  /** Work that never began ends cancelled without running. */
  private async stop(entry: Running): Promise<void> {
    entry.controller.abort();
    entry.begin();
    await entry.spec.stop?.().catch(() => {});
    await entry.settled;
  }

  /** The connection closed: every operation still running is cancelled and its work stopped. */
  async close(): Promise<void> {
    const running = [...this.operations.values()].filter((entry) => !isFinal(entry.operation));
    this.closed = true;
    await Promise.all(running.map((entry) => this.stop(entry)));
  }
}
