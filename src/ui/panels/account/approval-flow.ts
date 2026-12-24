import {
  type AccessApprovalHandle,
  type AccessMatch,
  type AccessRequest,
  approveAccess,
  beginAccessApproval,
  ensureDevice,
  listOpenAccessRequests,
  loadAccountKey,
  rejectAccess,
  watchAccessRequests,
} from "@/backend/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { renderPanelRowLine } from "@/ui/chrome/string-view-panel.ts";
import {
  type ApprovalViewState,
  approvalBodyLines,
  requestDeviceName,
  requestsEmptyLines,
} from "@/ui/panels/account/access-view.ts";
import { errText } from "@/ui/panels/account/data.ts";

/**
 * This CLI, holding the account key, approving another device: the open requests
 * and the six-digit comparison for the one being approved.
 */
export class DeviceApprovalFlow {
  requests: AccessRequest[] = [];
  private view: "requests" | "approve" = "requests";
  private requestsError: string | null = null;
  private requestSelected = 0;
  private approval: ApprovalViewState | null = null;
  private handle: AccessApprovalHandle | null = null;
  private match: AccessMatch | null = null;
  private gen = 0;
  private stopWatching: (() => void) | null = null;
  private disposed = false;

  constructor(private readonly repaint: () => void) {}

  watch(): void {
    if (this.stopWatching) return;
    void watchAccessRequests(() => {
      this.refresh();
      this.handle?.nudge();
    })
      .then((stop) => {
        if (this.disposed) {
          stop();
          return;
        }
        this.stopWatching = stop;
      })
      .catch(() => {
        // the list still refreshes whenever its view opens
      });
  }

  refresh(): void {
    void listOpenAccessRequests(ensureDevice())
      .then((requests) => {
        if (this.disposed) return;
        this.requests = requests;
        this.requestsError = null;
        if (this.requestSelected >= requests.length) this.requestSelected = 0;
        this.repaint();
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        this.requestsError = errText(err);
        this.repaint();
      });
  }

  open(): void {
    this.view = "requests";
    this.requestSelected = 0;
    this.refresh();
    this.watch();
  }

  /** Steps back one level; false when the list itself is left. */
  back(): boolean {
    if (this.view === "approve") {
      this.cancelApproval();
      this.open();
      return true;
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelApproval();
    this.stopWatching?.();
    this.stopWatching = null;
  }

  title(): string {
    return "Approve a new device";
  }

  footerHints(): [string, string][] {
    if (this.view === "approve") {
      return this.approval?.phase === "matching"
        ? [
            ["Enter", "approve"],
            ["d", "decline"],
            ["Esc/←", "back"],
          ]
        : [["Esc/←", "back"]];
    }
    if (this.requests.length === 0) return [["Esc/←", "back"]];
    return [
      ["↑↓", "navigate"],
      ["Enter", "approve"],
      ["d", "decline"],
      ["Esc/←", "back"],
    ];
  }

  bodyLines(contentWidth: number): string[] {
    if (this.view === "approve") return this.approval ? approvalBodyLines(this.approval) : [];
    if (this.requests.length === 0) return requestsEmptyLines(this.requestsError);
    return this.requests.map((request, idx) =>
      renderPanelRowLine(
        { label: requestDeviceName(request), selected: idx === this.requestSelected },
        contentWidth,
        contentWidth,
      ),
    );
  }

  handleKey(key: KeyEventData): void {
    if (this.view === "approve") {
      const request = this.approval?.request;
      if (!request) return;
      if (key.sequence === "d" || key.sequence === "D") {
        this.cancelApproval();
        this.decline(request);
        return;
      }
      if (panelKey(key) === "confirm" && this.approval?.phase === "matching") this.approve();
      return;
    }
    const count = this.requests.length;
    if (count === 0) return;
    if (key.name === "up" || key.name === "down") {
      const step = key.name === "up" ? -1 : 1;
      this.requestSelected = (this.requestSelected + step + count) % count;
      this.repaint();
      return;
    }
    const request = this.requests[this.requestSelected];
    if (!request) return;
    if (panelKey(key) === "confirm") {
      this.startApproval(request);
      return;
    }
    if (key.sequence === "d" || key.sequence === "D") this.decline(request);
  }

  private startApproval(request: AccessRequest): void {
    const accountKey = loadAccountKey();
    if (!accountKey) return;
    this.cancelApproval();
    const gen = ++this.gen;
    this.view = "approve";
    this.approval = { request, phase: "waiting", code: null, error: null };
    const handle = beginAccessApproval({ request, device: ensureDevice(), accountKey });
    this.handle = handle;
    this.repaint();
    void handle.match
      .then((match) => {
        if (this.disposed || gen !== this.gen) return;
        this.match = match;
        this.approval = { request, phase: "matching", code: match.code, error: null };
        this.repaint();
      })
      .catch((err: unknown) => this.fail(gen, request, err));
  }

  private approve(): void {
    const match = this.match;
    const accountKey = loadAccountKey();
    if (!match || !accountKey || !this.approval) return;
    const gen = this.gen;
    const { request } = match;
    this.approval = { ...this.approval, phase: "approving" };
    this.repaint();
    void approveAccess({ match, device: ensureDevice(), accountKey })
      .then(() => {
        if (this.disposed || gen !== this.gen) return;
        this.approval = { request, phase: "approved", code: match.code, error: null };
        this.match = null;
        this.refresh();
        this.repaint();
      })
      .catch((err: unknown) => this.fail(gen, request, err));
  }

  private fail(gen: number, request: AccessRequest, err: unknown): void {
    if (this.disposed || gen !== this.gen) return;
    this.match = null;
    this.approval = { request, phase: "failed", code: null, error: errText(err) };
    this.repaint();
  }

  private decline(request: AccessRequest): void {
    void rejectAccess({ requestId: request.requestId, device: ensureDevice() })
      .catch(() => {})
      .finally(() => {
        if (this.disposed) return;
        this.open();
        this.repaint();
      });
  }

  private cancelApproval(): void {
    this.handle?.cancel();
    this.handle = null;
    this.match = null;
    this.approval = null;
    this.gen += 1;
  }
}
