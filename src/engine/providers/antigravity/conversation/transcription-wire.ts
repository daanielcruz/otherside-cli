import {
  boolField,
  boolOf,
  bytesField,
  fieldOf,
  messageField,
  nestedFields,
  readFields,
  stringField,
  textOf,
  varintField,
} from "./protobuf.ts";

export const TRANSCRIPTION_STREAM_PATH =
  "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent";

const END_SENSITIVITY_HIGH = 1;
const SILENCE_MILLISECONDS = 500;
const MICROPHONE_MIME_TYPE = "audio/pcm;rate=16000";

/** The service finds the start and end of speech itself; the client only streams audio. */
export function transcriptionSetupMessage(model: string): Buffer {
  return messageField(1, [
    stringField(1, model),
    messageField(5, [
      messageField(6, [
        boolField(1, false),
        varintField(4, END_SENSITIVITY_HIGH),
        varintField(5, SILENCE_MILLISECONDS),
      ]),
    ]),
    messageField(8, []),
  ]);
}

export function transcriptionAudioMessage(pcm: Uint8Array): Buffer {
  return messageField(3, [
    messageField(1, [stringField(1, MICROPHONE_MIME_TYPE), bytesField(2, pcm)]),
  ]);
}

/** Ends the recogniser's turn; the stream stays open for the next one. */
export function transcriptionTurnEndMessage(): Buffer {
  return messageField(3, [boolField(2, true)]);
}

export type TranscriptionServerMessage =
  | { kind: "ready" }
  | { kind: "text"; text: string; final: boolean }
  | { kind: "other" };

export function readTranscriptionMessage(buffer: Buffer): TranscriptionServerMessage {
  const fields = readFields(buffer);
  if (fieldOf(fields, 1)) return { kind: "ready" };
  const content = nestedFields(fields, 2);
  const final = fieldOf(content, 6);
  const interim = fieldOf(content, 11);
  const transcription = final ?? interim;
  if (!transcription?.bytes || boolOf(fieldOf(content, 2))) return { kind: "other" };
  return {
    kind: "text",
    text: textOf(fieldOf(readFields(transcription.bytes), 1)),
    final: final !== undefined,
  };
}
