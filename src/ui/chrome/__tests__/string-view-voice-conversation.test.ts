import { afterEach, describe, expect, it } from "bun:test";
import stripAnsi from "strip-ansi";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import {
  type VoiceConversationView,
  voiceConversationActions,
} from "@/store/voice-conversation/index.ts";
import { stringWidth } from "@/terminal-runtime";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { buildStringViewRoot } from "@/ui/app/string-view-root.ts";
import { STRING_VIEW_DEMO_BROKER_STATE } from "@/ui/chrome/status/string-view-state.ts";
import { voiceStatusRows } from "@/ui/chrome/string-view-voice-conversation.ts";
import { Color } from "@/ui/theme/theme.ts";

const initialAppState = appStore.getState();

const LISTENING: VoiceConversationView = {
  active: true,
  controlsOpen: false,
  panelVisible: true,
  provider: "Codex",
  state: "listening",
  startedAt: 1_000_000,
  microphoneOpen: true,
  muted: false,
  lead: "voice",
  takingTurns: false,
  notice: null,
  lines: [],
  forming: [],
};

function plain(view: VoiceConversationView, width: number): string[] {
  return voiceStatusRows(view, width).map((row) => stripAnsi(row));
}

afterEach(() => {
  voiceConversationActions.end();
  appStore.setState(() => initialAppState);
});

describe("the spoken conversation status row", () => {
  it("renders one line at width 124 for every active state without provider, clock or mic open", () => {
    for (const [state, label] of [
      ["connecting", "connecting…"],
      ["listening", "listening"],
      ["thinking", "thinking"],
      ["speaking", "speaking"],
    ] as const) {
      expect(plain({ ...LISTENING, state, notice: "low quota", takingTurns: true }, 124)).toEqual([
        `  ${state === "connecting" ? "…" : "✔"} Call · ${label} · ctrl+x m to mute · ctrl+x h to hang up`,
      ]);
    }
    expect(plain({ ...LISTENING, provider: "Claude" }, 124)).toEqual(plain(LISTENING, 124));
  });

  it("shows Call muted and to unmute when muted, the mark colored and the rest muted", () => {
    const live = voiceStatusRows(LISTENING, 124);
    const muted = voiceStatusRows({ ...LISTENING, muted: true, microphoneOpen: false }, 124);

    expect(muted.map(stripAnsi)).toEqual([
      "  ✔ Call muted · listening · ctrl+x m to unmute · ctrl+x h to hang up",
    ]);
    expect(live[0]).toContain(`${renderTextWithStyles("✔ ", { color: Color.success })}Call`);
    expect(muted[0]).toContain(`${renderTextWithStyles("✔ ", { color: Color.warning })}Call muted`);
    expect(live[0]).toContain(renderTextWithStyles("listening", { color: Color.muted }));
    expect(live[0]).toContain(renderTextWithStyles("ctrl+x m to mute", { color: Color.muted }));
    expect(muted[0]).toContain(renderTextWithStyles("ctrl+x m to unmute", { color: Color.muted }));
  });

  it("shows ctrl+t to show only when the talk card is hidden", () => {
    expect(plain(LISTENING, 124)).toEqual([
      "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up",
    ]);
    expect(plain({ ...LISTENING, panelVisible: false }, 124)).toEqual([
      "  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up · ctrl+t to show",
    ]);
  });

  it("marks a connecting call with three dots and a connected one with the check", () => {
    const connecting = voiceStatusRows({ ...LISTENING, state: "connecting" }, 124);
    expect(connecting[0]).toContain(`${renderTextWithStyles("… ", { color: Color.muted })}Call`);
    expect(voiceStatusRows(LISTENING, 124)[0]).toContain(
      `${renderTextWithStyles("✔ ", { color: Color.success })}Call`,
    );
  });

  it("wraps cleanly at width 52 without cutting any fact or shortcut", () => {
    expect(plain(LISTENING, 52)).toEqual([
      "  ✔ Call · listening",
      "  ctrl+x m to mute · ctrl+x h to hang up",
    ]);
    expect(plain({ ...LISTENING, muted: true }, 52)).toEqual([
      "  ✔ Call muted · listening",
      "  ctrl+x m to unmute · ctrl+x h to hang up",
    ]);
    for (const state of ["connecting", "listening", "thinking", "speaking"] as const) {
      const rows = plain({ ...LISTENING, state }, 52);
      const mark = state === "connecting" ? "…" : "✔";
      const label = state === "connecting" ? "connecting…" : state;
      expect(rows).toEqual([
        `  ${mark} Call · ${label}`,
        "  ctrl+x m to mute · ctrl+x h to hang up",
      ]);
      for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(52);
    }
  });

  it("keeps the opened controls row actions intact and wraps on narrow terminals", () => {
    const controls = { ...LISTENING, controlsOpen: true };
    expect(plain(controls, 124)).toEqual([
      "  ✔ Call · listening · m mute · v text · s quiet · x end · Esc cancel",
    ]);
    expect(plain({ ...controls, muted: true, lead: "text" }, 52)).toEqual([
      "  ✔ Call muted · listening",
      "  m unmute · v voice · s quiet · x end · Esc cancel",
    ]);
    expect(plain({ ...controls, muted: true, lead: "text" }, 40)).toEqual([
      "  ✔ Call muted · listening",
      "  m unmute v voice s quiet x end Esc",
    ]);
    for (const [width, maxRows] of [
      [24, 4],
      [32, 3],
      [40, 3],
      [52, 2],
      [124, 1],
    ] as const) {
      for (const controlsOpen of [false, true]) {
        const rows = plain({ ...LISTENING, controlsOpen, microphoneOpen: false }, width);
        expect(rows.join(" ")).toContain("✔ Call");
        expect(rows.join(" ")).toContain("listening");
        expect(rows.join(" ")).toContain(controlsOpen ? "Esc" : "ctrl+x h to hang up");
        expect(rows.length).toBeLessThanOrEqual(maxRows);
        for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("renders under the prompt and below the permission-mode row in the string-view root", () => {
    const root = buildStringViewRoot();
    dispatch({
      type: "engine/setSlice",
      key: "broker",
      value: { ...STRING_VIEW_DEMO_BROKER_STATE, permissionMode: "accept-edits" },
    });
    voiceConversationActions.begin("Claude");
    voiceConversationActions.update({ state: "listening", microphoneOpen: true });
    const rows = root.render(124).map(stripAnsi);
    const promptRow = rows.findIndex((row) => row.includes("❯"));
    const modeRow = rows.findIndex((row) => row.includes("accept edits on"));
    const callRow = rows.findIndex((row) =>
      row.includes("✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up"),
    );

    expect(promptRow).toBeGreaterThanOrEqual(0);
    expect(modeRow).toBeGreaterThan(promptRow);
    expect(callRow).toBeGreaterThan(modeRow);
  });
});
