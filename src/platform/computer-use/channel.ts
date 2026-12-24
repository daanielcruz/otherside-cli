import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  decodeResult,
  encodeCommand,
  isStreamCommand,
  type WindowCommand,
  WindowRefusal,
  type WindowResult,
} from "./protocol.ts";

const HELPER_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const NEWLINE = 0x0a;

interface HelperProcess {
  process: ChildProcess;
  stdin: Writable;
  stdout: Readable;
  /** Descriptor 3: the live screen stream's encoded pictures. */
  frames: Readable;
}

interface Pending extends PromiseWithResolvers<WindowResult> {
  command: WindowCommand;
  chunks: Uint8Array[];
  size: number;
}

export function createWindowChannel(
  resolveHelper: () => Promise<string>,
  timeoutMs = HELPER_TIMEOUT_MS,
) {
  let child: HelperProcess | undefined;
  let pending: Pending | undefined;
  let refused = false;
  const frameListeners = new Set<(chunk: Uint8Array) => void>();

  function close(reason: unknown = new Error("Computer Use helper closed.")): void {
    const helper = child;
    child = undefined;
    refused = false;
    pending?.reject(reason);
    pending = undefined;
    if (!helper) return;
    // Only signal the helper we spawned, never the target application's PID.
    const { process: running } = helper;
    if (running.exitCode === null && !running.signalCode) running.kill("SIGKILL");
    for (const pipe of [helper.stdin, helper.stdout, helper.frames]) pipe.destroy();
  }

  function connect(executable: string): HelperProcess {
    const running = spawn(executable, [], {
      stdio: ["pipe", "pipe", "ignore", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
    });
    const [stdin, stdout, , frames] = running.stdio;
    if (!(stdin instanceof Writable && stdout instanceof Readable && frames instanceof Readable)) {
      running.kill("SIGKILL");
      throw new Error("Computer Use helper closed.");
    }
    const helper: HelperProcess = { process: running, stdin, stdout, frames };
    const disconnect = () => {
      if (child === helper) close();
    };
    running.on("error", disconnect);
    running.once("exit", disconnect);
    // Only an in-flight deadline should keep the CLI alive. On parent exit the
    // helper sees EOF even if the CLI cannot run its finalizers.
    running.unref();
    for (const pipe of [stdin, stdout, frames]) {
      if ("unref" in pipe && typeof pipe.unref === "function") pipe.unref();
      pipe.on("error", disconnect);
      pipe.once("close", disconnect);
    }
    stdout.once("end", disconnect);
    stdout.on("data", (chunk: Buffer) => {
      if (child === helper) receive(chunk);
    });
    frames.on("data", (chunk: Buffer) => {
      if (child !== helper) return;
      for (const listener of frameListeners) listener(chunk);
    });
    return helper;
  }

  function receive(chunk: Buffer): void {
    const newline = chunk.indexOf(NEWLINE);
    // A second line or even a partial unsolicited reply cannot belong to a future command.
    if (!pending || (newline !== -1 && newline !== chunk.length - 1)) {
      close(new Error("Unexpected Computer Use helper output."));
      return;
    }
    const data = newline === -1 ? chunk : chunk.subarray(0, newline);
    pending.size += data.length;
    if (pending.size > MAX_RESPONSE_BYTES) {
      close(new Error("Computer Use helper response is too large."));
      return;
    }
    pending.chunks.push(data);
    if (newline === -1) return;
    const request = pending;
    pending = undefined;
    try {
      request.resolve(decodeResult(Buffer.concat(request.chunks, request.size), request.command));
    } catch (error) {
      // A valid refusal leaves the helper displaying its cursor feedback.
      request.reject(error);
      if (!(error instanceof WindowRefusal)) close();
      else if (request.command.action !== "status" && !isStreamCommand(request.command))
        refused = true;
    }
  }

  async function send(request: Pending): Promise<void> {
    const bytes = encodeCommand(request.command);
    if (!child) {
      const executable = await resolveHelper();
      // Revocation or timeout may have won while the executable was being verified.
      if (pending !== request) return;
      child = connect(executable);
    }
    child.stdin.write(bytes);
  }

  async function run(command: WindowCommand): Promise<WindowResult> {
    if (pending) throw new Error("A Computer Use command is already in progress.");
    const needsObservation =
      !isStreamCommand(command) &&
      !["observe", "status", "poll", "begin", "open", "hotkey"].includes(command.action);
    if (needsObservation && (!child || refused)) {
      throw new WindowRefusal("The screen target changed. Observe again before input.");
    }
    if (command.action === "observe") refused = false;
    const request: Pending = {
      ...Promise.withResolvers<WindowResult>(),
      command,
      chunks: [],
      size: 0,
    };
    pending = request;
    const timer = setTimeout(() => {
      close(new Error("Computer Use helper timed out."));
    }, timeoutMs);
    send(request).catch((error: unknown) => {
      if (pending === request) close(error);
    });
    try {
      return await request.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Receives the live stream's bytes until the returned function is called. */
  function watchFrames(listener: (chunk: Uint8Array) => void): () => void {
    frameListeners.add(listener);
    return () => {
      frameListeners.delete(listener);
    };
  }

  return { run, close, watchFrames };
}
