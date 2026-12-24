import { createWindowChannel } from "./channel.ts";
import { computerUseHelper } from "./helper.ts";
import { type WindowCommand, WindowRefusal, type WindowResult } from "./protocol.ts";

export {
  isWindowCommand,
  type WindowCommand,
  WindowRefusal,
  type WindowResult,
  type WindowSnapshot,
} from "./protocol.ts";

const operations = new WeakMap<
  AbortSignal,
  Pick<ReturnType<typeof createWindowChannel>, "run" | "watchFrames">
>();

/** The channel belongs to one activation. Only a currently authorized operation
 * can address it, even if another activation has the same session ID. */
export function createWindowSession(lifetime: AbortSignal) {
  const channel = createWindowChannel(computerUseHelper);
  const close = () => channel.close();
  lifetime.addEventListener("abort", close, { once: true });

  function bind(cancellation?: AbortSignal) {
    const signal = AbortSignal.any(cancellation ? [lifetime, cancellation] : [lifetime]);
    operations.set(signal, { run: channel.run, watchFrames: channel.watchFrames });
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    function release() {
      operations.delete(signal);
      signal.removeEventListener("abort", close);
    }
    return { signal, release };
  }

  return { bind };
}

export async function runWindowCommand(
  command: WindowCommand,
  signal: AbortSignal,
): Promise<WindowResult> {
  signal.throwIfAborted();
  const operation = operations.get(signal);
  if (!operation) {
    throw new WindowRefusal("Computer use is not enabled for this operation.");
  }
  return operation.run(command);
}

/** The live screen stream's bytes for a currently authorized operation, until the returned function runs. */
export function watchWindowFrames(
  signal: AbortSignal,
  listener: (chunk: Uint8Array) => void,
): () => void {
  signal.throwIfAborted();
  const operation = operations.get(signal);
  if (!operation) {
    throw new WindowRefusal("Computer use is not enabled for this operation.");
  }
  return operation.watchFrames(listener);
}
