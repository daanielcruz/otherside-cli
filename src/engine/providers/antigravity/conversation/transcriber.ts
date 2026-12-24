import { type GrpcStream, type GrpcStreamTarget, openGrpcStream } from "./stream.ts";
import {
  readTranscriptionMessage,
  TRANSCRIPTION_STREAM_PATH,
  transcriptionAudioMessage,
  transcriptionSetupMessage,
  transcriptionTurnEndMessage,
} from "./transcription-wire.ts";

export interface SpeechTranscriberListener {
  /** The words recognised so far in the current utterance, or its final text. */
  onText(text: string, final: boolean): void;
  /** The stream is gone; the conversation goes on without interim text. */
  onLost(): void;
}

/** The recogniser stream beside a conversation: microphone audio up, the user's words down. */
export class SpeechTranscriber {
  private readonly stream: GrpcStream;
  private closed = false;

  constructor(
    target: Pick<GrpcStreamTarget, "origin" | "accessToken">,
    model: string,
    private readonly listener: SpeechTranscriberListener,
  ) {
    this.stream = openGrpcStream(
      { ...target, path: TRANSCRIPTION_STREAM_PATH, agent: "library", connection: { kind: "own" } },
      {
        onMessage: (message) => {
          const read = readTranscriptionMessage(message);
          if (read.kind === "text" && !this.closed) this.listener.onText(read.text, read.final);
        },
        onEnd: () => {
          if (this.closed) return;
          this.closed = true;
          this.listener.onLost();
        },
      },
    );
    this.stream.send(transcriptionSetupMessage(model));
  }

  hear(frame: Uint8Array): void {
    if (!this.closed) this.stream.send(transcriptionAudioMessage(frame));
  }

  endUtterance(): void {
    if (!this.closed) this.stream.send(transcriptionTurnEndMessage());
  }

  /** Ends the audio, then cancels the call and closes its connection. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.send(transcriptionTurnEndMessage());
    this.stream.reset();
  }
}
