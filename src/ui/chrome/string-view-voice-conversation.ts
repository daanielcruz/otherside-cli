import { appStore } from "@/store/app-store/index.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import {
  type VoiceConversationView,
  voiceConversationActions,
  voiceConversationStore,
} from "@/store/voice-conversation/index.ts";
import { stringWidth } from "@/terminal-runtime";
import type {
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { cellRows } from "@/terminal-runtime/text/ansi-slice.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { KeyAction } from "@/ui/keys/actions.ts";
import { chordsFor } from "@/ui/keys/resolver.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { truncateToWidth } from "@/ui/transcript/tool-render/format.ts";

const INDENT = "  ";

const DIRECT_HINTS: ReadonlyArray<[KeyAction, (view: VoiceConversationView) => string | null]> = [
  ["voice:toggleMicrophone", (view) => (view.muted ? "to unmute" : "to mute")],
  ["voice:end", () => "to hang up"],
  ["voice:togglePanel", (view) => (view.panelVisible ? null : "to show")],
];

const CONTROL_HINTS: ReadonlyArray<[KeyAction, (view: VoiceConversationView) => string]> = [
  ["voice:toggleMicrophone", (view) => (view.muted ? "unmute" : "mute")],
  ["voice:switchLead", (view) => (view.lead === "voice" ? "text" : "voice")],
  ["voice:silence", () => "quiet"],
  ["voice:end", () => "end"],
];

function hints(view: VoiceConversationView, columns: number): string[] {
  if (!view.controlsOpen) {
    return DIRECT_HINTS.flatMap(([action, label]) => {
      const text = label(view);
      if (text === null) return [];
      const chord = chordsFor(action, "voice")[0];
      return chord ? [`${chord} ${text}`] : [];
    });
  }
  const actions = CONTROL_HINTS.flatMap(([action, label]) => {
    const chord = chordsFor(action, "voiceControls")[0];
    return chord ? [`${chord} ${label(view)}`] : [];
  });
  const cancel = chordsFor("voice:toggleControls", "voiceControls")[0];
  if (!cancel) return actions;
  const key = cancel === "escape" ? "Esc" : cancel;
  const labeled = [...actions, `${key} cancel`];
  return stringWidth(labeled.join(" ")) <= columns ? labeled : [...actions, key];
}

/** Keep each fact and shortcut intact, dropping separators before wrapping a narrow row. */
function compactRows(parts: string[], columns: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const part of parts) {
    const next = row ? `${row} ${part}` : part;
    if (row && stringWidth(next) > columns) {
      rows.push(row);
      row = part;
    } else {
      row = next;
    }
  }
  if (row) rows.push(row);
  return rows;
}

/** The row's word for what the call is doing; opening reads with an ellipsis. */
export function callActivityLabel(state: VoiceConversationView["state"]): string {
  return state === "connecting" ? `connecting${Glyph.ellipsis}` : state;
}

export function voiceStatusRows(view: VoiceConversationView, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  const indent = columns > INDENT.length ? INDENT : "";
  const inner = Math.max(1, columns - indent.length);
  const connecting = view.state === "connecting";
  const mark = renderTextWithStyles(`${connecting ? Glyph.ellipsis : Glyph.check} `, {
    color: connecting ? Color.muted : view.muted ? Color.warning : Color.success,
  });
  const label = truncateToWidth(view.muted ? "Call muted" : "Call", Math.max(1, inner - 2));
  const head = `${mark}${label}`;
  const facts = [
    head,
    renderTextWithStyles(truncateToWidth(callActivityLabel(view.state), inner), {
      color: Color.muted,
    }),
  ];
  const keys = hints(view, inner).map((hint) =>
    renderTextWithStyles(truncateToWidth(hint, inner), { color: Color.muted }),
  );
  const rows = layoutRows(facts, keys, inner);
  return indent ? rows.map((row) => `${indent}${row}`) : rows;
}

function layoutRows(facts: string[], keys: string[], columns: number): string[] {
  const parts = [...facts, ...keys];
  const full = fittingLine(parts, columns);
  if (full) return [full];
  const status = fittingLine(facts, columns);
  const shortcuts = fittingLine(keys, columns);
  if (status && shortcuts) return [status, shortcuts];
  return compactRows(parts, columns).flatMap((row) => cellRows(row, columns));
}

function fittingLine(parts: string[], columns: number): string | undefined {
  return [renderTextWithStyles(Glyph.divider, { color: Color.muted }), " "]
    .map((separator) => parts.join(separator))
    .find((line) => stringWidth(line) <= columns);
}

/** The running call's rows, none without a call. */
export function activeCallRows(width: number): string[] {
  const view = voiceConversationStore.getState();
  return view.active ? voiceStatusRows(view, width) : [];
}

/** The footer's last row while a spoken conversation runs; nothing otherwise. */
export class StringViewVoiceConversation implements StringComponent {
  private readonly unsubs: (() => void)[] = [];

  mount(ctx: StringViewContext): void {
    this.unmount();
    // A surface can open and close without a key reaching the root in between.
    let panel = overlayStore.getState().openStack.at(-1);
    this.unsubs.push(
      voiceConversationStore.subscribe(ctx.requestRender),
      appStore.subscribe(() => {
        if (appStore.getState().view.transcriptScreen === "detailed") {
          voiceConversationActions.closeControls();
        }
      }),
      overlayStore.subscribe(() => {
        const next = overlayStore.getState().openStack.at(-1);
        if (panel === next) return;
        panel = next;
        voiceConversationActions.closeControls();
      }),
    );
    ctx.requestRender();
  }

  unmount(): void {
    for (const unsub of this.unsubs.splice(0)) unsub();
  }

  render(width: number): string[] {
    return activeCallRows(width);
  }
}
