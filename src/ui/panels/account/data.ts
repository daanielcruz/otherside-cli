import {
  type AccountTrustRevocationNotice,
  ensureDevice,
  getLastRemoteBootstrapFailure,
  getRemoteSyncRetryAt,
  getRemoteSyncStatus,
  getSuspendedRemoteSessionId,
  hasAccountKey,
  hasRemoteAudience,
  hasUnconfirmedRecoveryCode,
  isAutoEnable,
  isRemoteEnabled,
  listPeers,
  loadAccountTrustRevocationNotice,
  type Peer,
} from "@/backend/index.ts";
import {
  type AuthScope,
  currentAuthScope,
  currentUserEmail,
  currentUserId,
  loadAuth,
} from "@/backend/shared/auth.ts";
import type { DeviceAuthPending, OAuthProvider } from "@/backend/shared/oauth.ts";
import { SESSION_DELETED_CODE } from "@/backend/shared/session-crypto.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RemoteSyncStatus } from "@/kernel/std/types/remote-sync-status.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color } from "@/ui/theme/theme.ts";

export type AccountAction =
  | "pair"
  | "login"
  | "link"
  | "recover"
  | "createKey"
  | "newRecoveryCode"
  | "rebindSession"
  | "remoteSession"
  | "autoEnable"
  | "approve"
  | "signOut";

export type PairPhase = "awaiting" | "confirmed" | "failed";

export interface AuthSnapshot {
  signedIn: boolean;
  scope: AuthScope | null;
  label: string;
}

export interface AccountSnapshot {
  remoteEnabled: boolean;
  autoEnable: boolean;
  deviceName: string;
  peers: Peer[];
  /** Holds the account key, so every trusted device of the account reads its sessions. */
  accountLinked: boolean;
  /** Created the held key here and the user never confirmed saving its recovery code. */
  recoveryUnconfirmed: boolean;
  /** Someone can read this CLI's sessions: the account, or a pinned device. */
  hasAudience: boolean;
  syncStatus: RemoteSyncStatus;
  retryAtMs?: number | null;
  bootstrapFailure: string | null;
  mismatchSessionId: string | null;
  revocationNotice: AccountTrustRevocationNotice | null;
}

/** What decides which actions the panel offers. */
export interface AccountActionInput {
  signedIn: boolean;
  scope: AuthScope | null;
  residualTrust?: boolean;
  accountLinked: boolean;
  recoveryUnconfirmed: boolean;
  /** Whether the account publishes a key; null until the broker answers. */
  accountHasKey: boolean | null;
  hasAudience: boolean;
  sessionOwnerMismatch?: boolean;
}

export interface ActionRow {
  id: AccountAction;
  label: string;
  value?: string;
}

interface ProviderChoice {
  id: OAuthProvider;
  label: string;
}

export const LOGIN_PROVIDERS: ProviderChoice[] = [
  { id: "google", label: "Continue with Google" },
  { id: "apple", label: "Continue with Apple" },
];

const ACTION_LABEL: Record<AccountAction, string> = {
  pair: "Link by QR code",
  login: "Sign in",
  link: "Link by approval from a trusted device",
  recover: "Use recovery code",
  createKey: "Create account key…",
  newRecoveryCode: "Show a new recovery code…",
  rebindSession: "Sync this session with this account",
  remoteSession: "Remote Session active",
  autoEnable: "Always active on startup",
  approve: "Approve a new device",
  signOut: "Sign out of this machine…",
};

/**
 * Actions in display order. A signed-out CLI pairs first; a signed-in one sees
 * its account trust and Remote, with the one sign-out last. Linking
 * is offered only while the account publishes a key this CLI does not hold, and
 * the recovery code only to a full sign-in, the one the broker shows its copy to.
 * Creating the key is offered only to a full sign-in once the broker answered that
 * the account has no key at all, and a new recovery code only for a key created
 * here whose code was never confirmed.
 */
export function accountActions(input: AccountActionInput): AccountAction[] {
  if (!input.signedIn)
    return input.residualTrust ? ["pair", "login", "signOut"] : ["pair", "login"];
  const actions: AccountAction[] = [];
  const full = input.scope === "full";
  if (input.accountLinked) {
    if (input.recoveryUnconfirmed && full) actions.push("newRecoveryCode");
    if (input.hasAudience && input.sessionOwnerMismatch) actions.push("rebindSession");
    actions.push("remoteSession", "autoEnable", "approve", "pair");
  } else {
    if (input.accountHasKey === true) {
      actions.push("link");
      if (full) actions.push("recover");
    }
    if (input.accountHasKey === false && full) actions.push("createKey");
    if (input.hasAudience) {
      if (input.sessionOwnerMismatch) actions.push("rebindSession");
      actions.push("remoteSession", "autoEnable");
    }
    actions.push("pair");
  }
  actions.push("signOut");
  return actions;
}

