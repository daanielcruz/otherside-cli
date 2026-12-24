import { listPeers } from "@/backend/app/peers.ts";
import {
  hasRemoteAudience,
  notifyRemoteInvalidated,
  type Peer,
  rebindSessionOwner,
  removePeer,
  resumeRemoteSync,
  retireRemotePairings,
  setAutoEnable,
  setRemoteEnabled,
  settleAccountRoot,
  subscribeRemoteInvalidated,
  subscribeRemoteState,
  subscribeRemoteSyncRetryAt,
  subscribeRemoteSyncStatus,
  syncPeersWithBackend,
} from "@/backend/index.ts";
import { accountKeyOwners } from "@/backend/shared/account-key-store.ts";
import { hasAccountRootCandidate } from "@/backend/shared/account-root-candidate-store.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { panelKey, panelLeaves } from "@/ui/chrome/panel-keys.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  labelColumnWidth,
  panelDividerLine,
  renderFooterPanel,
  renderPanelRowLine,
  scrollBodyLines,
  scrollKeyAction,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { DeviceApprovalFlow } from "@/ui/panels/account/approval-flow.ts";
import {
  type AccountAction,
  type AccountSnapshot,
  type ActionRow,
  type AuthSnapshot,
  accountActions,
  accountTrustRevocationText,
  actionRows,
  actionValueColor,
  errText,
  mainFooterHints,
  readAuth,
  readSnapshot,
  remoteLabel,
  trustLabel,
} from "@/ui/panels/account/data.ts";
import { KeyCreationFlow } from "@/ui/panels/account/key-creation-flow.ts";
import { KEY_CREATION_TITLE } from "@/ui/panels/account/key-creation-view.ts";
import { LinkFlow } from "@/ui/panels/account/link-flow.ts";
import { PairFlow } from "@/ui/panels/account/pair-flow.ts";
import { RecoveryFlow } from "@/ui/panels/account/recovery-flow.ts";
import { SignInFlow } from "@/ui/panels/account/sign-in-flow.ts";
import { SignOutFlow } from "@/ui/panels/account/sign-out-flow.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

type View =
  | { kind: "main" }
  | { kind: "signIn" }
  | { kind: "signOut" }
  | { kind: "unpair"; peer: Peer }
  | { kind: "pair" }
  | { kind: "link" }
  | { kind: "recover" }
  | { kind: "keyCreation" }
  | { kind: "approval" };

interface StatusRow {
  label: string;
  value: string;
  color?: TerminalColor;
}

const STATUS_LABEL = {
  account: "Account",
  trust: "This CLI",
  recovery: "Recovery code",
  device: "CLI device",
  peer: "Paired device",
  remote: "Remote",
  notice: "Account notice",
} as const;
const CONTENT_PAD = 2;
const COMMAND = "/remote";
const BACK_HINT: [string, string] = ["Esc/←", "back"];

/**
 * The account surface behind `/remote`: who is signed in, whether this CLI holds the
 * account key, its paired devices, Remote state, and the single machine-wide sign-out.
 * This class only routes keys between views and lays out the main one; every flow owns
 * its own state. Never prints tokens, keys or pairing secrets beyond the QR and the
 * device user code.
 */
class AccountPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private unsubs: Array<() => void> = [];
  private retryCountdownTimer: ReturnType<typeof setInterval> | null = null;
  private cancelled = false;

  private auth: AuthSnapshot = readAuth();
  private snapshot: AccountSnapshot = readSnapshot();
  private accountHasKey: boolean | null = null;
  private view: View = { kind: "main" };
  private selected = 0;
  private actionIds = "";
  private notice: string | null = null;
  private unpairError: string | null = null;

  private readonly repaint = () => this.ctx?.requestRender();
  private readonly signIn = new SignInFlow(this.repaint, () => this.afterSignIn());
  private readonly signOut = new SignOutFlow(
    this.repaint,
    () => this.afterSignOut(),
    () => this.backToMain(),
  );
  private readonly approvals = new DeviceApprovalFlow(this.repaint);
  private readonly pairing = new PairFlow(this.repaint, () => this.refreshAll());
  private readonly linking = new LinkFlow(this.repaint, () => this.afterKeyAdmitted());
  private readonly recovery = new RecoveryFlow(this.repaint, () => {
    this.afterKeyAdmitted();
    this.notice = "Account key restored from the recovery code.";
    this.backToMain();
  });
  private readonly keyCreation = new KeyCreationFlow(this.repaint, {
    onKeyStored: () => this.afterKeyAdmitted(),
    onConfirmed: () => {
      this.notice = "Recovery code confirmed. This CLI holds the account key.";
      this.backToMain();
    },
    onLink: () => {
      this.accountHasKey = true;
      this.activate("link");
    },
  });

  constructor(private readonly close: () => void) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.cancelled = false;
    this.refreshAll();
    const refresh = () => {
      this.refreshSnapshot();
      this.repaint();
    };
    this.unsubs.push(
      subscribeRemoteState(refresh),
      subscribeRemoteSyncStatus(refresh),
      subscribeRemoteSyncRetryAt(refresh),
      subscribeRemoteInvalidated(() => this.onInvalidated()),
      this.signIn.watchDeviceAuth(),
    );
    if (this.auth.signedIn) this.syncPeers();
    this.refreshAccountKeyPresence();
    if (this.snapshot.accountLinked) {
      this.approvals.refresh();
      this.approvals.watch();
    }
    ctx.requestRender();
  }

  unmount(): void {
    this.cancelled = true;
    this.stopRetryCountdown();
    this.leaveView();
    this.pairing.dispose();
    this.linking.dispose();
    this.keyCreation.dispose();
    this.approvals.dispose();
    this.signIn.dispose();
    this.signOut.dispose();
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.ctx = undefined;
  }

  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private scrollPageRows = 1;
  private actionListStart = 0;

  render(width: number): string[] {
    const contentWidth = Math.max(1, width - CONTENT_PAD * 2);
    switch (this.view.kind) {
      case "signIn":
        return this.signIn.pickLines(COMMAND, width, contentWidth, this.terminalRows());
      case "signOut":
        return this.frame(
          width,
          "Sign out",
          [
            ["S", "sign out"],
            ["Enter", "cancel"],
            ["Esc/←", "cancel"],
          ],
          this.signOut.bodyLines({
            peers: this.snapshot.peers,
            accountLinked: this.snapshot.accountLinked,
          }),
        );
      case "unpair":
        return this.renderUnpair(width, this.view.peer);
      case "pair":
        return this.frame(
          width,
          "Link this CLI",
          [["r", "new code"], BACK_HINT],
          this.pairing.bodyLines(this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS),
        );
      case "link":
        return this.frame(
          width,
          "Link this CLI",
          this.linking.failed ? [["r", "ask again"], BACK_HINT] : [BACK_HINT],
          this.linking.bodyLines(),
        );
      case "recover":
        return this.frame(
          width,
          "Use recovery code",
          [
            ["Enter", "restore"],
            ["Esc", "back"],
          ],
          this.recovery.bodyLines(),
        );
      case "keyCreation":
        return this.frame(
          width,
          KEY_CREATION_TITLE,
          this.keyCreation.footerHints(),
          this.keyCreation.bodyLines(contentWidth),
        );
      case "approval":
        return this.frame(
          width,
          this.approvals.title(),
          this.approvals.footerHints(),
          this.approvals.bodyLines(contentWidth),
        );
      default:
        return this.renderMain(width, contentWidth);
    }
  }

  handleKey(key: KeyEventData): void {
    // A running sign-out or key creation holds its view: neither leaving nor any other key acts.
    if (this.view.kind === "signOut" && this.signOut.busy) return;
    if (this.view.kind === "keyCreation" && this.keyCreation.busy) return;
    // The cancel handler owns what a level means: it backs out of a view when
    // there is one and closes the panel when there is not.
    if (panelLeaves(key)) {
      this.handleCancel();
      return;
    }
    const pageOnly =
      this.view.kind === "main" ||
      this.view.kind === "approval" ||
      this.view.kind === "signIn" ||
      this.view.kind === "recover";
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.scrollPageRows,
      pageOnly,
    });
    if (nextScroll !== undefined) {
      this.scrollOffset = nextScroll;
      this.repaint();
      return;
    }
    switch (this.view.kind) {
      case "signIn":
        this.signIn.handleKey(key);
        return;
      case "signOut":
        this.signOut.handleKey(key);
        return;
      case "unpair":
        if (panelKey(key) === "confirm") this.confirmUnpair(this.view.peer);
        return;
      case "pair":
        if (key.sequence === "r" || key.sequence === "R") this.pairing.start();
        return;
      case "link":
        if (this.linking.failed && (key.sequence === "r" || key.sequence === "R")) {
          this.linking.start();
        }
        return;
      case "recover":
        this.recovery.handleKey(key);
        return;
      case "keyCreation":
        this.keyCreation.handleKey(key);
        return;
      case "approval":
        this.approvals.handleKey(key);
        return;
      default:
        this.handleMainKey(key);
    }
  }

  private handleMainKey(key: KeyEventData): void {
    const actions = this.mainActions();
    if (actions.length === 0) return;
    if (key.name === "up" || key.name === "down") {
      const step = key.name === "up" ? -1 : 1;
      this.selected = (this.selectedIdx(actions) + step + actions.length) % actions.length;
      this.repaint();
      return;
    }
    if (panelKey(key) === "confirm") {
      const action = actions[this.selectedIdx(actions)];
      if (action) this.activate(action.id);
      return;
    }
    if (key.sequence === "u" || key.sequence === "U") {
      const peer = this.snapshot.peers[0];
      if (peer) this.openView({ kind: "unpair", peer });
    }
  }

  private handleCancel(): void {
    if (this.view.kind === "main") {
      this.close();
      return;
    }
    if (this.view.kind === "approval" && this.approvals.back()) {
      this.repaint();
      return;
    }
    this.backToMain();
  }

  private activate(action: AccountAction): void {
    this.notice = null;
    switch (action) {
      case "login":
        this.signIn.open();
        this.openView({ kind: "signIn" });
        return;
      case "pair":
        this.openView({ kind: "pair" });
        this.pairing.start();
        return;
      case "link":
        this.openView({ kind: "link" });
        this.linking.start();
        return;
      case "recover":
        this.openView({ kind: "recover" });
        return;
      case "createKey":
      case "newRecoveryCode":
        this.openView({ kind: "keyCreation" });
        this.keyCreation.open();
        return;
      case "approve":
        this.openView({ kind: "approval" });
        this.approvals.open();
        return;
      case "signOut":
        this.openView({ kind: "signOut" });
        return;
      case "rebindSession": {
        const sessionId = this.snapshot.mismatchSessionId;
        const userId = currentUserId();
        if (sessionId && userId && rebindSessionOwner(sessionId, userId)) {
          resumeRemoteSync();
          notifyRemoteInvalidated();
          this.notice = "Session authorized for this account. Connecting…";
        }
        break;
      }
      case "remoteSession":
        setRemoteEnabled(!this.snapshot.remoteEnabled);
        break;
      case "autoEnable":
        setAutoEnable(!this.snapshot.autoEnable);
        break;
    }
    this.refreshSnapshot();
    this.repaint();
  }

  private openView(view: View): void {
    this.leaveView();
    this.view = view;
    this.repaint();
  }

  /**
   * The one exit from every view: the typed and the newly shown recovery codes
   * are forgotten and their work abandoned, pairing and linking stop, and view
   * errors clear.
   */
  private leaveView(): void {
    this.recovery.reset();
    this.keyCreation.reset();
    this.pairing.cancel();
    this.linking.cancel();
    this.signIn.reset();
    this.signOut.reset();
    this.unpairError = null;
  }

  private backToMain(): void {
    this.leaveView();
    this.view = { kind: "main" };
    this.refreshAll();
    this.selected = 0;
    this.repaint();
  }

  private onInvalidated(): void {
    this.refreshAll();
    const stillAvailable =
      this.view.kind === "main" || this.view.kind === "signIn" || this.view.kind === "pair";
    if (!this.auth.signedIn && !stillAvailable) this.backToMain();
    else this.repaint();
  }

  private refreshAll(): void {
    this.auth = readAuth();
    this.refreshSnapshot();
  }

  private refreshSnapshot(): void {
    this.snapshot = readSnapshot();
    this.syncRetryCountdown();
  }

  private stopRetryCountdown(): void {
    if (this.retryCountdownTimer === null) return;
    clearInterval(this.retryCountdownTimer);
    this.retryCountdownTimer = null;
  }

  private syncRetryCountdown(): void {
    const waitingForRetry =
      !this.cancelled &&
      this.snapshot.remoteEnabled &&
      this.snapshot.syncStatus === "connecting" &&
      typeof this.snapshot.retryAtMs === "number" &&
      this.snapshot.retryAtMs > Date.now();
    if (!waitingForRetry) {
      this.stopRetryCountdown();
      return;
    }
    if (this.retryCountdownTimer !== null) return;
    this.retryCountdownTimer = setInterval(() => {
      if (
        this.cancelled ||
        this.snapshot.syncStatus !== "connecting" ||
        typeof this.snapshot.retryAtMs !== "number"
      ) {
        this.stopRetryCountdown();
        return;
      }
      if (this.snapshot.retryAtMs <= Date.now()) this.stopRetryCountdown();
      this.repaint();
    }, 1000);
    this.retryCountdownTimer.unref?.();
  }

  private syncPeers(): void {
    void syncPeersWithBackend()
      .then(() => {
        if (this.cancelled) return;
        if (!readSnapshot().hasAudience) setRemoteEnabled(false);
        this.refreshSnapshot();
        this.repaint();
      })
      .catch(() => {
        // keep local peers if backend sync fails
      });
  }

  /**
   * Whether the account publishes a key, which decides if linking or creating
   * it can be offered. The answer is read for the account signed in now and
   * dropped if another one is signed in when it arrives. A root this CLI
   * proposed but never heard back about is settled first, so a key it created
   * is stored rather than offered for linking.
   */
  private refreshAccountKeyPresence(): void {
    const userId = currentUserId();
    if (!this.auth.signedIn || !userId) return;
    if (this.snapshot.accountLinked && !hasAccountRootCandidate(userId)) return;
    void settleAccountRoot(userId)
      .then(({ published, stored }) => {
        if (this.cancelled || currentUserId() !== userId) return;
        if (stored) this.afterKeyAdmitted();
        this.accountHasKey = published !== null;
        this.repaint();
      })
      .catch(() => {
        // linking and creation stay hidden until the broker answers
      });
  }

  private afterSignIn(): void {
    if (this.cancelled) return;
    this.backToMain();
    this.refreshAccountKeyPresence();
    this.syncPeers();
  }

  private afterSignOut(): void {
    if (this.cancelled) return;
    this.accountHasKey = null;
    this.approvals.requests = [];
    this.backToMain();
  }

  private afterKeyAdmitted(): void {
    this.refreshAll();
    this.approvals.refresh();
    this.approvals.watch();
  }

  private currentActions(): AccountAction[] {
    return accountActions({
      signedIn: this.auth.signedIn,
      scope: this.auth.scope,
      residualTrust: accountKeyOwners().length > 0 || listPeers(null).length > 0,
      accountLinked: this.snapshot.accountLinked,
      recoveryUnconfirmed: this.snapshot.recoveryUnconfirmed,
      accountHasKey: this.accountHasKey,
      hasAudience: this.snapshot.hasAudience,
      sessionOwnerMismatch:
        this.snapshot.remoteEnabled &&
        this.snapshot.syncStatus === "disconnected" &&
        this.snapshot.mismatchSessionId !== null,
    });
  }

  private mainActions(): ActionRow[] {
    const actions = this.currentActions();
    const ids = actions.join("|");
    // A list that changed under the cursor sends it back to the top,
    // never onward to whatever now sits there (the sign-out, last).
    if (ids !== this.actionIds) this.selected = 0;
    this.actionIds = ids;
    return actionRows(actions, this.snapshot, this.approvals.requests.length);
  }

  private selectedIdx(actions: ActionRow[]): number {
    return this.selected < actions.length ? this.selected : 0;
  }

  private confirmUnpair(peer: Peer): void {
    void removePeer(peer.deviceId)
      .then(() => {
        if (this.cancelled) return;
        if (!hasRemoteAudience()) retireRemotePairings();
        this.backToMain();
      })
      .catch((err: unknown) => {
        if (this.cancelled) return;
        this.unpairError = errText(err);
        this.repaint();
      });
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  private frame(
    width: number,
    title: string,
    footerHints: [string, string][],
    body: string[],
  ): string[] {
    const terminalRows = this.terminalRows();
    const spec: FooterPanelSpec = {
      command: COMMAND,
      title,
      footerHints,
      maxRows: terminalRows,
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, terminalRows, width);
    const scrolled = scrollBodyLines({
      lines: body,
      offset: this.scrollOffset,
      budgetRows: budget,
    });
    this.scrollOffset = scrolled.offset;
    this.maxScrollOffset = scrolled.maxOffset;
    this.scrollPageRows = scrolled.pageSize;
    spec.body = scrolled.lines;
    return renderFooterPanel(spec, width);
  }

  private statusRows(): StatusRow[] {
    const rows: StatusRow[] = [{ label: STATUS_LABEL.account, value: this.auth.label }];
    if (this.auth.signedIn) {
      const trust = trustLabel(this.snapshot, this.accountHasKey);
      rows.push({ label: STATUS_LABEL.trust, value: trust.label, color: trust.color });
    }
    if (this.snapshot.accountLinked && this.snapshot.recoveryUnconfirmed) {
      rows.push({ label: STATUS_LABEL.recovery, value: "never confirmed", color: Color.warning });
    }
    rows.push({ label: STATUS_LABEL.device, value: this.snapshot.deviceName });
    for (const peer of this.snapshot.peers) {
      rows.push({ label: STATUS_LABEL.peer, value: peer.label });
    }
    const remote = remoteLabel(this.snapshot);
    rows.push({ label: STATUS_LABEL.remote, value: remote.label, color: remote.color });
    if (this.snapshot.revocationNotice) {
      rows.push({
        label: STATUS_LABEL.notice,
        value: accountTrustRevocationText(this.snapshot.revocationNotice),
        color: Color.warning,
      });
    }
    return rows;
  }

  private renderMain(width: number, contentWidth: number): string[] {
    const actions = this.mainActions();
    const selectedIdx = this.selectedIdx(actions);
    const statusRows = this.statusRows();
    const rowWidth = labelColumnWidth([
      ...statusRows.map((row) => row.label),
      ...actions.map((action) => action.label),
    ]);
    const statusLines = statusRows.map((row) =>
      renderPanelRowLine(
        {
          label: row.label,
          value: row.value,
          muted: true,
          ...(row.color !== undefined ? { valueColor: row.color } : {}),
        },
        contentWidth,
        rowWidth,
      ),
    );
    const actionLines = actions.map((action, idx) => {
      const valueColor = actionValueColor(action.value);
      return renderPanelRowLine(
        {
          label: action.label,
          ...(action.value !== undefined ? { value: action.value } : {}),
          selected: idx === selectedIdx,
          ...(valueColor !== undefined ? { valueColor } : {}),
        },
        contentWidth,
        rowWidth,
      );
    });
    const sharedTail = this.signIn.pendingLines(contentWidth);
    const noticeLine = this.notice
      ? renderTextWithStyles(this.notice, { color: Color.success })
      : null;
    const compactTailLines = noticeLine ? [...sharedTail, noticeLine] : sharedTail;
    const tailLines = noticeLine ? [...sharedTail, "", noticeLine] : sharedTail;
    const fullBody = [
      ...statusLines,
      "",
      panelDividerLine(contentWidth),
      "",
      ...actionLines,
      ...tailLines,
    ];
    const terminalRows = this.terminalRows();
    const hints = mainFooterHints(this.snapshot);
    const spec: FooterPanelSpec = {
      command: COMMAND,
      title: "Otherside account",
      footerHints: hints,
      maxRows: terminalRows,
      body: [],
    };
    const budget = footerPanelBodyBudget(spec, terminalRows, width);
    if (fullBody.length <= budget) {
      this.scrollOffset = 0;
      this.maxScrollOffset = 0;
      this.scrollPageRows = budget;
      this.actionListStart = 0;
      spec.body = fullBody;
      return renderFooterPanel(spec, width);
    }

    // Keep notices and account status visible before giving extra rows to the action window.
    const minActions = Math.min(actionLines.length, budget >= 6 ? 3 : 1);
    const tailBudget = Math.max(0, budget - minActions);
    const keptTail = tailBudget > 0 ? compactTailLines.slice(-tailBudget) : [];
    const statusRoom = Math.max(0, budget - keptTail.length - minActions - 1);
    const statusBudget = Math.min(statusLines.length, statusRoom);
    const scrolledStatus =
      statusBudget > 0
        ? scrollBodyLines({
            lines: statusLines,
            offset: this.scrollOffset,
            budgetRows: statusBudget,
          })
        : { lines: [], offset: 0, maxOffset: 0, pageSize: 1, overflows: false };
    this.scrollOffset = scrolledStatus.offset;
    this.maxScrollOffset = scrolledStatus.maxOffset;
    this.scrollPageRows = scrolledStatus.pageSize;

    const dividerRows = scrolledStatus.lines.length > 0 ? 1 : 0;
    const remainingForActions = Math.max(
      1,
      budget - scrolledStatus.lines.length - dividerRows - keptTail.length,
    );
    const windowed = windowedListBody({
      items: actionLines,
      cursor: selectedIdx,
      budgetRows: remainingForActions,
      previousStart: this.actionListStart,
      renderItem: (row) => [row],
    });
    this.actionListStart = windowed.from;
    spec.body = [
      ...scrolledStatus.lines,
      ...(dividerRows > 0 ? [panelDividerLine(contentWidth)] : []),
      ...windowed.lines,
      ...keptTail,
    ];
    return renderFooterPanel(spec, width);
  }

  private renderUnpair(width: number, peer: Peer): string[] {
    const body: string[] = [
      renderTextWithStyles("Unpair ", { color: Color.text }) +
        renderTextWithStyles(peer.label, { color: Color.text, bold: true }) +
        renderTextWithStyles("?", { color: Color.text }),
    ];
    if (this.unpairError) {
      body.push("", renderTextWithStyles(this.unpairError, { color: Color.error }));
    }
    body.push("", renderTextWithStyles("Enter to confirm · Esc to cancel", { color: Color.muted }));
    return this.frame(
      width,
      "Unpair device",
      [
        ["Enter", "confirm"],
        ["Esc/←", "cancel"],
      ],
      body,
    );
  }
}

export function createRemoteAccountPanel(close: () => void): StringViewPanel {
  return new AccountPanel(close);
}
