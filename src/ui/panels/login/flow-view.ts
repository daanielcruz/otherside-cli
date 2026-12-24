import { signInFormTitle } from "@/engine/accounts/login.ts";
import type { ExtraSignInListing } from "@/engine/contract/login.ts";
import { formatContextWindow } from "@/engine/providers/openai/models.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { wrapProse, wrapUrlLink } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { panelResultBody } from "@/ui/chrome/panel-result.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import {
  CONTENT_INDENT,
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  type ListPanelSpec,
  labelColumnWidth,
  type PanelRowSpec,
  panelContentWidth,
  renderFooterPanel,
  renderListPanel,
  renderPanelRowLine,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import {
  type AccountsPhase,
  type CustomModelPhase,
  customModelSearchActive,
  EXTRA_ACTIONS,
  filteredCustomModels,
  formatOutputTokenLimit,
  inputDisplay,
  loginFooterHints,
  type MethodChoice,
  type MethodPhase,
  maskKey,
  methodChoices,
  OPENAI_CUSTOM_URL_PLACEHOLDER,
  oauthStatusColor,
  type Phase,
  sessionExtraId,
} from "@/ui/panels/login/flow.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const MANUAL_MODEL_ITEM_ID = "__manual__";
const CONTEXT_COLUMN_RESERVE = 16;
const MIN_MODEL_LABEL_WIDTH = 16;

export function customModelListSpec(
  phase: CustomModelPhase,
  width: number,
  terminalRows = FALLBACK_TERMINAL_ROWS,
): ListPanelSpec {
  const contentWidth = panelContentWidth(width);
  const searchActive = customModelSearchActive(phase);
  const query = phase.searchQuery ?? "";
  const models = filteredCustomModels(phase);
  const items: (PanelRowSpec & { id: string })[] = [
    ...models.map((model) => ({
      id: model.id,
      label: model.id,
      value: formatContextWindow(model.contextWindow),
      active: phase.model === model.id,
    })),
    {
      id: MANUAL_MODEL_ITEM_ID,
      label: "Enter model manually",
    },
  ];
  const maxLabelWidth = Math.max(MIN_MODEL_LABEL_WIDTH, contentWidth - CONTEXT_COLUMN_RESERVE);
  const rowWidth = Math.min(labelColumnWidth(items.map((item) => item.label)), maxLabelWidth);
  const trimmedQuery = query.trim();
  const statusText =
    trimmedQuery.length > 0 ? `${phase.message} · ${models.length} matching` : phase.message;
  // On short terminals, fold the model count into the title line and drop the gap under the
  // search box so the command bar, rule, header, search box, and active row all fit unclipped.
  const compactHeader = searchActive && terminalRows <= 20;
  return {
    command: "/login",
    title: compactHeader ? `OpenAI Custom · ${statusText}` : "OpenAI Custom",
    ...(compactHeader ? {} : { subtitle: statusText }),
    items,
    cursor: Math.max(0, Math.min(phase.cursor, items.length - 1)),
    maxRows: terminalRows,
    footerHints: loginFooterHints(phase),
    rowWidth,
    ...(searchActive
      ? {
          search: {
            query,
            placeholder: "Search models…",
            focused: phase.searchFocused ?? false,
            ...(phase.searchCursor !== undefined ? { cursorOffset: phase.searchCursor } : {}),
          },
          searchMarginBottom: 0,
        }
      : {}),
  };
}

export function renderLoginFlow(
  phase: Exclude<Phase, { kind: "list" }>,
  width: number,
  terminalRows = FALLBACK_TERMINAL_ROWS,
): string[] {
  if (phase.kind === "custom" && phase.step === "model" && !phase.manual) {
    return renderListPanel(customModelListSpec(phase, width, terminalRows), width);
  }
  const contentWidth = panelContentWidth(width);
  const spec: FooterPanelSpec = {
    command: "/login",
    title: phase.kind === "custom" ? "OpenAI Custom" : "Sign in",
    footerHints: loginFooterHints(phase),
    maxRows: terminalRows,
    body: [],
    flushTop: true,
  };
  if (phase.kind === "accounts") {
    spec.title = providerDisplayName(phase.provider.id);
    spec.body = accountsBody(phase, contentWidth, footerPanelBodyBudget(spec, terminalRows, width));
  } else {
    spec.body = loginFlowBody(
      phase,
      contentWidth,
      footerPanelBodyBudget(spec, terminalRows, width),
    );
  }
  return renderFooterPanel(spec, width);
}

const API_KEY_METHOD = "API Key";
const BEDROCK_METHOD = "Amazon Bedrock";

interface AccountRow {
  label: string;
  method?: string;
  inUse?: boolean;
}

function accountsBody(phase: AccountsPhase, width: number, budgetRows: number): string[] {
  const { choices, cursor, provider } = phase;
  const activeId = sessionExtraId(provider.id);
  const rows = choices.map((choice, index): AccountRow => {
    const prefix = `${index + 1}. `;
    if (choice.kind === "setup") return { label: `${prefix}Set up the standard sign-in` };
    if (choice.kind === "addExtra") return { label: `${prefix}Add an extra sign-in` };
    const { number, id, kind } =
      choice.kind === "extra" ? choice.entry : { number: null, id: null, kind: choice.method };
    return {
      label: prefix + providerSignInName(provider.id, number),
      method: methodName(kind),
      inUse: id === activeId,
    };
  });
  const gap = rows.findIndex((row) => !row.method);
  const column = labelColumnWidth(
    rows.slice(0, gap).map((row) => row.label),
    2,
  );
  const windowed = windowedListBody({
    items: rows,
    cursor,
    budgetRows,
    spacerBeforeIndex: gap >= 0 ? gap : undefined,
    renderItem: (row, _index, selected) => {
      const layout = accountLayout(row, width, column);
      return [
        renderPanelRowLine(
          { label: row.label, selected, value: layout.value },
          layout.width,
          layout.column,
        ),
      ];
    },
  });
  return windowed.lines;
}

function accountLayout({ label, method, inUse }: AccountRow, width: number, column: number) {
  if (!method) return { width, column, value: undefined };
  const status = inUse ? `${method.padEnd(API_KEY_METHOD.length)} · in use` : method;
  const value = `· ${status}`;
  const gutter = stringWidth(Glyph.chevron);
  if (stringWidth(value) <= width - gutter - column) return { width, column, value };

  const short = method === BEDROCK_METHOD ? "Bedrock" : method;
  const compact = inUse ? `· ${short} · in use` : `· ${short}`;
  if (stringWidth(compact) <= width - gutter - column) return { width, column, value: compact };

  // Spend the right inset and alignment gap before dropping the method or the session status.
  const tightWidth = width + stringWidth(CONTENT_INDENT);
  const tightColumn = stringWidth(label) + 1;
  const room = tightWidth - gutter - tightColumn;
  const candidates = inUse ? [compact, `${short} · in use`, `${short} in use`] : [compact];
  const fitted = candidates.find((candidate) => stringWidth(candidate) <= room);
  const fallback = inUse ? "in use" : short;
  return { width: tightWidth, column: tightColumn, value: fitted ?? fallback };
}

function methodName(kind: string): string {
  if (kind === "api_key") return API_KEY_METHOD;
  if (kind === "oauth") return "OAuth";
  if (kind === "bedrock") return BEDROCK_METHOD;
  return kind;
}

function loginFlowBody(
  phase: Exclude<Phase, { kind: "list" | "accounts" }>,
  contentWidth: number,
  budgetRows: number,
): string[] {
  if (phase.kind === "method") return methodBody(phase, contentWidth, budgetRows);
  if (phase.kind === "extra") return extraBody(phase, contentWidth);
  if (phase.kind === "oauth") return oauthBody(phase, contentWidth);
  if (phase.kind === "verify") return verifyBody(phase, contentWidth);
  if (phase.kind === "form") return formBody(phase, contentWidth);
  if (phase.kind === "select") return selectBody(phase, contentWidth, budgetRows);
  return customBody(phase, contentWidth);
}

function windowedSingleRowList(
  rows: readonly string[],
  cursor: number,
  budgetRows: number,
): string[] {
  return windowedListBody({
    items: rows,
    cursor,
    budgetRows: Math.max(1, budgetRows),
    renderItem: (row) => [row],
  }).lines;
}

function fitHeaderForChoices(header: readonly string[], budgetRows: number): string[] {
  const maxHeader = Math.max(0, budgetRows - 1);
  if (header.length <= maxHeader) return [...header];
  const compact = header.filter((line) => line.length > 0);
  if (compact.length <= maxHeader) return compact;
  return compact.slice(0, maxHeader);
}

function methodBody(phase: MethodPhase, contentWidth: number, budgetRows: number): string[] {
  const heading = phase.group
    ? `${providerDisplayName(phase.provider.id)} · ${phase.group}`
    : phase.provider.label;
  const standardInUse = sessionExtraId(phase.provider.id) === null;
  const rows = methodChoices(phase).map((choice, index) =>
    renderPanelRowLine(
      {
        label: `${index + 1}. ${methodChoiceLabel(choice, phase.provider.id)}`,
        selected: phase.cursor === index,
        value:
          choice.kind === "stored" && choice.signIn.inUse && standardInUse ? "in use" : undefined,
      },
      contentWidth,
      34,
    ),
  );
  const header = fitHeaderForChoices(
    [renderTextWithStyles(heading, { color: Color.muted }), ""],
    budgetRows,
  );
  return [
    ...header,
    ...windowedSingleRowList(rows, phase.cursor, Math.max(1, budgetRows - header.length)),
  ];
}

function methodChoiceLabel(choice: MethodChoice, provider: ProviderId): string {
  if (choice.kind === "oauth") return `Sign in with ${providerDisplayName(provider)} (OAuth)`;
  if (choice.kind === "form") return choice.form.label;
  if (choice.kind === "group") return choice.label;
  return choice.signIn.label;
}

/** An extra sign-in in one line, read in order: its numbered name, label, kind, identity hint. */
function extraSignInLine(provider: ProviderId, entry: ExtraSignInListing): string {
  return [
    providerSignInName(provider, entry.number),
    entry.label,
    entry.kindLabel.toLowerCase(),
    entry.identity,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");
}

function extraBody(phase: Extract<Phase, { kind: "extra" }>, contentWidth: number): string[] {
  const heading = renderTextWithStyles(extraSignInLine(phase.provider.id, phase.entry), {
    color: Color.muted,
  });
  if (phase.removing) {
    const { sessions } = phase.removing;
    const using =
      sessions === 0
        ? "No open session uses it."
        : `${sessions} open ${sessions === 1 ? "session uses" : "sessions use"} it and will stop at ${sessions === 1 ? "its" : "their"} next message.`;
    return [
      heading,
      "",
      ...wrapProse(
        `Remove ${phase.entry.label}? ${using} Enter removes it; Esc keeps it.`,
        contentWidth,
      ),
    ];
  }
  const rows = EXTRA_ACTIONS.map(({ label }, index) =>
    renderPanelRowLine(
      { label: `${index + 1}. ${label}`, selected: phase.cursor === index },
      contentWidth,
      34,
    ),
  );
  const reason = phase.entry.unusable ? wrapProse(phase.entry.unusable.text, contentWidth) : [];
  return [heading, ...reason, "", ...rows];
}

function oauthBody(phase: Extract<Phase, { kind: "oauth" }>, contentWidth: number): string[] {
  const lines: string[] = [];
  const tos = tosWarningLine(phase.provider.id as ProviderId);
  if (tos) lines.push(tos, "");
  lines.push(renderTextWithStyles(phase.provider.label, { color: Color.muted }));
  const color = oauthStatusColor(phase.status);
  if (phase.status === "running") {
    if (phase.url.length > 0) {
      lines.push("");
      lines.push(
        ...wrapProse(
          ` Browser didn't open? Use the url below to sign in (${phase.urlCopied ? "Copied!" : "c to copy"})`,
          contentWidth,
        ).map((row) => renderTextWithStyles(row, { color: Color.muted })),
      );
      lines.push("");
      lines.push(...oauthUrlRows(phase.url, contentWidth));
      lines.push("");
    }
    if (phase.supportsPaste) {
      lines.push("");
      lines.push(
        renderTextWithStyles("Or paste the URL/code from the redirect page:", {
          color: Color.muted,
        }),
      );
      lines.push(
        renderTextWithStyles(Glyph.chevron, { color: Color.muted }) +
          renderTextWithStyles(`${phase.pasted}${Glyph.blockHalf}`, { color: Color.text }),
      );
    }
    lines.push("");
    lines.push(renderTextWithStyles(phase.message, { color }));
  } else {
    lines.push("");
    lines.push(renderTextWithStyles(phase.message, { color }));
  }
  return lines;
}

function verifyBody(phase: Extract<Phase, { kind: "verify" }>, contentWidth: number): string[] {
  const color = phase.status === "fail" ? Color.error : Color.panelAccent;
  return [
    renderTextWithStyles(phase.provider.label, { color: Color.muted }),
    "",
    renderTextWithStyles(phase.description, { color: Color.text }),
    "",
    renderTextWithStyles("Verify your account in the browser, then return here:", {
      color: Color.muted,
    }),
    ...oauthUrlRows(phase.url, contentWidth),
    "",
    renderTextWithStyles(phase.message, { color }),
    "",
    renderTextWithStyles("Enter verified · a another account · Esc cancel", {
      color: Color.muted,
    }),
  ];
}

function formBody(phase: Extract<Phase, { kind: "form" }>, contentWidth: number): string[] {
  if (phase.status === "ok") {
    return wrapProse(phase.message, contentWidth).map((row) =>
      renderTextWithStyles(row, { color: Color.success }),
    );
  }
  const editable = phase.status !== "saving";
  const title = `${providerDisplayName(phase.provider.id)} · ${signInFormTitle(phase.form)}`;
  const lines: string[] = [renderTextWithStyles(title, { color: Color.muted }), ""];
  const descriptions: string[] = [];
  const labelWidth = Math.max(
    FORM_LABEL_MIN_WIDTH,
    ...phase.form.fields.map((field) => field.label.length + FORM_LABEL_GAP),
  );
  phase.form.fields.forEach((field, index) => {
    const focused = editable && phase.field === index;
    const value = phase.values[field.id] ?? "";
    const placeholder = field.default ?? (field.optional ? "(optional)" : "");
    lines.push(
      renderPanelRowLine(
        {
          label: field.label,
          value: field.secret
            ? `${maskKey(value)}${focused ? Glyph.blockHalf : ""}`
            : inputDisplay(value, placeholder, focused),
          valueColor: value.length === 0 ? Color.muted : undefined,
          selected: focused,
        },
        contentWidth,
        labelWidth,
      ),
    );
    if (field.description) descriptions.push(field.description);
  });
  for (const description of descriptions) {
    lines.push(
      "",
      ...wrapProse(description, contentWidth).map((row) =>
        renderTextWithStyles(row, { color: Color.muted }),
      ),
    );
  }
  if (phase.status === "fail") {
    lines.push(renderTextWithStyles(phase.message, { color: Color.error }));
  }
  if (phase.status === "saving") {
    lines.push(renderTextWithStyles("saving…", { color: Color.panelAccent }));
  }
  return lines;
}

const FORM_LABEL_MIN_WIDTH = 14;
const FORM_LABEL_GAP = 2;

function selectBody(
  phase: Extract<Phase, { kind: "select" }>,
  contentWidth: number,
  budgetRows: number,
): string[] {
  const header = fitHeaderForChoices(
    [
      renderTextWithStyles(phase.provider.label, { color: Color.muted }),
      "",
      ...wrapProse(phase.prompt, contentWidth).map((row) =>
        renderTextWithStyles(row, { color: Color.text }),
      ),
      "",
    ],
    budgetRows,
  );
  const column = labelColumnWidth(phase.choices.map((candidate) => candidate.label));
  const rows = phase.choices.map((choice, index) =>
    renderPanelRowLine(
      {
        label: choice.label,
        ...(choice.description !== undefined ? { value: choice.description } : {}),
        selected: phase.cursor === index,
      },
      contentWidth,
      column,
    ),
  );
  return [
    ...header,
    ...windowedSingleRowList(rows, phase.cursor, Math.max(1, budgetRows - header.length)),
  ];
}

function customBody(phase: Extract<Phase, { kind: "custom" }>, contentWidth: number): string[] {
  if (phase.step === "credentials") {
    const lines: string[] = [
      renderTextWithStyles("Enter the OpenAI-compatible base URL and optional API key.", {
        color: Color.muted,
      }),
      "",
      renderPanelRowLine(
        {
          label: "Base URL",
          value: inputDisplay(phase.url, OPENAI_CUSTOM_URL_PLACEHOLDER, phase.field === 0),
          valueColor: phase.url.length === 0 ? Color.muted : undefined,
          selected: phase.field === 0,
        },
        contentWidth,
        14,
      ),
      renderPanelRowLine(
        {
          label: "API key (optional)",
          value: `${maskKey(phase.apiKey)}${phase.field === 1 ? Glyph.blockHalf : ""}`,
          selected: phase.field === 1,
        },
        contentWidth,
        20,
      ),
    ];
    if (phase.status === "fail") {
      lines.push(renderTextWithStyles(phase.message, { color: Color.error }));
    }
    if (phase.status === "discovering") {
      lines.push(renderTextWithStyles(phase.message, { color: Color.panelAccent }));
    }
    return lines;
  }

  if (phase.step === "model") {
    return [
      renderTextWithStyles(phase.message, {
        color: phase.failedDiscovery ? Color.error : Color.muted,
      }),
      "",
      renderPanelRowLine(
        {
          label: "Model",
          value: `${phase.model}${Glyph.blockHalf}`,
          selected: true,
        },
        contentWidth,
        14,
      ),
    ];
  }

  if (phase.step === "context") {
    return [
      renderTextWithStyles(phase.message, {
        color: phase.status === "fail" ? Color.error : Color.muted,
      }),
      "",
      renderPanelRowLine({ label: "Model", value: phase.model }, contentWidth, 18),
      renderPanelRowLine(
        {
          label: "Context window",
          value: `${phase.contextWindow}${Glyph.blockHalf}`,
          selected: true,
        },
        contentWidth,
        18,
      ),
    ];
  }

  if (phase.step === "output") {
    return [
      renderTextWithStyles(phase.message, {
        color: phase.status === "fail" ? Color.error : Color.muted,
      }),
      "",
      renderPanelRowLine({ label: "Model", value: phase.model }, contentWidth, 18),
      renderPanelRowLine(
        {
          label: "Max output",
          value: `${phase.outputTokenLimit}${Glyph.blockHalf}`,
          selected: true,
        },
        contentWidth,
        18,
      ),
    ];
  }

  if (phase.step === "test_failed") {
    return panelResultBody(
      {
        message: phase.message,
        isError: true,
        actions: ["Save anyway", "Review settings"],
        cursor: phase.cursor,
      },
      contentWidth,
    );
  }

  return panelResultBody(
    {
      message: phase.message,
      isError: false,
      messageColor: phase.step === "success" ? Color.success : Color.panelAccent,
      details: [
        { label: "Base URL", value: phase.url },
        { label: "Model", value: phase.model },
        { label: "Context", value: formatContextWindow(Number(phase.contextWindow)) },
        { label: "Max output", value: formatOutputTokenLimit(Number(phase.outputTokenLimit)) },
      ],
    },
    contentWidth,
  );
}

function oauthUrlRows(url: string, contentWidth: number): string[] {
  return wrapUrlLink(url, contentWidth).map((row) =>
    renderTextWithStyles(row, { color: Color.panelAccent }),
  );
}

function tosWarningLine(provider: ProviderId): string | null {
  if (provider !== "antigravity") return null;
  return renderTextWithStyles(
    `⚠ Using ${providerDisplayName(provider)} in third-party tools may violate Google's ToS. Please use at your own risk.`,
    { color: Color.warning, bold: true },
  );
}