export function readAuth(): AuthSnapshot {
  if (!loadAuth()) return { signedIn: false, scope: null, label: "Not signed in" };
  const scope = currentAuthScope();
  if (scope === "device") return { signedIn: true, scope, label: "Device approved" };
  const email = currentUserEmail();
  const id = currentUserId();
  const label = email ?? (id ? `${id.slice(0, 8)}…` : "Signed in");
  return { signedIn: true, scope, label };
}

export function readSnapshot(): AccountSnapshot {
  const hasAudience = hasRemoteAudience();
  const bootstrapFailure = getLastRemoteBootstrapFailure();
  return {
    remoteEnabled: isRemoteEnabled() && hasAudience,
    autoEnable: isAutoEnable(),
    deviceName: ensureDevice().name,
    peers: listPeers(),
    accountLinked: hasAccountKey(),
    recoveryUnconfirmed: hasUnconfirmedRecoveryCode(),
    hasAudience,
    syncStatus: getRemoteSyncStatus(),
    retryAtMs: getRemoteSyncRetryAt(),
    bootstrapFailure,
    mismatchSessionId:
      bootstrapFailure === "session_owner_mismatch" ? getSuspendedRemoteSessionId() : null,
    revocationNotice: loadAccountTrustRevocationNotice(),
  };
}

export function actionRows(
  actions: readonly AccountAction[],
  snapshot: AccountSnapshot,
  pendingRequests: number,
): ActionRow[] {
  return actions.map((id) => {
    const label = ACTION_LABEL[id];
    if (id === "remoteSession") return { id, label, value: snapshot.remoteEnabled ? "on" : "off" };
    if (id === "autoEnable") return { id, label, value: snapshot.autoEnable ? "on" : "off" };
    if (id === "approve" && pendingRequests > 0) {
      return { id, label, value: `${pendingRequests} waiting` };
    }
    return { id, label };
  });
}

export function actionValueColor(
  value: string | undefined,
): typeof Color.success | typeof Color.warning | typeof Color.muted | undefined {
  if (value === undefined) return undefined;
  if (value === "on") return Color.success;
  return value.endsWith("waiting") ? Color.warning : Color.muted;
}

export function trustLabel(
  snapshot: AccountSnapshot,
  accountHasKey: boolean | null,
): { label: string; color: typeof Color.success | typeof Color.warning | typeof Color.muted } {
  if (snapshot.accountLinked) return { label: "linked to the account", color: Color.success };
  if (accountHasKey === true) return { label: "not linked", color: Color.warning };
  if (accountHasKey === false) return { label: "the account has no key yet", color: Color.muted };
  return { label: "not linked", color: Color.muted };
}

export function remoteLabel(
  snapshot: AccountSnapshot,
  now = Date.now(),
): {
  label: string;
  color: typeof Color.success | typeof Color.warning | typeof Color.muted;
} {
  if (!snapshot.hasAudience) return { label: "not linked", color: Color.muted };
  if (!snapshot.remoteEnabled) return { label: "off", color: Color.muted };
  if (snapshot.syncStatus === "active") return { label: "active", color: Color.success };
  if (snapshot.syncStatus === "connecting") {
    if (typeof snapshot.retryAtMs === "number") {
      const remainingSeconds = Math.ceil((snapshot.retryAtMs - now) / 1000);
      if (remainingSeconds > 0) {
        return { label: `retrying in ${remainingSeconds}s`, color: Color.warning };
      }
    }
    return { label: "connecting...", color: Color.warning };
  }
  if (
    snapshot.syncStatus === "disconnected" &&
    snapshot.bootstrapFailure === "session_owner_mismatch"
  ) {
    return { label: "session belongs to another account", color: Color.warning };
  }
  if (
    snapshot.syncStatus === "disconnected" &&
    snapshot.bootstrapFailure === SESSION_DELETED_CODE
  ) {
    return { label: "session was removed from the account", color: Color.warning };
  }
  return { label: "disconnected", color: Color.muted };
}

export function accountTrustRevocationText(notice: AccountTrustRevocationNotice): string {
  if (notice.reason === "account_reset") {
    return "This CLI was unlinked by an account reset. Its account key and device certificate were erased.";
  }
  if (notice.reason === "root_replaced") {
    return "This CLI was unlinked when the account key changed. Its local key and device certificate were erased.";
  }
  return "This CLI was unlinked. Its account key and device certificate were erased.";
}

export function deviceAuthLines(pending: DeviceAuthPending, contentWidth: number): string[] {
  return [
    "",
    renderTextWithStyles("Approve this terminal in the browser", { color: Color.warning }),
    renderTextWithStyles("Code ", { color: Color.muted }) +
      renderTextWithStyles(pending.userCode, { color: Color.text, bold: true }),
    renderTextWithStyles(truncateEllipsis(pending.verificationUri, contentWidth), {
      color: Color.panelAccent,
    }),
  ];
}

export function mainFooterHints(snapshot: AccountSnapshot): [string, string][] {
  const hints: [string, string][] = [
    ["↑↓", "navigate"],
    ["Enter", "select"],
  ];
  if (snapshot.peers.length > 0) hints.push(["u", "unpair"]);
  hints.push(["Esc/←", "close"]);
  return hints;
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
