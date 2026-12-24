import type { createRealtimeScreenSession } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import { RealtimeScreenRefusal } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import {
  type runWindowCommand,
  type WindowCommand,
  WindowRefusal,
  type watchWindowFrames,
} from "@/platform/computer-use/index.ts";
import { WindowFailure, type WindowProgress } from "./controller.ts";
import { type WindowFailureCode, windowRefusalCode } from "./failure.ts";
import type { Objective } from "./objective.ts";
import { createCommandRunner, monotonicSeconds } from "./realtime-commands.ts";
import {
  commandResultEvent,
  createStateAssembler,
  parseRealtimeEvent,
  type ReadyCommand,
  stateAppliedEvent,
  typedInputEvent,
} from "./realtime-events.ts";
import type { RealtimePeer } from "./realtime-peer.ts";
import { createAccessUnitReader } from "./realtime-video.ts";

/** How long the event channel may take to open after the answer. */
const CHANNEL_OPEN_MS = 10_000;
/** Without a task state from the service, a task is done when nothing follows its last command for this long. */
const QUIET_AFTER_COMMANDS_MS = 10_000;
/** A task the service still holds open may think this long between commands. */
const OPEN_TASK_QUIET_MS = 120_000;
/** A request that never yields a command ends the session. */
const FIRST_COMMAND_MS = 30_000;
/** Between commands, the helper is asked this often whether the user stopped the task. */
const STOP_POLL_MS = 500;
/** The service's on-screen answer kept for the task result. */
const MAX_NOTES_CHARS = 4000;

export interface RealtimeDriver {
  sessionId: string;
  objective: Objective;
  /** The bound helper operation; aborting it ends the session. */
  signal: AbortSignal;
  progress: WindowProgress;
  native: typeof runWindowCommand;
  watchFrames: typeof watchWindowFrames;
  createSession: typeof createRealtimeScreenSession;
  createPeer(): RealtimePeer;
  validate(): void;
  update(): void;
  /** Receives the function that sends a correction to the running task. */
  onSteer?(steer: (instruction: string) => void): void;
}

/** The typed request: the approved goal and its constraints. */
export function requestText({ goal, constraints }: Objective): string {
  if (!constraints.length) return goal;
  return `${goal}\nConstraints:\n${constraints.map((constraint) => `- ${constraint}`).join("\n")}`;
}

function failureOf(error: unknown): WindowFailureCode {
  if (error instanceof WindowFailure) return error.code;
  if (error instanceof WindowRefusal) return windowRefusalCode(error.message);
  if (error instanceof RealtimeScreenRefusal) return "realtime_refused";
  return "realtime_lost";
}

/**
 * Runs one objective on the realtime screen service: the helper streams the screen as video,
 * the service decides from the live picture, and every command it sends runs through the
 * helper's stream input, which keeps its local refusals. Results go back one per command, in order.
 * Resolves when the task is done; rejects with a WindowFailure otherwise.
 */
