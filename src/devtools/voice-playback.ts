import { diagnosticPath, isStreamEnabled, writeDiagnostic } from "@/devtools/diagnostics.ts";
import type { CallPlaybackSetup, ReplyPlaybackStats } from "@/engine/voice/conversation/audio.ts";
import type { ReplyPlaybackDetail } from "@/engine/voice/conversation/playback-trace.ts";

export interface PlaybackReports {
  reportCall(call: CallPlaybackSetup): void;
  reportPlayback(stats: ReplyPlaybackStats, detail: ReplyPlaybackDetail): void;
}

/**
 * Where a conversation with `provider` reports its playout: one `call` line when its first
 * audio arrives and one `reply` line per reply. Null unless `OTHERSIDE_VOICE_PLAYBACK_DIAG` is
 * on, and then the conversation collects and writes nothing.
 */
export function playbackReports(provider: string): PlaybackReports | null {
  if (!isStreamEnabled("voice-playback")) return null;
  const path = diagnosticPath({ stream: "voice-playback" });
  return {
    reportCall: (call) =>
      writeDiagnostic(path, { kind: "call", at: new Date().toISOString(), provider, ...call }),
    reportPlayback: (stats, detail) =>
      writeDiagnostic(path, { kind: "reply", at: new Date().toISOString(), ...stats, ...detail }),
  };
}
