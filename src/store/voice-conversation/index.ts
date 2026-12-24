import type {
  ConversationLead,
  ConversationSpeaker,
  ConversationState,
} from "@/engine/voice/conversation/contract.ts";
import { revisedLineIndex } from "@/engine/voice/conversation/utterance.ts";
import { makeStore, type Store } from "@/kernel/std/state/make-store.ts";

/** One line of talk kept for the voice panel and the detailed transcript. */
export interface VoicePanelLine {
  readonly speaker: ConversationSpeaker;
  readonly text: string;
  /** The utterance a user line closes, as the provider names it. */
  readonly turnId?: string;
}

/** What the status row and voice panel show of a spoken conversation while one runs. */
export interface VoiceConversationView {
  readonly active: boolean;
  readonly controlsOpen: boolean;
  readonly panelVisible: boolean;
  readonly provider: string;
  readonly state: ConversationState;
  /** When the call went live; null while connecting. */
  readonly startedAt: number | null;
  readonly microphoneOpen: boolean;
  readonly muted: boolean;
  readonly lead: ConversationLead;
  /** The microphone closes while the model speaks: chosen, or no echo canceller was found. */
  readonly takingTurns: boolean;
  readonly notice: string | null;
  readonly lines: readonly VoicePanelLine[];
  /** At most one still-forming line per speaker, in the order they opened. */
  readonly forming: readonly VoicePanelLine[];
}

const initial: VoiceConversationView = {
  active: false,
  controlsOpen: false,
  panelVisible: true,
  provider: "",
  state: "ended",
  startedAt: null,
  microphoneOpen: false,
  muted: false,
  lead: "voice",
  takingTurns: false,
  notice: null,
  lines: [],
  forming: [],
};

export const voiceConversationStore: Store<VoiceConversationView> =
  makeStore<VoiceConversationView>(initial);

export function isVoiceConversationActive(): boolean {
  return voiceConversationStore.getState().active;
}

function updateFormingLines(
  forming: readonly VoicePanelLine[],
  speaker: ConversationSpeaker,
  text: string,
  turnId?: string,
): readonly VoicePanelLine[] {
  const trimmed = text.trim();
  const current = forming.find((line) => line.speaker === speaker);
  if (!trimmed) {
    if (!current || (current.turnId !== undefined && current.turnId !== turnId)) return forming;
    return forming.filter((line) => line !== current);
  }
  if (current?.text === trimmed && current.turnId === turnId) return forming;
  const next = { speaker, text: trimmed, ...(turnId !== undefined ? { turnId } : {}) };
  if (!current) return [...forming, next];
  return forming.map((line) => (line === current ? next : line));
}

/** Tracks when each kept user line landed without adding timestamp fields to VoicePanelLine. */
const lineTimestamps = new WeakMap<VoicePanelLine, number>();

export function voicePanelLineTimestamp(line: VoicePanelLine): number | undefined {
  return lineTimestamps.get(line);
}

/** `lines` with a finished line kept: new, or revising/extending the latest user line in place. */
function withFinishedLine(
  lines: readonly VoicePanelLine[],
  line: VoicePanelLine,
  now: number,
): { lines: readonly VoicePanelLine[]; revisedIndex: number } {
  const candidates = lines.map((kept) => ({
    speaker: kept.speaker,
    text: kept.text,
    turnId: kept.turnId,
    at: lineTimestamps.get(kept),
  }));
  const revised = revisedLineIndex(candidates, {
    speaker: line.speaker,
    text: line.text,
    turnId: line.turnId,
    at: now,
  });
  if (revised === -1) {
    lineTimestamps.set(line, now);
    return { lines: [...lines, line], revisedIndex: -1 };
  }
  return {
    revisedIndex: revised,
    lines: lines.map((kept, index) => {
      if (index !== revised) return kept;
      const updated: VoicePanelLine = {
        ...kept,
        text: line.text,
        ...(line.turnId !== undefined ? { turnId: line.turnId } : {}),
      };
      const originalAt = lineTimestamps.get(kept);
      lineTimestamps.set(updated, originalAt ?? now);
      return updated;
    }),
  };
}

export const voiceConversationActions = {
  begin(provider: string): void {
    voiceConversationStore.setState(() => ({
      ...initial,
      active: true,
      provider,
      state: "connecting",
    }));
  },
  /** The call opens again under the same panel: its talk stays, the old connection's state goes. */
  reconnect(): void {
    voiceConversationStore.setState((prev) =>
      prev.active
        ? {
            ...initial,
            active: true,
            provider: prev.provider,
            state: "connecting",
            panelVisible: prev.panelVisible,
            lines: prev.lines,
          }
        : prev,
    );
  },
  update(
    patch: Partial<Omit<VoiceConversationView, "active" | "provider" | "lines" | "forming">>,
  ): void {
    voiceConversationStore.setState((prev) => {
      if (!prev.active) return prev;
      const changed = Object.entries(patch).some(
        ([key, value]) => prev[key as keyof VoiceConversationView] !== value,
      );
      return changed ? { ...prev, ...patch } : prev;
    });
  },
  togglePanel(): void {
    voiceConversationStore.setState((prev) =>
      prev.active ? { ...prev, panelVisible: !prev.panelVisible } : prev,
    );
  },
  setForming(speaker: ConversationSpeaker, text: string, turnId?: string): void {
    voiceConversationStore.setState((prev) => {
      if (!prev.active) return prev;
      const forming = updateFormingLines(prev.forming, speaker, text, turnId);
      return forming === prev.forming ? prev : { ...prev, forming };
    });
  },
  /** A line finished: its forming text goes, and its words are kept. */
  finishLine(line: VoicePanelLine): void {
    voiceConversationStore.setState((prev) => {
      if (!prev.active) return prev;
      const text = line.text.trim();
      if (text.length === 0) {
        const forming = updateFormingLines(prev.forming, line.speaker, "", line.turnId);
        return forming === prev.forming ? prev : { ...prev, forming };
      }
      const { lines, revisedIndex } = withFinishedLine(prev.lines, { ...line, text }, Date.now());
      let forming = updateFormingLines(prev.forming, line.speaker, "", line.turnId);
      if (revisedIndex !== -1 && line.speaker === "user") {
        forming = forming.some((entry) => entry.speaker === "user")
          ? forming.filter((entry) => entry.speaker !== "user")
          : forming;
      }
      return { ...prev, forming, lines };
    });
  },
  closeControls(): void {
    if (voiceConversationStore.getState().controlsOpen) {
      voiceConversationActions.update({ controlsOpen: false });
    }
  },
  end(): void {
    voiceConversationActions.reset();
  },
  reset(): void {
    voiceConversationStore.setState(() => initial);
  },
};
