import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { hintFor, hintLines, type PanelHint } from "@/ui/chrome/panel-hints.ts";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import type { ResumeMode } from "@/ui/panels/resume/controller.ts";
import {
  labelFor,
  metaTextFor,
  ROWS_PER_SESSION,
  type SessionEntry,
} from "@/ui/panels/resume/entries.ts";
import {
  type ArchivedView,
  basenameOfCwd,
  listHints,
  RENAME_HINTS,
  renderResumeRowLines,
  SEARCH_HINTS,
} from "@/ui/panels/resume/picker-view.ts";
import { Color } from "@/ui/theme/theme.ts";

/** Session rows the list window may spend — a compact cap so the transcript stays visible. */
const SESSION_LIST_CAP = 8 * ROWS_PER_SESSION;

export interface ResumeListInput {
  sessions: readonly SessionEntry[];
  branch: string | null;
  cursor: number;
  query: string;
  mode: ResumeMode;
  rename: { id: string; value: string } | null;
  /** The question the user answers before a copy or a delete goes ahead. */
  confirm: ResumeConfirmPrompt | null;
  showAllProjects: boolean;
  branchFilterEnabled: boolean;
  archived: ArchivedView;
  loading: boolean;
  resumeError: string | null;
  /** Where the window started last paint, so the anchor scroll stays stable. */
  previousStart: number;
  /** The page size the last paint resolved; an empty list leaves it untouched. */
  previousVisibleCount: number;
  terminalRows: number;
}

export interface ResumeConfirmPrompt {
  question: string;
  /** What Enter does, as a hint label. */
  action: string;
}

/** The window this paint settled on — the key layer pages by what was drawn. */
export interface ResumeListLayout {
  rows: string[];
  listStart: number;
  visibleSessionCount: number;
}

export function renderResumeList(input: ResumeListInput, width: number): ResumeListLayout {
  const { sessions, branch, cursor, terminalRows } = input;
  const refreshing = input.loading ? " · Refreshing…" : "";
  const counter = sessions.length > 0 ? ` (${cursor + 1} of ${sessions.length})` : "";
  const spec: FooterPanelSpec = {
    command: "/resume",
    title: `Resume session${counter}${refreshing}`,
    search: {
      query: input.query,
      placeholder: "Search…",
      focused: input.mode === "search",
    },
    searchMarginBottom: 0,
    maxRows: terminalRows,
    body: [],
  };
  const subtitle = input.confirm?.question ?? input.resumeError;
  if (subtitle !== null) spec.subtitle = subtitle;

  const headerRows: string[] = [];
  const filterLabels = input.showAllProjects ? [] : [basenameOfCwd(process.cwd())];
  if (input.branchFilterEnabled && branch !== null) filterLabels.push(branch);
  const filters = filterLabels.filter((label): label is string => label !== null);
  if (filters.length > 0) {
    headerRows.push("  " + renderTextWithStyles(filters.join(" · "), { color: Color.muted }));
  }
  headerRows.push("");

  const hints = modeHints(input, branch);
  // The blank separates the hints from the list's overflow marker; it rides in
  // hintRows so the window budget reserves it.
  const hintRows = ["", ...mutedHintLines(hints, width)];

  let listStart = input.previousStart;
  let visibleSessionCount = input.previousVisibleCount;

  const bodyBudget = footerPanelBodyBudget(spec, terminalRows, width);
  // Shed folder heading and spacers before squeezing out the selected session.
  const body: string[] =
    sessions.length === 0 || bodyBudget - headerRows.length >= ROWS_PER_SESSION
      ? [...headerRows]
      : [];
  const usedHints = bodyBudget - body.length - hintRows.length >= ROWS_PER_SESSION ? hintRows : [];
  if (sessions.length === 0) {
    const emptyLabel =
      input.query.length > 0
        ? `No sessions match "${input.query}".`
        : input.loading
          ? "Loading conversations…"
          : "No conversations found in this project.";
    body.push(renderTextWithStyles(emptyLabel, { color: Color.muted }));
  } else {
    const listBudget = Math.min(
      SESSION_LIST_CAP,
      Math.max(1, bodyBudget - body.length - usedHints.length),
    );
    const rowsPerItem = listBudget < ROWS_PER_SESSION ? 1 : ROWS_PER_SESSION;
    const windowed = windowedListBody({
      items: sessions,
      cursor,
      budgetRows: listBudget,
      previousStart: input.previousStart,
      listFocused: input.mode !== "search",
      maxWidth: width - 4,
      renderItem: (session, _index, selected) => {
        const renaming =
          input.rename?.id === session.id && input.mode === "rename" ? input.rename.value : null;
        const baseLabel = labelFor(session);
        const label =
          renaming === null ? baseLabel : `${renaming.length > 0 ? renaming : baseLabel}▏`;
        const meta = metaTextFor(session);
        const project =
          input.showAllProjects && session.phase === "enriched" && session.cwd !== null
            ? ` · ${session.cwd}`
            : "";
        return renderResumeRowLines(
          {
            label,
            description: meta + project,
            selected,
            rows: rowsPerItem,
            labelBold: false,
          },
          width,
        );
      },
    });
    listStart = windowed.from;
    visibleSessionCount = Math.max(1, windowed.to - windowed.from);
    body.push(...windowed.lines);
  }

  body.push(...usedHints);
  spec.body = body;
  return { rows: renderFooterPanel(spec, width), listStart, visibleSessionCount };
}

function modeHints(input: ResumeListInput, branch: string | null): readonly PanelHint[] {
  if (input.mode === "rename") return RENAME_HINTS;
  if (input.mode === "search") return SEARCH_HINTS;
  if (input.mode === "confirm" && input.confirm !== null)
    return [{ keys: ["Enter"], label: input.confirm.action }, hintFor("cancel")];
  return listHints({
    branch,
    branchFilterEnabled: input.branchFilterEnabled,
    showAllProjects: input.showAllProjects,
    hasSelection: input.sessions.length > 0,
    archived: input.archived,
  });
}

/** Hint lines wrapped to the panel content width, rendered muted for the body. */
function mutedHintLines(hints: readonly PanelHint[], width: number): string[] {
  return hintLines(hints, Math.max(1, width - 4)).map((line) =>
    renderTextWithStyles(line, { color: Color.muted }),
  );
}
