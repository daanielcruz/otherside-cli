import type { DeviceAuthPending } from "@/backend/shared/oauth.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  labelColumnWidth,
  renderFooterPanel,
  renderPanelRowLine,
  scrollBodyLines,
} from "@/ui/chrome/string-view-panel.ts";
import { deviceAuthLines, LOGIN_PROVIDERS } from "@/ui/panels/account/data.ts";
import { Color } from "@/ui/theme/theme.ts";

const ROW_WIDTH = labelColumnWidth(LOGIN_PROVIDERS.map((provider) => provider.label));

export interface LoginPickState {
  providerIdx: number;
  busy: boolean;
  deviceAuth: DeviceAuthPending | null;
  error: string | null;
}

export function loginPickPanelLines(
  state: LoginPickState,
  command: string,
  width: number,
  contentWidth: number,
  terminalRows = FALLBACK_TERMINAL_ROWS,
): string[] {
  const body: string[] = [
    renderTextWithStyles("Signing in identifies you. The account key still comes from a", {
      color: Color.muted,
    }),
    renderTextWithStyles("device that holds it, or from your recovery code.", {
      color: Color.muted,
    }),
    "",
  ];
  for (let idx = 0; idx < LOGIN_PROVIDERS.length; idx++) {
    const provider = LOGIN_PROVIDERS[idx]!;
    body.push(
      renderPanelRowLine(
        { label: provider.label, selected: idx === state.providerIdx },
        contentWidth,
        ROW_WIDTH,
      ),
    );
  }
  if (state.busy) {
    body.push("");
    body.push(
      renderTextWithStyles("Opening browser… complete the sign-in, then return here.", {
        color: Color.muted,
        dim: true,
      }),
    );
  }
  if (state.deviceAuth !== null) body.push(...deviceAuthLines(state.deviceAuth, contentWidth));
  if (state.error) {
    body.push("");
    body.push(renderTextWithStyles(state.error, { color: Color.error }));
  }

  const spec: FooterPanelSpec = {
    command,
    title: "Sign in",
    maxRows: terminalRows,
    footerHints: [
      ["↑↓", "navigate"],
      ["Enter", "choose"],
      ["Esc/←", "back"],
    ],
    body: [],
  };
  const budget = footerPanelBodyBudget(spec, terminalRows, width);
  spec.body = scrollBodyLines({ lines: body, offset: 0, budgetRows: budget }).lines;
  return renderFooterPanel(spec, width);
}
