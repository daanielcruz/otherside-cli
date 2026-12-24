import type { QuorumSetupProps } from "@/commands/handlers/quorum.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import {
  defaultQuorumSeats,
  QUORUM_ROLE_INFO,
  QUORUM_ROLES,
  QUORUM_SIZE_SUMMARY,
  QUORUM_SIZES,
  type QuorumSeat,
  type QuorumSize,
  seatsSharingChairModel,
} from "@/engine/background/workflows/bundled/quorum-seats.ts";
import {
  type AvailableProviderModels,
  availableModelListing,
} from "@/engine/model/facts/available-models.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type ListPanelSpec,
  listPanelPageSize,
  renderListPanel,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

const COMMAND = "/quorum";
const QUESTION_CLIP = 72;
const DEFAULT_SIZE: QuorumSize = 3;
const START_ID = "start";
const MODEL_VISIBLE_COUNT = 10;

type View = "size" | "seats" | "pick";

interface RouteOption {
  provider: ProviderId;
  model: string;
  label: string;
}

function routeOptions(listing: readonly AvailableProviderModels[]): RouteOption[] {
  return listing.flatMap((group) =>
    group.models.map((model) => ({
      provider: group.provider,
      model: model.id,
      label: `${providerDisplayName(group.provider)} · ${model.display}`,
    })),
  );
}

function sameRoute(a: { provider: ProviderId; model: string }, b: RouteOption): boolean {
  return a.provider === b.provider && a.model === b.model;
}

function activeSessionRef(): SessionSignInRef | undefined {
  const sessionId = getActiveSessionId();
  return sessionId === null ? undefined : { sessionId };
}

/**
 * Sets up a quorum in two steps: how many seats, then which provider and model
 * holds each one. Seats start spread across providers; ←/→ cycles a seat through
 * the available models and Enter lists them all. Esc steps back, and backing out
 * of the first step cancels.
 */