export async function executeRealtimeObjective(driver: RealtimeDriver): Promise<"completed"> {
  const { signal, progress } = driver;
  const native = (command: WindowCommand) => driver.native(command, signal);
  const settled = Promise.withResolvers<"completed">();
  const fail = (code: WindowFailureCode) => settled.reject(new WindowFailure(code));
  const cleanup: Array<() => void | Promise<unknown>> = [];
  let ended = false;
  settled.promise.then(
    () => {
      ended = true;
    },
    () => {
      ended = true;
    },
  );

  // Every helper call runs alone: the channel carries one command at a time.
  let helperTurn: Promise<unknown> = Promise.resolve();
  function onHelper<T>(work: () => Promise<T>): Promise<T> {
    const turn = helperTurn.then(work);
    helperTurn = turn.catch(() => {});
    return turn;
  }

  let deadline: ReturnType<typeof setTimeout> | undefined;
  function expectCommandsWithin(milliseconds: number, onQuiet: () => void): void {
    clearTimeout(deadline);
    deadline = setTimeout(onQuiet, milliseconds);
  }
  cleanup.push(() => clearTimeout(deadline));

  const abort = () => fail("cancelled");
  signal.addEventListener("abort", abort, { once: true });
  cleanup.push(() => signal.removeEventListener("abort", abort));

  try {
    progress.phase = "connecting";
    driver.update();
    // A stop or takeover from an earlier task must not end this one.
    await onHelper(() => native({ scope: "screen", action: "begin" }));
    const started = await onHelper(() => native({ scope: "screen", action: "stream" }));
    if (!("stream" in started)) throw new WindowFailure("helper_unavailable");
    cleanup.push(() =>
      signal.aborted
        ? undefined
        : onHelper(() => native({ scope: "screen", action: "stream_stop" })),
    );
    const peer = driver.createPeer();
    cleanup.push(() => peer.close());
    const reader = createAccessUnitReader((unit) => peer.sendAccessUnit(unit));
    cleanup.push(driver.watchFrames(signal, (chunk) => reader.push(chunk)));
    const answer = await driver.createSession({
      sessionId: driver.sessionId,
      offer: await peer.createOffer(),
      size: started.stream,
      signal,
    });
    driver.validate();
    await peer.applyAnswer(answer);
    await peer.opened(CHANNEL_OPEN_MS).catch(() => {
      throw new WindowFailure("realtime_lost");
    });
    peer.onEnded(() => fail("realtime_lost"));

    const runner = createCommandRunner((command) => onHelper(() => native(command)));
    let queue: Promise<void> = Promise.resolve();
    let pending = 0;
    const notes: string[] = [];
    const assembleState = createStateAssembler();
    const openTasks = new Set<number>();
    let tasksClosed = false;
    const complete = () => {
      progress.summary = notes.length
        ? notes.join(" ").slice(0, MAX_NOTES_CHARS)
        : `The service sent no further command after ${progress.actions} inputs. Check the screen.`;
      settled.resolve("completed");
    };
    const quiet = () => {
      if (pending > 0) return;
      if (!openTasks.size) return complete();
      progress.summary = "The service stopped sending commands for the task.";
      fail("model_stopped");
    };
    const awaitCommands = () =>
      expectCommandsWithin(openTasks.size ? OPEN_TASK_QUIET_MS : QUIET_AFTER_COMMANDS_MS, quiet);

    async function perform({ id, command }: ReadyCommand): Promise<void> {
      if (ended) return;
      driver.validate();
      const step = await runner.run(command);
      if (ended) return;
      if (step.note) notes.push(step.note);
      progress.actions += step.inputs;
      if (step.outcome.status === "succeeded") progress.confirmed += step.inputs;
      peer.sendText(commandResultEvent(id, step.outcome, monotonicSeconds()));
      driver.update();
      if (step.end?.failure) return fail(step.end.failure);
      if (step.end) {
        progress.summary = "The service ended the task.";
        return settled.resolve("completed");
      }
    }

    peer.onText((text) => {
      const event = parseRealtimeEvent(text);
      if (ended || !event) return;
      if (event.kind === "error") {
        progress.summary = `${event.code}: ${event.message}`;
        return fail("model_stopped");
      }
      if (event.kind === "accepted") {
        progress.phase = "working";
        driver.update();
        return;
      }
      const update =
        event.kind === "state"
          ? event.update
          : event.kind === "state_part"
            ? assembleState(event.part)
            : undefined;
      if (event.kind === "state" || event.kind === "state_part") {
        if (!update) return;
        peer.sendText(stateAppliedEvent(update));
        for (const task of update.opened) openTasks.add(task);
        for (const task of update.closed) openTasks.delete(task);
        tasksClosed = update.closed.length > 0 && openTasks.size === 0;
        if (tasksClosed && pending === 0) complete();
        return;
      }
      if (event.kind !== "commands" || !event.ready.length) return;
      progress.calls += 1;
      clearTimeout(deadline);
      for (const ready of event.ready) {
        pending += 1;
        queue = queue
          .then(() => perform(ready))
          .catch((error: unknown) => fail(failureOf(error)))
          .finally(() => {
            pending -= 1;
            if (pending > 0 || ended) return;
            if (tasksClosed) complete();
            else awaitCommands();
          });
      }
    });

    const poll = setInterval(() => {
      if (pending > 0 || ended) return;
      onHelper(() => native({ scope: "screen", action: "poll" }))
        .then((state) => {
          if ("stopped" in state && state.stopped) fail("cancelled");
        })
        .catch((error: unknown) => fail(failureOf(error)));
    }, STOP_POLL_MS);
    cleanup.push(() => clearInterval(poll));

    driver.onSteer?.((instruction) => peer.sendText(typedInputEvent(instruction)));
    const request = requestText(driver.objective);
    peer.sendText(typedInputEvent(request));
    progress.phase = "requested";
    driver.update();
    expectCommandsWithin(FIRST_COMMAND_MS, () => {
      if (progress.calls > 0) return;
      progress.summary = "No command arrived for the request.";
      fail("model_stopped");
    });
    return await settled.promise;
  } catch (error) {
    throw new WindowFailure(failureOf(error));
  } finally {
    ended = true;
    for (const release of cleanup.reverse()) await Promise.resolve(release()).catch(() => {});
  }
}
