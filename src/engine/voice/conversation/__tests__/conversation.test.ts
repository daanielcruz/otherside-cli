import { describe, expect, it } from "bun:test";
import { JITTER_DRAIN_MILLISECONDS } from "@/engine/voice/conversation/audio.ts";
import {
  type CallListener,
  type ConversationCall,
  type ConversationEvent,
  type ConversationProvider,
  ConversationRefusal,
  WORK_OUTLIVED,
  WORK_WITHDRAWN,
  type WorkDelegate,
  type WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import { startConversation } from "@/engine/voice/conversation/conversation.ts";
import type { OutgoingAudioFormat } from "@/engine/voice/conversation/format.ts";
import { FakeAudioComponent, tone } from "./audio-component-fixture.ts";

class FakeCall implements ConversationCall {
  readonly sent: Uint8Array[] = [];
  readonly answers: Array<{ id: string; reply: WorkReply }> = [];
  readonly speeds: number[] = [];
  closed = false;

  sendAudio(frame: Uint8Array): void {
    this.sent.push(frame);
  }

  answerWork(id: string, reply: WorkReply): void {
    this.answers.push({ id, reply });
  }

  setSpeed(speed: number): void {
    this.speeds.push(speed);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeProvider implements ConversationProvider {
  readonly label = "Placeholder";
  reportsInterruptions = false;
  outgoing: OutgoingAudioFormat = { encoding: "opus" };
  readonly call = new FakeCall();
  listener: CallListener | null = null;
  private release: (() => void) | null = null;
  private refusal: Error | null = null;

  constructor(private readonly hold = false) {}

  refuse(message: string): this {
    this.refusal = new ConversationRefusal(message);
    return this;
  }

  open(listener: CallListener): Promise<ConversationCall> {
    this.listener = listener;
    if (this.refusal) return Promise.reject(this.refusal);
    if (!this.hold) return Promise.resolve(this.call);
    return new Promise((resolve) => {
      this.release = () => resolve(this.call);
    });
  }

  go(): void {
    this.release?.();
  }

  speak(speaker: "user" | "model", turnId: string, text: string, final = false): void {
    this.listener?.onSignal({ kind: "speech", speaker, turnId, text, final });
  }

  playOpus(sequence: number): void {
    const payload = new Uint8Array(Float32Array.from(tone(48_000, 20)).buffer);
    this.listener?.onAudio({ encoding: "opus", packet: { sequence, payload } });
  }
}

const idleDelegate: WorkDelegate = { run: async () => {} };

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function run(
  provider: FakeProvider,
  delegate: WorkDelegate = idleDelegate,
  component = new FakeAudioComponent(),
  playbackSpeed?: number,
) {
  const events: ConversationEvent[] = [];
  const conversation = startConversation({
    component,
    provider,
    delegate,
    ...(playbackSpeed !== undefined ? { playbackSpeed } : {}),
    onEvent: (event) => events.push(event),
  });
  return { component, events, conversation };
}

function states(events: ConversationEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "state" ? [event.state] : []));
}

describe("voice conversation", () => {
  it("opens the speaker first and the microphone only once the call is live", async () => {
    const provider = new FakeProvider(true);
    const { component, conversation } = run(provider);
    await flush();
    expect(component.opened).toHaveLength(1);
    expect(component.io.inputOpen).toBe(false);
    expect(conversation.microphoneOpen()).toBe(false);
    component.io.speak(tone(48_000, 100));
    expect(provider.call.sent).toEqual([]);
    provider.go();
    await flush();
    expect(component.io.inputOpen).toBe(true);
    expect(conversation.microphoneOpen()).toBe(true);
    component.io.speak(tone(48_000, 100));
    expect(provider.call.sent.length).toBe(5);
    await conversation.stop();
  });

  it("moves through listening, thinking and speaking, and reports both sides' words", async () => {
    const work = { finish: () => {} };
    const provider = new FakeProvider();
    const { component, events, conversation } = run(provider, {
      run: (_request, reply) =>
        new Promise<void>((resolve) => {
          work.finish = () => {
            reply({ kind: "final", text: "placeholder answer" });
            resolve();
          };
        }),
    });
    await flush();
    provider.speak("user", "turn_user_1", "Hello");
    expect(conversation.state()).toBe("listening");
    provider.speak("user", "turn_user_1", "Hello there", true);
    provider.speak("model", "turn_model_1", "");
    expect(conversation.state()).toBe("thinking");
    for (let sequence = 0; sequence < 5; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");
    provider.speak("model", "turn_model_1", " Hi there.", true);
    expect(conversation.state()).toBe("speaking");
    component.io.drain();
    await until(() => conversation.state() === "listening", "the reply to play out");
    provider.listener?.onSignal({
      kind: "work",
      request: { id: "item_work_1", text: "What is this project?" },
    });
    expect(conversation.state()).toBe("listening");
    expect(conversation.workPending()).toBe(true);
    work.finish();
    await flush();
    expect(conversation.workPending()).toBe(false);
    expect(provider.call.answers).toEqual([
      { id: "item_work_1", reply: { kind: "final", text: "placeholder answer" } },
    ]);
    expect(states(events)).toEqual([
      "connecting",
      "listening",
      "thinking",
      "speaking",
      "listening",
    ]);
    expect(events.some((event) => event.kind === "workSettled")).toBe(true);
    expect(
      events.flatMap((event) =>
        event.kind === "transcript" && event.final ? [`${event.speaker}:${event.text}`] : [],
      ),
    ).toEqual(["user:Hello there", "model: Hi there."]);
    await conversation.stop();
  });

  it("counts played silence rather than incoming packets without dropping queued speech", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    const quiet = (sequence: number) =>
      provider.listener?.onAudio({
        encoding: "opus",
        packet: { sequence, payload: new Uint8Array(960 * Float32Array.BYTES_PER_ELEMENT) },
      });
    for (let sequence = 0; sequence < 5; sequence++) provider.playOpus(sequence);
    for (let sequence = 5; sequence < 35; sequence++) quiet(sequence);
    expect(conversation.state()).toBe("speaking");
    component.io.play(19 * 960);
    quiet(35);
    expect(conversation.state()).toBe("speaking");
    component.io.play(960);
    await until(() => conversation.state() === "listening", "played silence without more packets");
    expect(component.io.queuedSamples()).toBe(16 * 960);
    component.io.drain();
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);
    provider.playOpus(36);
    expect(component.io.queuedSamples()).toBe(0);
    await until(() => conversation.state() === "speaking", "the short reply to start playing");
    expect(component.io.play(960).some((sample) => sample > 0.1)).toBeTrue();
    expect(component.io.clears).toBe(0);
    await conversation.stop();
  });

  it("goes back to listening at once when the reply is cut", async () => {
    const provider = new FakeProvider();
    provider.reportsInterruptions = true;
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Counting one");
    for (let sequence = 0; sequence < 8; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");
    provider.listener?.onSignal({ kind: "interrupted" });
    expect(component.io.queuedSamples()).toBe(0);
    expect(conversation.state()).toBe("listening");
    await conversation.stop();
  });

  it("goes back to listening when the provider drops the reply on a passing error", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Counting one");
    expect(conversation.state()).toBe("thinking");
    provider.listener?.onSignal({ kind: "replyDropped" });
    expect(conversation.state()).toBe("listening");
    provider.speak("model", "turn_model_2", " Counting two");
    for (let sequence = 0; sequence < 8; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");
    provider.listener?.onSignal({ kind: "replyDropped" });
    expect(component.io.queuedSamples()).toBe(0);
    expect(conversation.state()).toBe("listening");
    await conversation.stop();
  });

  it("drops the model's playback in the same tick the user speaks over it", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Counting one");
    for (let sequence = 0; sequence < 8; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    const before = performance.now();
    provider.speak("user", "turn_user_2", " Stop");
    const elapsed = performance.now() - before;
    expect(component.io.queuedSamples()).toBe(0);
    expect(component.io.clears).toBe(1);
    expect(elapsed).toBeLessThan(50);
    expect(conversation.state()).toBe("listening");
    for (let sequence = 8; sequence < 16; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBe(0);
    provider.speak("model", "turn_model_2", " Okay");
    for (let sequence = 16; sequence < 24; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    await conversation.stop();
  });

  it("lets the user's forming words play on when the provider itself says when the reply is cut", async () => {
    const provider = new FakeProvider();
    provider.reportsInterruptions = true;
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Counting one");
    for (let sequence = 0; sequence < 8; sequence += 1) provider.playOpus(sequence);
    provider.speak("user", "turn_user_2", " Mm");
    expect(component.io.clears).toBe(0);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    expect(conversation.state()).toBe("speaking");
    provider.listener?.onSignal({ kind: "interrupted" });
    expect(component.io.queuedSamples()).toBe(0);
    await conversation.stop();
  });

  it("keeps model audio that arrives before its turn is announced when the user speaks", async () => {
    const provider = new FakeProvider();
    const { component } = run(provider);
    await flush();
    for (let sequence = 0; sequence < 8; sequence += 1) provider.playOpus(sequence);
    const queued = component.io.queuedSamples();
    expect(queued).toBeGreaterThan(0);
    provider.speak("user", "turn_user_1", "Hello");
    expect(component.io.clears).toBe(0);
    provider.speak("model", "turn_model_1", " Hi");
    for (let sequence = 8; sequence < 16; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBeGreaterThan(queued);
  });

  it("ends with the provider's refusal and never opens the microphone", async () => {
    const provider = new FakeProvider().refuse("Placeholder refused voice for this sign-in.");
    const { component, events, conversation } = run(provider);
    expect(await conversation.ended).toBe("Placeholder refused voice for this sign-in.");
    expect(component.io.inputOpen).toBe(false);
    expect(component.io.stopped).toBe(true);
    expect(states(events)).toEqual(["connecting", "ended"]);
    expect(events.at(-1)).toEqual({
      kind: "ended",
      reason: "Placeholder refused voice for this sign-in.",
      cause: "refused",
    });
  });

  it("says who ended it: the user, the call dropping, or devices that would not open", async () => {
    const stopped = run(new FakeProvider());
    await flush();
    await stopped.conversation.stop("Placeholder ending.");
    expect(stopped.events.at(-1)).toEqual({
      kind: "ended",
      reason: "Placeholder ending.",
      cause: "stopped",
    });

    const provider = new FakeProvider();
    const lost = run(provider);
    await flush();
    provider.listener?.onClosed("The placeholder call closed.");
    expect(await lost.conversation.ended).toBe("The placeholder call closed.");
    expect(lost.events.at(-1)).toMatchObject({ kind: "ended", cause: "lost" });
    expect(lost.component.io.stopped).toBe(true);

    const broken = new FakeAudioComponent();
    broken.openVoiceIo = async () => {
      throw new Error("no input device");
    };
    const devices = run(new FakeProvider(), idleDelegate, broken);
    await devices.conversation.ended;
    expect(devices.conversation.state()).toBe("ended");
    expect(devices.events.at(-1)).toEqual({
      kind: "ended",
      reason: "The microphone or speaker could not be opened: no input device.",
      cause: "devices",
    });
  });

  it("names each turn, and marks a model turn the user spoke over as interrupted", async () => {
    const provider = new FakeProvider();
    const { events, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", "Counting one");
    provider.speak("user", "turn_user_1", "Stop");
    provider.speak("model", "turn_model_1", "Counting one, two", true);
    provider.speak("user", "turn_user_1", "Stop.", true);
    provider.speak("model", "turn_model_2", "Stopped.", true);
    expect(
      events.flatMap((event) => (event.kind === "transcript" && event.final ? [event] : [])),
    ).toEqual([
      {
        kind: "transcript",
        speaker: "model",
        turnId: "turn_model_1",
        text: "Counting one, two",
        final: true,
        interrupted: true,
      },
      { kind: "transcript", speaker: "user", turnId: "turn_user_1", text: "Stop.", final: true },
      {
        kind: "transcript",
        speaker: "model",
        turnId: "turn_model_2",
        text: "Stopped.",
        final: true,
      },
    ]);
    await conversation.stop();
  });

  it("asks the call for a speed once it is live, and again on each change", async () => {
    const provider = new FakeProvider(true);
    const { conversation } = run(provider);
    conversation.setSpeed(1.5);
    await flush();
    expect(provider.call.speeds).toEqual([]);
    provider.go();
    await flush();
    expect(provider.call.speeds).toEqual([1.5]);
    conversation.setSpeed(1.5);
    conversation.setSpeed(2);
    expect(provider.call.speeds).toEqual([1.5, 2]);
    await conversation.stop();
  });

  it("moves to other devices and changes local speed without sending the provider anything", async () => {
    const provider = new FakeProvider();
    const { component, events, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Hi");
    for (let sequence = 0; sequence < 10; sequence += 1) provider.playOpus(sequence);
    await conversation.switchDevices({ input: "input-headset", output: "output-headset" });
    conversation.setPlaybackSpeed(1.5);
    expect(component.io.request).toMatchObject({
      input: "input-headset",
      output: "output-headset",
    });
    expect(component.io.queuedSamples()).toBe(10 * 960);
    expect(provider.call.sent).toEqual([]);
    expect(provider.call.speeds).toEqual([]);
    expect(conversation.state()).toBe("speaking");
    expect(events.some((event) => event.kind === "notice")).toBe(false);
    component.io.speak(tone(48_000, 100));
    expect(provider.call.sent.length).toBe(5);
    await conversation.stop();
  });

  it("says a new device would not open and which one the call stays on", async () => {
    const provider = new FakeProvider();
    const component = new FakeAudioComponent({ refusedDevices: ["output-headset"] });
    const { events, conversation } = run(provider, idleDelegate, component);
    await flush();
    await conversation.switchDevices({ output: "output-headset" });
    expect(events.filter((event) => event.kind === "notice")).toEqual([
      {
        kind: "notice",
        message: "The new speaker could not be opened; staying on Built-in Speakers.",
        devices: true,
      },
    ]);
    await conversation.stop();
  });

  it("releases the microphone and the speaker before stop returns, then closes the call", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", " Hi");
    provider.playOpus(0);
    const stopping = conversation.stop();
    expect(component.io.stopped).toBe(true);
    expect(component.io.inputOpen).toBe(false);
    expect(conversation.microphoneOpen()).toBe(false);
    await stopping;
    expect(provider.call.closed).toBe(true);
    expect(conversation.state()).toBe("ended");
  });

  it("waits for capture and ignores a superseded opening after a rapid mute cycle", async () => {
    const provider = new FakeProvider(true);
    const { component, conversation, events } = run(provider);
    await flush();
    const initial = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    component.io.openInput = () => initial.promise;
    provider.go();
    await flush();
    expect(conversation.state()).toBe("connecting");
    expect(conversation.microphoneOpen()).toBeFalse();
    conversation.setMuted(true);
    component.io.openInput = () => resumed.promise;
    conversation.setMuted(false);
    initial.resolve();
    await flush();
    expect(conversation.state()).toBe("connecting");
    expect(events.some((event) => event.kind === "microphone" && event.open)).toBeFalse();
    resumed.resolve();
    await flush();
    expect(conversation.microphoneOpen()).toBeTrue();
    expect(conversation.state()).toBe("listening");
    await conversation.stop();
  });

  it("closes the microphone at the device while muted", async () => {
    const provider = new FakeProvider();
    const { component, events, conversation } = run(provider);
    await flush();
    conversation.setMuted(true);
    expect(component.io.inputOpen).toBe(false);
    expect(events.at(-1)).toEqual({ kind: "microphone", open: false, muted: true });
    conversation.setMuted(false);
    expect(component.io.inputOpen).toBe(true);
    await conversation.stop();
  });

  it("keeps the model silent while text leads, and from the next turn after a key silences it", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    conversation.setLead("text");
    provider.speak("model", "turn_model_1", " Hi");
    provider.playOpus(0);
    provider.playOpus(1);
    provider.playOpus(2);
    provider.playOpus(3);
    expect(component.io.queuedSamples()).toBe(0);
    conversation.setLead("voice");
    provider.speak("model", "turn_model_2", " Again");
    for (let sequence = 4; sequence < 12; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    conversation.silence();
    expect(component.io.queuedSamples()).toBe(0);
    expect(conversation.state()).toBe("listening");
    await conversation.stop();
  });

  it("stops the work it handed over when the voice model asks, and at the end", async () => {
    const provider = new FakeProvider();
    const cancelled: string[] = [];
    const { conversation } = run(provider, {
      run: (request, _reply, cancel) =>
        new Promise<void>((resolve) => {
          cancel.addEventListener("abort", () => {
            cancelled.push(`${request.id}:${cancel.reason}`);
            resolve();
          });
        }),
    });
    await flush();
    provider.listener?.onSignal({ kind: "work", request: { id: "item_work_1", text: "Count." } });
    expect(conversation.state()).toBe("listening");
    expect(conversation.workPending()).toBe(true);
    provider.listener?.onSignal({ kind: "cancelWork" });
    await flush();
    expect(cancelled).toEqual([`item_work_1:${WORK_WITHDRAWN}`]);
    expect(conversation.state()).toBe("listening");
    provider.listener?.onSignal({ kind: "work", request: { id: "item_work_2", text: "Again." } });
    await conversation.stop();
    expect(cancelled).toEqual([`item_work_1:${WORK_WITHDRAWN}`, `item_work_2:${WORK_OUTLIVED}`]);
  });

  it("drops playback when the provider says the user cut the reply", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();
    provider.speak("model", "turn_model_1", "One, two");
    provider.listener?.onAudio({
      encoding: "pcm16",
      pcm: new Uint8Array(4_800),
      sampleRate: 24_000,
    });
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    provider.listener?.onSignal({ kind: "interrupted" });
    expect(component.io.queuedSamples()).toBe(0);
    expect(conversation.state()).toBe("listening");
    provider.listener?.onAudio({
      encoding: "pcm16",
      pcm: new Uint8Array(4_800),
      sampleRate: 24_000,
    });
    expect(component.io.queuedSamples()).toBe(0);
    provider.speak("model", "turn_model_2", "Right.");
    provider.listener?.onAudio({
      encoding: "pcm16",
      pcm: new Uint8Array(4_800),
      sampleRate: 24_000,
    });
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    await conversation.stop();
  });

  it("sends the microphone in the format the provider takes", async () => {
    const provider = new FakeProvider();
    provider.outgoing = { encoding: "pcm16", sampleRate: 16_000, frameMilliseconds: 40 };
    const { component, conversation } = run(provider);
    await flush();
    component.io.speak(tone(48_000, 100));
    expect(provider.call.sent.map((frame) => frame.length)).toEqual([1_280, 1_280]);
    await conversation.stop();
  });

  it("tells the provider through CallListener.playbackDrained when speaker playout empties", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();

    provider.speak("model", "turn_model_1", "Hello");
    for (let sequence = 0; sequence < 5; sequence += 1) provider.playOpus(sequence);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);

    let drained = false;
    const waiting = provider.listener?.playbackDrained?.().then(() => {
      drained = true;
    });
    expect(waiting).toBeDefined();
    await Bun.sleep(40);
    expect(drained).toBe(false);

    component.io.play(component.io.queuedSamples());
    await waiting;
    expect(drained).toBe(true);

    await conversation.stop();
  });

  it("leaves speaking as soon as queued audio drains even while the model turn is still open, and returns to listening on playbackEnded", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();

    provider.speak("model", "turn_model_1", "Hello");
    for (let sequence = 0; sequence < 5; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");

    component.io.drain();
    await until(() => conversation.state() === "thinking", "speaking to end on drain");
    expect(conversation.state()).toBe("thinking");

    provider.listener?.onSignal({ kind: "playbackEnded" });
    expect(conversation.state()).toBe("listening");

    await conversation.stop();
  });

  it("stays speaking while queued audio plays after playbackEnded, then returns to listening on drain", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();

    provider.speak("model", "turn_model_1", "Hello");
    for (let sequence = 0; sequence < 5; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");

    provider.listener?.onSignal({ kind: "playbackEnded" });
    expect(conversation.state()).toBe("speaking");

    component.io.drain();
    await until(() => conversation.state() === "listening", "listening after drain");
    expect(conversation.state()).toBe("listening");

    await conversation.stop();
  });

  it("returns to listening when a final line with a different turnId arrives after audio drained", async () => {
    const provider = new FakeProvider();
    const { component, conversation } = run(provider);
    await flush();

    provider.speak("model", "msg_api_1", "Hello");
    for (let sequence = 0; sequence < 5; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");

    component.io.drain();
    await until(() => conversation.state() === "thinking", "drain leaves speaking");

    provider.speak("model", "uuid-chat-1", "Hello", true);
    expect(conversation.state()).toBe("listening");

    await conversation.stop();
  });

  it("keeps speaking until locally stretched audio drains, without delaying captions, and cuts cleanly on barge-in", async () => {
    const provider = new FakeProvider();
    const { component, events, conversation } = run(
      provider,
      idleDelegate,
      new FakeAudioComponent(),
      0.75,
    );
    await flush();

    provider.speak("model", "turn_1", "Counting slowly");
    expect(
      events.some(
        (event) => event.kind === "transcript" && event.text === "Counting slowly" && !event.final,
      ),
    ).toBe(true);

    for (let sequence = 0; sequence < 25; sequence += 1) provider.playOpus(sequence);
    provider.speak("model", "turn_1", "Counting slowly.", true);
    provider.listener?.onSignal({ kind: "playbackEnded" });
    expect(conversation.state()).toBe("speaking");

    // Draining only the first 0.5 s (24,000 samples) leaves stretched audio still queued.
    await Bun.sleep(150);
    const totalQueued = component.io.queuedSamples();
    expect(totalQueued).toBeGreaterThan(30_000);
    component.io.play(24_000);
    await Bun.sleep(30);
    expect(conversation.state()).toBe("speaking");

    component.io.drain();
    await until(() => conversation.state() === "listening", "listening after stretched drain");
    expect(conversation.state()).toBe("listening");

    // Barge-in drops stretched playback immediately.
    provider.speak("model", "turn_2", "Second reply");
    for (let sequence = 30; sequence < 40; sequence += 1) provider.playOpus(sequence);
    expect(conversation.state()).toBe("speaking");
    conversation.silence();
    expect(conversation.state()).toBe("listening");
    expect(component.io.queuedSamples()).toBe(0);

    await conversation.stop();
  });
});