export class QuorumPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private view: View = "size";
  private sizeCursor = QUORUM_SIZES.indexOf(DEFAULT_SIZE);
  private size: QuorumSize = DEFAULT_SIZE;
  private seats: QuorumSeat[] = [];
  private seatCursor = 0;
  private pickCursor = 0;
  private pageRows = 1;
  private settled = false;
  private readonly routes: RouteOption[];

  constructor(
    private readonly close: () => void,
    private readonly props: QuorumSetupProps | undefined,
    private readonly listing: readonly AvailableProviderModels[] = availableModelListing(
      undefined,
      props?.session ?? activeSessionRef(),
    ),
  ) {
    this.routes = routeOptions(listing);
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    // A panel closed from outside still answers, so /quorum never waits on it.
    this.settle(null);
    this.ctx = undefined;
  }

  render(width: number): string[] {
    if (this.view === "pick") {
      const spec = this.pickSpec();
      this.pageRows = listPanelPageSize(spec, width);
      return renderListPanel(spec, width);
    }
    if (this.view === "seats") return renderListPanel(this.seatsSpec(), width);
    return renderListPanel(this.sizeSpec(), width);
  }

  handleKey(key: KeyEventData): void {
    if (this.view === "size") this.handleSizeKey(key);
    else if (this.view === "seats") this.handleSeatsKey(key);
    else this.handlePickKey(key);
    this.ctx?.requestRender();
  }

  private handleSizeKey(key: KeyEventData): void {
    if (key.name === "escape") {
      this.settle(null);
      this.close();
      return;
    }
    const moved = listSelectKey(key, { cursor: this.sizeCursor, count: QUORUM_SIZES.length });
    if (moved) this.sizeCursor = moved.cursor;
    if (key.name === "return" || moved?.activate) this.openSeats();
  }

  private handleSeatsKey(key: KeyEventData): void {
    if (key.name === "escape") {
      this.view = "size";
      return;
    }
    const count = this.seats.length + 1;
    const moved = listSelectKey(key, { cursor: this.seatCursor, count });
    if (moved) this.seatCursor = moved.cursor;
    const seat = this.seats[this.seatCursor];
    if (seat && (key.name === "left" || key.name === "right")) {
      this.cycleSeat(seat, key.name === "right" ? 1 : -1);
      return;
    }
    if (key.name !== "return" && !moved?.activate) return;
    if (!seat) {
      this.start();
      return;
    }
    const current = this.routes.findIndex((route) => sameRoute(seat, route));
    this.pickCursor = Math.max(0, current);
    this.view = "pick";
  }

  private handlePickKey(key: KeyEventData): void {
    if (key.name === "escape") {
      this.view = "seats";
      return;
    }
    const moved = listSelectKey(key, {
      cursor: this.pickCursor,
      count: this.routes.length,
      pageSize: this.pageRows,
    });
    if (moved) this.pickCursor = moved.cursor;
    if (key.name !== "return" && !moved?.activate) return;
    const route = this.routes[this.pickCursor];
    const seat = this.seats[this.seatCursor];
    if (route && seat) this.seats[this.seatCursor] = { ...seat, ...pickRoute(route) };
    this.view = "seats";
  }

  private openSeats(): void {
    const size = QUORUM_SIZES[this.sizeCursor];
    if (size === undefined) return;
    if (size !== this.size || this.seats.length === 0) {
      this.size = size;
      this.seats = defaultQuorumSeats(size, this.listing);
      this.seatCursor = 0;
    }
    this.view = "seats";
  }

  private cycleSeat(seat: QuorumSeat, step: number): void {
    if (this.routes.length === 0) return;
    const current = Math.max(
      0,
      this.routes.findIndex((route) => sameRoute(seat, route)),
    );
    const next = this.routes[(current + step + this.routes.length) % this.routes.length];
    if (next) this.seats[this.seatCursor] = { ...seat, ...pickRoute(next) };
  }

  private start(): void {
    if (!this.props || this.seats.length !== QUORUM_ROLES[this.size].length) return;
    this.settle({ prompt: this.props.prompt, size: this.size, seats: [...this.seats] });
    this.close();
  }

  private settle(result: Parameters<QuorumSetupProps["onDone"]>[0]): void {
    if (this.settled) return;
    this.settled = true;
    this.props?.onDone(result);
  }

  private routeLabel(seat: QuorumSeat): string {
    return this.routes.find((route) => sameRoute(seat, route))?.label ?? seat.model;
  }

  private subtitle(): string {
    const question = this.props?.prompt ?? "";
    return question.length > 0 ? `“${truncateEllipsis(question, QUESTION_CLIP)}”` : "";
  }

  private sizeSpec(): ListPanelSpec {
    const selected = QUORUM_SIZES[this.sizeCursor];
    return {
      command: COMMAND,
      title: "Quorum size",
      subtitle: this.subtitle(),
      items: QUORUM_SIZES.map((size) => ({
        id: String(size),
        label: `${size} seats`,
        value: QUORUM_ROLES[size].map((role) => QUORUM_ROLE_INFO[role].label).join(" · "),
      })),
      cursor: this.sizeCursor,
      maxRows: this.terminalRows(),
      bodySuffix: selected
        ? ["", renderTextWithStyles(QUORUM_SIZE_SUMMARY[selected], { color: Color.muted })]
        : [],
      footerHints: [
        ["↑/↓", "to choose"],
        ["Enter", "to assign seats"],
        ["Esc", "to cancel"],
      ],
    };
  }

  private seatsSpec(): ListPanelSpec {
    const seat = this.seats[this.seatCursor];
    const shared = seatsSharingChairModel(this.seats);
    const suffix = [
      "",
      renderTextWithStyles(
        seat ? QUORUM_ROLE_INFO[seat.role].duty : "Run the quorum with these seats",
        { color: Color.muted },
      ),
    ];
    if (shared.length > 0) {
      const names = shared.map((s) => QUORUM_ROLE_INFO[s.role].label).join(", ");
      suffix.push(
        renderTextWithStyles(
          `The Chair shares its model with ${names}; a judge tends to favor its own model's answers.`,
          { color: Color.warning },
        ),
      );
    }
    return {
      command: COMMAND,
      title: `Quorum · ${this.size} seats`,
      subtitle: this.subtitle(),
      items: [
        ...this.seats.map((s) => ({
          id: s.role,
          label: QUORUM_ROLE_INFO[s.role].label,
          value: this.routeLabel(s),
        })),
        { id: START_ID, label: "Start quorum" },
      ],
      cursor: this.seatCursor,
      maxRows: this.terminalRows(),
      bodySuffix: suffix,
      footerHints: [
        ["↑/↓", "to choose a seat"],
        ["←/→", "to change its model"],
        ["Enter", "to list models or start"],
        ["Esc", "to go back"],
      ],
    };
  }

  private pickSpec(): ListPanelSpec {
    const seat = this.seats[this.seatCursor];
    return {
      command: COMMAND,
      title: seat ? `Model for ${QUORUM_ROLE_INFO[seat.role].label}` : "Model",
      items: this.routes.map((route) => ({
        id: `${route.provider}/${route.model}`,
        label: route.label,
        active: seat !== undefined && sameRoute(seat, route),
      })),
      cursor: this.pickCursor,
      maxRows: this.terminalRows(),
      visibleCount: MODEL_VISIBLE_COUNT,
      footerHints: [
        ["↑/↓", "to choose"],
        ["Enter", "to assign"],
        ["Esc", "to go back"],
      ],
    };
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }
}

function pickRoute(route: RouteOption): Pick<QuorumSeat, "provider" | "model"> {
  return { provider: route.provider, model: route.model };
}

export function createQuorumPanel(close: () => void, props?: QuorumSetupProps): StringViewPanel {
  return new QuorumPanel(close, props);
}
