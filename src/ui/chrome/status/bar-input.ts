import { PERMISSION_MODE_DISPLAY } from "@/kernel/std/types/permission-mode.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { Color, Glyph } from "@/ui/theme/theme.ts";

export interface PermissionChip {
  symbol: string;
  text: string;
  color: TerminalColor;
}

export function permissionChip(state: BrokerState): PermissionChip | null {
  const fastForward = Glyph.fastForward.repeat(2);
  const text = `${PERMISSION_MODE_DISPLAY[state.permissionMode].phrase} on`;
  if (state.permissionMode === "yolo") {
    return { symbol: fastForward, text, color: Color.modeYolo };
  }
  if (state.permissionMode === "accept-edits") {
    return { symbol: fastForward, text, color: Color.modeAccept };
  }
  return null;
}
