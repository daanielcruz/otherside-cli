import { antigravityAccount } from "@/engine/providers/_shared/account-identity.ts";
import { ACCOUNT_SUSPENSION_REASON } from "@/engine/providers/_shared/error-rules.ts";
import { parseWireError } from "@/engine/providers/_shared/error-wire.ts";
import { AccountSuspendedError } from "@/kernel/std/types/error-meta.ts";
import { credentialsSnapshot, type GoogleOauthTokens } from "@/kernel/storage/credentials.ts";

const suspendedAccounts = new Set<string>();
let pending: { owner: GoogleOauthTokens; key: string } | undefined;

// Rewriting another provider's entry replaces the snapshot, not this sign-in.
function accessKey(signIn: GoogleOauthTokens): string {
  if (pending && pending.owner.refreshToken !== signIn.refreshToken) pending = undefined;
  const account = antigravityAccount(signIn);
  if (!account) {
    pending ??= { owner: signIn, key: `pending:${crypto.randomUUID()}` };
    return pending.key;
  }
  if (pending && suspendedAccounts.has(pending.key)) suspendedAccounts.add(account);
  return account;
}

export function checkAccountAccess(): string | null {
  const signIn = credentialsSnapshot().antigravity;
  if (!signIn) {
    pending = undefined;
    return null;
  }
  const account = accessKey(signIn);
  if (suspendedAccounts.has(account)) {
    throw new AccountSuspendedError({
      provider: "antigravity",
      status: 403,
      body: JSON.stringify({
        error: {
          reason: ACCOUNT_SUSPENSION_REASON,
          message: "The service suspended this account. Contact support before using it again.",
        },
      }),
    });
  }
  return account;
}

export function stopOnSuspension(account: string | null, status: number, body: string): void {
  if (parseWireError(body).reason !== ACCOUNT_SUSPENSION_REASON) return;
  if (account !== null) suspendedAccounts.add(account);
  throw new AccountSuspendedError({ provider: "antigravity", status, body });
}
