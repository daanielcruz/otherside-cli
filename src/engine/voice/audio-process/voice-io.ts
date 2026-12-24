import { REQUEST_TIMEOUT_MS } from "./constants.ts";
import { SpeakerMirror } from "./speaker-mirror.ts";
import type { AudioProcess } from "./supervisor.ts";
import type { VoiceIo, VoiceIoListener, VoiceIoRequest } from "./types.ts";

interface Opened {
  inputRate: number;
  outputRate: number;
  echoCancellation: boolean;
}

function parseOpened(value: unknown): Opened {
  if (typeof value === "object" && value !== null) {
    const { inputRate, outputRate, echoCancellation } = value as Record<string, unknown>;
    if (
      typeof inputRate === "number" &&
      typeof outputRate === "number" &&
      typeof echoCancellation === "boolean"
    ) {
      return { inputRate, outputRate, echoCancellation };
    }
  }
  throw new Error("the audio process answered the opening with something unreadable");
}

function droppedOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const dropped = (value as Record<string, unknown>).dropped;
  return typeof dropped === "number" ? dropped : 0;
}

/**
 * Opens a conversation's microphone and speaker in the audio process: the speaker plays at once,
 * the microphone stays closed until opened. Rejects when the devices refuse or the process fails.
 */
export async function openVoiceIo(
  audio: AudioProcess,
  request: VoiceIoRequest,
  listener: VoiceIoListener,
): Promise<VoiceIo> {
  let mirror: SpeakerMirror | null = null;
  let stopped = false;
  let input: { ready: (() => void) | null } | null = null;
  let closing: Promise<void> | null = null;
  const cancelInput = () => {
    input?.ready?.();
    input = null;
  };
  const session = audio.open({
    microphone: (samples) => {
      if (!input || closing || samples.length === 0) return;
      input.ready?.();
      input.ready = null;
      listener.onInput(samples);
    },
    status: (status) => mirror?.report(status),
    event: (event) => {
      if (event.event === "fallback") listener.onDeviceFallback(event.direction, event.device);
      else listener.onError(event.message);
    },
    lost: (message) => {
      stopped = true;
      cancelInput();
      listener.onLost(message);
    },
  });
  let opened: Opened;
  try {
    opened = parseOpened(await audio.request("open", { session: session.id, ...request }));
  } catch (error) {
    session.release();
    throw error;
  }
  let echoCancellation = opened.echoCancellation;
  const speaker = new SpeakerMirror((request.queueLimitMilliseconds * opened.outputRate) / 1000);
  mirror = speaker;
  // A request that fails because the process ended needs no answer of its own: the loss reaches
  // the listener through `onLost`, which runs before any waiting request is rejected.
  const setInput = async (open: boolean): Promise<void> => {
    if (stopped) return;
    try {
      const result = await audio.request("microphone", { session: session.id, open });
      if (typeof result === "object" && result !== null) {
        const updated = (result as Record<string, unknown>).echoCancellation;
        if (typeof updated === "boolean") echoCancellation = updated;
      }
    } catch (error) {
      if (!stopped) throw error;
    }
  };
  return {
    inputRate: opened.inputRate,
    outputRate: opened.outputRate,
    get echoCancellation() {
      return echoCancellation;
    },
    async openInput() {
      if (stopped) return;
      const frame = Promise.withResolvers<void>();
      const opening = { ready: frame.resolve };
      input = opening;
      // A rapid unmute must not accept frames still in the pipe from before the mute.
      if (closing) await closing;
      if (input !== opening) return;
      await setInput(true);
      if (input !== opening || !input.ready) return;
      const timer = setTimeout(() => {
        frame.reject(new Error("the microphone opened but did not deliver audio"));
      }, REQUEST_TIMEOUT_MS.microphone);
      try {
        await frame.promise;
      } finally {
        clearTimeout(timer);
      }
    },
    async closeInput() {
      cancelInput();
      const pending = setInput(false);
      closing = pending;
      try {
        await pending;
      } finally {
        if (closing === pending) closing = null;
      }
    },
    write(samples, placement) {
      if (stopped) return 0;
      const accepted = speaker.room(samples.length);
      if (accepted === 0) return 0;
      audio.play(
        session.id,
        samples.subarray(0, accepted),
        placement?.continuesReply ?? false,
        placement?.localTimeScaled ?? false,
      );
      speaker.wrote(accepted);
      return accepted;
    },
    flush() {
      if (!stopped) audio.flush(session.id);
    },
    targetMilliseconds: () => (stopped ? 0 : speaker.targetMs()),
    isRebuffering: () => (stopped ? false : speaker.isRebuffering()),
    telemetry: () =>
      stopped
        ? { underruns: 0, targetMs: 0, periodSamples: 0 }
        : {
            underruns: speaker.underruns(),
            targetMs: speaker.targetMs(),
            periodSamples: speaker.periodSamples(),
          },
    async clear() {
      if (stopped) return 0;
      speaker.cleared();
      try {
        return droppedOf(await audio.request("clear", { session: session.id }));
      } catch (error) {
        if (stopped) return 0;
        throw error;
      }
    },
    queuedSamples: () => (stopped ? 0 : speaker.queued()),
    level: () => (stopped ? 0 : speaker.level()),
    async stop() {
      if (stopped) return;
      stopped = true;
      cancelInput();
      session.release();
      if (!audio.isRunning()) return;
      try {
        await audio.request("close", { session: session.id });
      } catch {
        // A close the process cannot answer ends the process, which releases the devices too.
      }
    },
  };
}
