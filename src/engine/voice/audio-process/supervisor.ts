import type { Subprocess } from "bun";
import { errorMessage } from "@/kernel/std/errno.ts";
import { stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import {
  AUDIO_PROCESS_TIMING,
  type AudioProcessTiming,
  STDERR_TAIL_BYTES,
  WRITE_BACKLOG_LIMIT_BYTES,
} from "./constants.ts";
import { type AudioEvent, parseAudioEvent, parseAudioReply } from "./events.ts";
import {
  type AudioMethod,
  type Frame,
  FrameReader,
  flushFrame,
  IncomingKind,
  jsonPayload,
  playFrame,
  requestFrame,
  type SpeakerStatus,
  sessionSamples,
  speakerStatus,
} from "./protocol.ts";

export type AudioChild = Subprocess<"pipe", "pipe", "pipe">;

/** What one session (a conversation's voice I/O, a dictation capture) hears from the process. */
export interface SessionListener {
  microphone?(samples: Float32Array): void;
  capture?(samples: Float32Array): void;
  status?(status: SpeakerStatus): void;
  event?(event: AudioEvent): void;
  /** The process ended or was ended: nothing more comes for this session, and it is closed. */
  lost(message: string): void;
}

export interface AudioSession {
  readonly id: number;
  /** Stops listening; the process is told nothing. */
  release(): void;
}

interface PendingRequest {
  method: AudioMethod;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** One started child, from its spawn to its end. */
interface Running {
  child: AudioChild;
  pending: Map<number, PendingRequest>;
  lastFrameAt: number;
  lastWatchAt: number;
  /** When a session or request last needed the process. */
  lastUseAt: number;
  stalledMs: number;
  listingStalledMs: number;
  listingReplyId: number | null;
  listingPromise: Promise<unknown> | null;
  listingStuck: boolean;
  waitingBytes: number;
  stderr: string;
  ended: boolean;
}

function seconds(milliseconds: number): string {
  return `${Math.round(milliseconds / 100) / 10} s`;
}

/**
 * The cli's side of the audio process. Every call into the system's audio runs in that child, so
 * nothing here ever waits on a device: requests are answered asynchronously, audio goes out as
 * frames that are never waited for, and the speaker's state arrives in the heartbeat. A request
 * that is not answered in time, a heartbeat that stops, a device thread stuck inside the audio
 * system, or an exit ends the child: every waiting request fails, every open session is told it
 * was lost, and the next request starts a fresh child.
 */
export class AudioProcess {
  private running: Running | null = null;
  private starting: Promise<Running> | null = null;
  private readonly sessions = new Map<number, SessionListener>();
  private nextSession = 1;
  private nextRequest = 1;
  private watch: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly launch: () => Promise<AudioChild>,
    private readonly timing: AudioProcessTiming = AUDIO_PROCESS_TIMING,
  ) {}

  /** A new session id with its listener; ids never repeat, whichever child serves them. */
  open(listener: SessionListener): AudioSession {
    this.retireIfListingHung();
    const id = this.nextSession;
    this.nextSession += 1;
    this.sessions.set(id, listener);
    return {
      id,
      release: () => {
        this.sessions.delete(id);
        this.retireIfListingHung();
      },
    };
  }

  /** Asks the process, starting one when none runs; rejects when it fails, hangs or ends. */
  async request(method: AudioMethod, params: object): Promise<unknown> {
    if (method === "list" && this.running) {
      if (this.sessions.size === 0 && this.isListingHung(this.running)) {
        this.fail(this.running, "the audio process device listing stopped answering");
      } else if (this.isListingHung(this.running)) {
        throw new Error("the audio process device listing is busy");
      } else if (this.running.listingPromise !== null) {
        return this.running.listingPromise;
      }
    }
    const running = await this.started();
    if (method === "list") {
      if (this.isListingHung(running)) {
        throw new Error("the audio process device listing is busy");
      }
      if (running.listingPromise !== null) {
        return running.listingPromise;
      }
    }
    running.lastUseAt = performance.now();
    const id = this.nextRequest;
    this.nextRequest += 1;
    const limit = this.timing.requestTimeoutMs[method];
    const answered = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const message = `the audio process did not answer ${method} within ${seconds(limit)}`;
        if (method === "list" && this.sessions.size > 0) {
          running.pending.delete(id);
          running.listingStuck = true;
          running.listingPromise = null;
          reject(new Error(message));
          return;
        }
        this.fail(running, message);
      }, limit);
      timer.unref?.();
      running.pending.set(id, { method, resolve, reject, timer });
    });
    if (method === "list") {
      running.listingReplyId = id;
      running.listingPromise = answered;
    }
    this.write(running, requestFrame(id, method, params));
    return answered;
  }

  /** Samples for a session's speaker; dropped when no process runs. Never waits. */
  play(
    session: number,
    samples: Float32Array,
    continuesReply: boolean,
    localTimeScaled = false,
  ): void {
    const running = this.running;
    if (running) this.write(running, playFrame(session, samples, continuesReply, localTimeScaled));
  }

  /** Marks the end of a reply stream so buffered tails play out without waiting for prefill. */
  flush(session: number): void {
    const running = this.running;
    if (running) this.write(running, flushFrame(session));
  }

  /** Whether a child runs now. */
  isRunning(): boolean {
    return this.running !== null;
  }

  /** Ends the running child at once; open sessions are told why. */
  stop(message = "the audio process was stopped"): void {
    if (this.running) this.fail(this.running, message);
  }

  private started(): Promise<Running> {
    if (this.running) return Promise.resolve(this.running);
    this.starting ??= this.spawn().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async spawn(): Promise<Running> {
    const child = await this.launch();
    // The child never keeps the cli alive, and ends on its own once its stdin closes.
    child.unref();
    const now = performance.now();
    const running: Running = {
      child,
      pending: new Map(),
      lastFrameAt: now,
      lastWatchAt: now,
      lastUseAt: now,
      stalledMs: 0,
      listingStalledMs: 0,
      listingReplyId: null,
      listingPromise: null,
      listingStuck: false,
      waitingBytes: 0,
      stderr: "",
      ended: false,
    };
    this.running = running;
    this.startWatch();
    void this.readFrames(running);
    void this.readErrors(running);
    void child.exited.then((code) => this.fail(running, this.exitMessage(running, code)));
    return running;
  }

  private exitMessage(running: Running, code: number | null): string {
    const detail = running.stderr.trim().split("\n").at(-1)?.trim();
    const how = code === null ? "was killed" : `exited with ${code}`;
    return `the audio process ${how}${detail ? ` (${detail})` : ""}`;
  }

  private async readFrames(running: Running): Promise<void> {
    const frames = new FrameReader();
    try {
      for await (const chunk of running.child.stdout) {
        if (running.ended) return;
        running.lastFrameAt = performance.now();
        for (const frame of frames.push(chunk)) this.receive(running, frame);
      }
    } catch (error) {
      this.fail(running, `the audio process sent something unreadable: ${errorMessage(error)}`);
    }
  }

  private async readErrors(running: Running): Promise<void> {
    try {
      for await (const chunk of running.child.stderr) {
        running.stderr = (running.stderr + new TextDecoder().decode(chunk)).slice(
          -STDERR_TAIL_BYTES,
        );
      }
    } catch {
      // Error output only explains an exit; a broken stderr pipe leaves the exit code.
    }
  }

  private receive(running: Running, frame: Frame): void {
    switch (frame.kind) {
      case IncomingKind.reply:
        this.receiveReply(running, jsonPayload(frame.payload));
        return;
      case IncomingKind.event: {
        const event = parseAudioEvent(jsonPayload(frame.payload));
        if (event) this.sessions.get(event.session)?.event?.(event);
        return;
      }
      case IncomingKind.microphone: {
        const { session, samples } = sessionSamples(frame.payload);
        this.sessions.get(session)?.microphone?.(samples);
        return;
      }
      case IncomingKind.capture: {
        const { session, samples } = sessionSamples(frame.payload);
        this.sessions.get(session)?.capture?.(samples);
        return;
      }
      case IncomingKind.status: {
        const status = speakerStatus(frame.payload);
        if (!status) return;
        running.stalledMs = status.stalledMs;
        running.listingStalledMs = status.listingStalledMs;
        if (status.session !== 0) this.sessions.get(status.session)?.status?.(status);
        return;
      }
    }
  }

  private receiveReply(running: Running, value: unknown): void {
    const reply = parseAudioReply(value);
    if (!reply) return;
    if (reply.id === running.listingReplyId) {
      running.listingReplyId = null;
      running.listingPromise = null;
      running.listingStuck = false;
      running.listingStalledMs = 0;
    }
    const pending = running.pending.get(reply.id);
    if (!pending) return;
    running.pending.delete(reply.id);
    clearTimeout(pending.timer);
    if (reply.ok) pending.resolve(reply.result);
    else pending.reject(new Error(reply.error));
    this.retireIfListingHung();
  }

  private write(running: Running, bytes: Uint8Array): void {
    if (running.ended) return;
    const lost = (): void => this.fail(running, "the audio process stopped reading");
    try {
      const written = running.child.stdin.write(bytes);
      const flushed = running.child.stdin.flush();
      if (written instanceof Promise) {
        running.waitingBytes += bytes.byteLength;
        written.then(() => {
          running.waitingBytes -= bytes.byteLength;
        }, lost);
      }
      if (flushed instanceof Promise) flushed.catch(lost);
    } catch {
      lost();
      return;
    }
    if (running.waitingBytes > WRITE_BACKLOG_LIMIT_BYTES) {
      this.fail(running, "the audio process stopped reading");
    }
  }

  private startWatch(): void {
    if (this.watch) return;
    this.watch = setInterval(() => this.checkRunning(), this.timing.watchIntervalMs);
    this.watch.unref?.();
  }

  /**
   * A frame is due at least every 250 ms. When this check itself ran late, the cli was busy,
   * not the child: the silence is measured again from now.
   */
  private checkRunning(): void {
    const running = this.running;
    if (!running) return;
    const now = performance.now();
    if (now - running.lastWatchAt > this.timing.silenceLimitMs) running.lastFrameAt = now;
    running.lastWatchAt = now;
    if (now - running.lastFrameAt > this.timing.silenceLimitMs) {
      this.fail(
        running,
        `the audio process stopped answering for ${seconds(this.timing.silenceLimitMs)}`,
      );
    } else if (running.stalledMs > this.timing.stallLimitMs) {
      this.fail(running, `the system audio stopped answering for ${seconds(running.stalledMs)}`);
    } else if (
      this.sessions.size === 0 &&
      !this.hasSessionControlPending(running) &&
      this.isListingHung(running)
    ) {
      this.fail(running, "the audio process device listing stopped answering");
    } else if (this.isIdle(running, now)) {
      this.fail(running, "the audio process was idle");
    }
  }

  private retireIfListingHung(): void {
    const running = this.running;
    if (
      running &&
      this.sessions.size === 0 &&
      !this.hasSessionControlPending(running) &&
      this.isListingHung(running)
    ) {
      this.fail(running, "the audio process device listing stopped answering");
    }
  }

  private isListingHung(running: Running): boolean {
    return running.listingStuck || running.listingStalledMs > this.timing.stallLimitMs;
  }

  private hasSessionControlPending(running: Running): boolean {
    for (const pending of running.pending.values()) {
      if (pending.method !== "list") return true;
    }
    return false;
  }

  /** Nothing open and nothing asked for a while: the process holds no device and can go. */
  private isIdle(running: Running, now: number): boolean {
    if (this.sessions.size > 0 || running.pending.size > 0) {
      running.lastUseAt = now;
      return false;
    }
    return now - running.lastUseAt > this.timing.idleExitMs;
  }

  /** Ends one child for good: killed, its requests failed, its sessions told. */
  private fail(running: Running, message: string): void {
    if (running.ended) return;
    running.ended = true;
    if (this.running === running) this.running = null;
    if (this.running === null && this.watch) {
      clearInterval(this.watch);
      this.watch = null;
    }
    running.child.kill("SIGKILL");
    void stopProcessGroup(running.child.pid);
    for (const pending of running.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    running.pending.clear();
    const lost = [...this.sessions.values()];
    this.sessions.clear();
    for (const listener of lost) listener.lost(message);
  }
}
