/**
 * Live socket frames in the order and shapes of a recorded call, with every id, word and
 * account value replaced by a placeholder. The recorded call had no interruption, so
 * `interruptionFrames` is built from the same vocabulary: the user's first words arrive
 * while the model's turn is still open.
 */

export const CALL_ID = "rtc_placeholder_call_000000000000";
export const WORK_ITEM_ID = "item_placeholder_work_01";
export const WORK_TEXT = "Hello. What is this project about?";

type Frame = Record<string, unknown>;

let pieceCounter = 0;
function pieceId(): string {
  pieceCounter += 1;
  return `item_placeholder_piece_${String(pieceCounter).padStart(3, "0")}`;
}

function sessionStarted(): Frame {
  return {
    type: "session.started",
    session: { id: CALL_ID, status: "active", expires_at: 1_700_007_200 },
  };
}

function audioCopies(startMs: number): Frame[] {
  return [
    { type: "session.input_audio.append", audio: "A".repeat(12_800) },
    {
      type: "session.output_audio.delta",
      delta: "A".repeat(12_800),
      start_ms: startMs,
      end_ms: startMs + 200,
    },
  ];
}

/** One spoken turn: each piece as a transcript item and a turn event, as the server sends them. */
function turnFrames(
  turnId: string,
  role: "user" | "assistant",
  pieces: string[],
  startMs: number,
): { opening: Frame[]; done: Frame } {
  const transcriptType = role === "user" ? "input_transcript" : "output_transcript";
  const opening: Frame[] = [];
  let transcript = "";
  pieces.forEach((piece, index) => {
    const start = startMs + index * 200;
    const span = { end_ms: start + 200, start_ms: start };
    opening.push({
      type: `${transcriptType}.added`,
      end_ms: span.end_ms,
      item: { id: pieceId(), type: transcriptType, text: piece },
      start_ms: span.start_ms,
    });
    transcript += piece;
    opening.push(
      index === 0
        ? {
            type: "turn.created",
            turn: { id: turnId, end_ms: span.end_ms, role, start_ms: startMs, transcript },
          }
        : { type: "turn.delta", delta: piece, ...span, turn_id: turnId },
    );
  });
  const endMs = startMs + pieces.length * 200;
  return {
    opening,
    done: {
      type: "turn.done",
      turn: { id: turnId, end_ms: endMs, role, start_ms: startMs, transcript },
    },
  };
}

function usageUpdated(audioMs: number): Frame {
  return {
    type: "session.usage.updated",
    usage: { audio_duration_ms: audioMs, backend_model_usage: [] },
    usage_limit: { status: null, reset_seconds: null },
  };
}

export function openingFrames(): Frame[] {
  return [sessionStarted(), ...audioCopies(200)];
}

/** A greeting and the model's reply: the user's turn closes with the reply's first piece. */
export function greetingFrames(): Frame[] {
  const user = turnFrames("turn_placeholder_user_1", "user", ["Hello", ", there"], 3_800);
  const model = turnFrames(
    "turn_placeholder_model_1",
    "assistant",
    [" Hi", "! How are you?"],
    6_600,
  );
  const [firstModelPiece, modelCreated, ...modelRest] = model.opening;
  return [
    ...user.opening,
    ...audioCopies(4_400),
    firstModelPiece as Frame,
    user.done,
    modelCreated as Frame,
    ...modelRest,
    model.done,
    usageUpdated(14_400),
  ];
}

/** A question the model hands to the client, then its one-sentence acknowledgement. */
export function delegationFrames(): Frame[] {
  const user = turnFrames(
    "turn_placeholder_user_2",
    "user",
    [" Hello.", " What is", " this project", " about?"],
    12_200,
  );
  const acknowledgement = turnFrames(
    "turn_placeholder_model_2",
    "assistant",
    [" Let me", " look."],
    18_600,
  );
  const [firstAckPiece, ackCreated, ...ackRest] = acknowledgement.opening;
  return [
    ...user.opening,
    {
      type: "delegation.created",
      item: {
        id: WORK_ITEM_ID,
        type: "delegation",
        content: [{ type: "input_text", text: WORK_TEXT }],
        handoff_id: "handoff_1",
        target: "client",
        user_bidi_turn_id: "turn_placeholder_user_2",
      },
      offset_ms: 18_400,
    },
    firstAckPiece as Frame,
    user.done,
    ackCreated as Frame,
    ...ackRest,
    acknowledgement.done,
  ];
}

/** The server's acknowledgement of one reply piece. */
export function replyAcknowledged(startMs: number): Frame {
  return {
    type: "delegation.context.appended",
    delegation_item_id: WORK_ITEM_ID,
    end_ms: startMs + 200,
    start_ms: startMs,
  };
}

export function summaryFrames(): Frame[] {
  const summary = turnFrames(
    "turn_placeholder_model_3",
    "assistant",
    [" It is", " a placeholder", " project."],
    30_600,
  );
  return [...summary.opening, summary.done, usageUpdated(29_800)];
}

/** The model is counting; the user speaks over it before its turn ends. */
export function interruptionFrames(): { modelSpeaking: Frame[]; userSpeaks: Frame[] } {
  const model = turnFrames(
    "turn_placeholder_model_4",
    "assistant",
    [" One,", " two,", " three,"],
    40_000,
  );
  const user = turnFrames("turn_placeholder_user_3", "user", [" Stop"], 40_400);
  return { modelSpeaking: model.opening, userSpeaks: user.opening };
}
