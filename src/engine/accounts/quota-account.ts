import { extraSignInSupport } from "@/engine/accounts/login.ts";
import {
  type SessionSignIn,
  type SessionSignInRef,
  STANDARD_SIGN_IN,
  sessionSignInId,
  signInKey,
} from "@/engine/accounts/session-sign-in.ts";
import {
  accountFingerprint,
  anthropicAccountKey,
} from "@/engine/providers/_shared/account-identity.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, resolveAnthropicSignIn } from "@/kernel/storage/credentials.ts";
import { listExtraSignIns, readExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

export type { QuotaAccount };

/** Whose quota state is meant: an account, or a provider's standard sign-in by the provider's id. */
export type QuotaSubject = ProviderId | QuotaAccount;

/**
 * The key is the account where the sign-in names one, so it outlives token
 * renewals and is the same for every sign-in of that account. A sign-in that
 * names none is keyed by itself: two unknown accounts are never one.
 */
function quotaAccount(provider: ProviderId, identity: string, signIn: string): QuotaAccount {
  const owner = identity ? `account\0${identity}` : `sign-in\0${signIn}`;
  return { provider, id: `${provider}\0${owner}`, identity };
}

/** The account of the sign-in that signs a request. */
export function signInQuotaAccount(provider: ProviderId, signIn: SessionSignIn): QuotaAccount {
  const identity =
    signIn.kind === "extra"
      ? (extraSignInSupport(provider)?.accountKey(signIn.entry) ?? "")
      : standardIdentity(provider);
  return quotaAccount(provider, identity, signInKey(signIn));
}

function standardIdentity(provider: ProviderId): string {
  // One Anthropic user can hold a plan in more than one organization.
  return provider === "anthropic"
    ? anthropicAccountKey(resolveAnthropicSignIn(credentialsSnapshot()))
    : accountFingerprint(provider);
}

export function standardQuotaAccount(provider: ProviderId): QuotaAccount {
  return signInQuotaAccount(provider, STANDARD_SIGN_IN);
}

export function subjectQuotaAccount(subject: QuotaSubject): QuotaAccount {
  return typeof subject === "string" ? standardQuotaAccount(subject) : subject;
}

/**
 * The account that answers the session's requests on `provider`. A sign-in that
 * is no longer stored keeps a key of its own, under which nothing is known.
 */
export function sessionQuotaAccount(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): QuotaAccount {
  const id = sessionSignInId(ref, provider);
  if (id === null) return standardQuotaAccount(provider);
  const entry = readExtraSignIn(credentialsSnapshot(), provider, id);
  return entry
    ? signInQuotaAccount(provider, { kind: "extra", entry })
    : quotaAccount(provider, "", id);
}

/** The keys of every account a stored sign-in of `provider` names. */
export function storedQuotaAccountIds(provider: ProviderId): ReadonlySet<string> {
  const extras = listExtraSignIns(credentialsSnapshot(), provider);
  return new Set([
    standardQuotaAccount(provider).id,
    ...extras.map((entry) => signInQuotaAccount(provider, { kind: "extra", entry }).id),
  ]);
}

/** Records which account signs the request about to be sent; its answer is filed under it. */
export function noteRequestSigner(
  ctx: RequestContext,
  provider: ProviderId,
  signIn: SessionSignIn,
): QuotaAccount {
  const account = signInQuotaAccount(provider, signIn);
  if (ctx.signer) ctx.signer.account = account;
  return account;
}
