import {
  type CallListener,
  type ConversationCall,
  type ConversationProvider,
  ConversationRefusal,
  type SessionNews,
  type WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import type { ProtocolClient, ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { RecordingClient } from "./settings-client.ts";

/** A protocol client that keeps every request the agent makes until the test answers it. */
export class ConversationClient implements ProtocolClient {
  readonly log = new RecordingClient();
  readonly asked: Array<{ method: string; params: ProtocolObject; answer(result: unknown): void }> =
    [];

  notify = (method: string, params: ProtocolObject): Promise<void> =>
    this.log.notify(method, params);

  request(method: string, params: ProtocolObject): Promise<unknown> {
    return new Promise((resolve) => {
      this.asked.push({ method, params, answer: resolve });
    });
  }
}

export class ScriptedCall implements ConversationCall {
  readonly sent: Uint8Array[] = [];
  readonly answers: Array<{ id: string; reply: WorkReply }> = [];
  readonly news: SessionNews[] = [];
  readonly speeds: number[] = [];
  closed = false;

  sendAudio(frame: Uint8Array): void {
    this.sent.push(frame);
  }

  answerWork(id: string, reply: WorkReply): void {
    this.answers.push({ id, reply });
  }

  reportSession(news: SessionNews): void {
    this.news.push(news);
  }

  setSpeed(speed: number): void {
    this.speeds.push(speed);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** The voice model's side: what a provider's call would report, told by the test. */
export class ScriptedVoice implements ConversationProvider {
  readonly label = "Placeholder";
  readonly outgoing = { encoding: "pcm16", sampleRate: 24_000, frameMilliseconds: 20 } as const;
  readonly call = new ScriptedCall();
  listener: CallListener | null = null;
  refusal: string | null = null;

  async open(listener: CallListener): Promise<ConversationCall> {
    this.listener = listener;
    if (this.refusal) throw new ConversationRefusal(this.refusal);
    return this.call;
  }

  say(speaker: "user" | "model", turnId: string, text: string, final: boolean): void {
    this.listener?.onSignal({ kind: "speech", speaker, turnId, text, final });
  }

  /** The model's audio, silent unless given. */
  play(pcm: Uint8Array = new Uint8Array(4_800)): void {
    this.listener?.onAudio({ encoding: "pcm16", pcm, sampleRate: 24_000 });
  }

  work(id: string, text: string): void {
    this.listener?.onSignal({ kind: "work", request: { id, text } });
  }

  answersTo(id: string): WorkReply[] {
    return this.call.answers.filter((answer) => answer.id === id).map((answer) => answer.reply);
  }
}
