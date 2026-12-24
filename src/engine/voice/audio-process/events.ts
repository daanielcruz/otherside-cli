import {
  AUDIO_DIRECTIONS,
  type AudioDevice,
  type AudioDirection,
} from "@/kernel/std/types/audio-device.ts";

/** What the audio process tells of a session without being asked. */
export type AudioEvent =
  | { event: "fallback"; session: number; direction: AudioDirection; device: AudioDevice }
  | { event: "error"; session: number; message: string }
  | { event: "captureError"; session: number; message: string };

export interface AudioReply {
  id: number;
  ok: boolean;
  result: unknown;
  error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseAudioDevice(value: unknown): AudioDevice | null {
  if (!isRecord(value)) return null;
  const { id, name, isDefault } = value;
  if (typeof id !== "string" || typeof name !== "string" || typeof isDefault !== "boolean") {
    return null;
  }
  return { id, name, isDefault };
}

function isDirection(value: unknown): value is AudioDirection {
  return AUDIO_DIRECTIONS.some((direction) => direction === value);
}

export function parseAudioEvent(value: unknown): AudioEvent | null {
  if (!isRecord(value) || typeof value.session !== "number") return null;
  const session = value.session;
  if (value.event === "fallback") {
    const device = parseAudioDevice(value.device);
    if (!device || !isDirection(value.direction)) return null;
    return { event: "fallback", session, direction: value.direction, device };
  }
  if (typeof value.message !== "string") return null;
  if (value.event === "error") return { event: "error", session, message: value.message };
  if (value.event === "captureError") {
    return { event: "captureError", session, message: value.message };
  }
  return null;
}

export function parseAudioReply(value: unknown): AudioReply | null {
  if (!isRecord(value) || typeof value.id !== "number" || typeof value.ok !== "boolean") {
    return null;
  }
  return {
    id: value.id,
    ok: value.ok,
    result: value.result ?? null,
    error: typeof value.error === "string" ? value.error : "the audio process refused",
  };
}
