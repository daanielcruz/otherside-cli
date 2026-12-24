import { readFileSync } from "node:fs";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import {
  accountFingerprint,
  sameAccountFingerprint,
} from "@/engine/providers/_shared/account-identity.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { lineToRecords } from "@/engine/session/record/reader.ts";
import { SESSION_CONFIG_SUBTYPE } from "@/engine/session/record/serializers.ts";
import { liveSessionSignIns, recordSessionSignIns } from "@/engine/session/registry.ts";
import {
  isProviderId,
  type ProviderId,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import type { SignInOverride } from "@/kernel/std/types/request.ts";
import {
  credentialSlugFor,
  credentialsSnapshot,
  deleteFor,
  loadFor,
} from "@/kernel/storage/credentials.ts";
import {
  type ExtraSignIn,
  extraSignInNumberOf,
  hasStoredExtraSignIn,
  isExtraSignInId,
  readExtraSignIn,
  removeExtraSignIn,
} from "@/kernel/storage/extra-sign-ins.ts";

/** The sign-in a session's request on one provider signs with. */
export type SessionSignIn = { kind: "standard" } | { kind: "extra"; entry: ExtraSignIn };

export const STANDARD_SIGN_IN: SessionSignIn = Object.freeze({ kind: "standard" });

export type SessionSignInStopReason = "gone" | "expired" | "held";

/** The session's extra sign-in cannot be used: the request is not sent, and nothing else is tried. */
export class SessionSignInStop extends Error {
  constructor(
    readonly reason: SessionSignInStopReason,
    readonly provider: ProviderId,
    readonly signIn: string,
  ) {
    super(stopSentence(reason, provider));
    this.name = "SessionSignInStop";
  }
}

export function isSessionSignInStop(error: unknown): error is SessionSignInStop {
  return error instanceof SessionSignInStop;
}

function stopSentence(reason: SessionSignInStopReason, provider: ProviderId): string {
  const name = providerDisplayName(provider);
  if (reason === "gone")
    return `This session's ${name} sign-in was removed, so it cannot continue on it. Choose another sign-in or model in the model picker.`;
  if (reason === "expired")
    return `This session's ${name} sign-in has expired. Sign in to it again in the provider's sign-ins, or choose another sign-in in the model picker, then send again.`;
  return heldSentence(provider);
}

export function heldSentence(provider: ProviderId): string {
  return `This process was started with its own ${providerDisplayName(provider)} credential, and this session uses an extra sign-in. Start it without that credential to continue.`;
}

/** Where a session's record is found: the session id and the folder its transcripts are kept under. */
export interface SessionSignInRef {
  sessionId?: string | undefined;
  cwd?: string | undefined;
  originalCwd?: string | undefined;
  /** Explicit sign-in override for a job, bound to one provider so it is ignored for any other. */
  signInOverride?: SignInOverride | undefined;
}

/** Builds a provider-bound sign-in override when `signInId` is explicit (extra id or null for standard). */
export function signInOverrideRef(
  provider: ProviderId,
  signInId: string | null | undefined,
): { signInOverride?: SignInOverride } {
  return signInId === undefined ? {} : { signInOverride: { provider, signInId } };
}

type SignIns = Readonly<Record<string, string>>;

const openSessions = new Map<string, SignIns>();
const recordedSessions = new Map<string, SignIns>();
const signInListeners = new Set<() => void>();

export function subscribeSessionSignIns(listener: () => void): () => void {
  signInListeners.add(listener);
  return () => {
    signInListeners.delete(listener);
  };
}

function emitSessionSignIns(): void {
  for (const listener of signInListeners) listener();
}

/**
 * The session a request belongs to. Side requests (a one-shot, a tool loop, an
 * image read) carry `<session id>/<suffix>`; they are their session's.
 */
function owningSessionId(sessionId: string): string {
  const slash = sessionId.indexOf("/");
  return slash < 0 ? sessionId : sessionId.slice(0, slash);
}

/** An empty selection is authoritative in memory; a fresh registry entry already omits it. */
export function openSessionSignIns(sessionId: string, signIns: SignIns): void {
  const fixed = Object.freeze({ ...signIns });
  const wasOpen = openSessions.has(sessionId);
  openSessions.set(sessionId, fixed);
  if (wasOpen || Object.keys(fixed).length > 0) recordSessionSignIns(sessionId, fixed);
  emitSessionSignIns();
}

/** A session as this module changes it: its id and the sign-ins its records are written from. */
export interface SignInHolder {
  id: string;
  signIns: Readonly<Record<string, string>>;
}

/** Move only the live selection; the caller owns the lifetime of the session claims. */
export function rebindSessionSignIns(previousId: string, session: SignInHolder): void {
  const fixed = Object.freeze({ ...session.signIns });
  session.signIns = fixed;
  openSessions.set(session.id, fixed);
  recordedSessions.delete(session.id);
  recordSessionSignIns(session.id, fixed);
  if (previousId !== session.id) {
    openSessions.delete(previousId);
    recordedSessions.delete(previousId);
  }
  emitSessionSignIns();
}

function fixSessionSignIns(session: SignInHolder, signIns: Record<string, string>): void {
  const fixed = Object.freeze(signIns);
  session.signIns = fixed;
  openSessions.set(session.id, fixed);
  recordedSessions.delete(session.id);
  recordSessionSignIns(session.id, fixed);
  emitSessionSignIns();
}

/**
 * Lets go of every extra sign-in of the session that is no longer stored, so the
 * session runs that provider on its standard sign-in. Says whether any was let go;
 * the caller records the session's state after one was.
 */
export function releaseRemovedSignIns(session: SignInHolder): boolean {
  const bundle = credentialsSnapshot();
  const kept: Record<string, string> = {};
  for (const [provider, id] of Object.entries(session.signIns)) {
    if (isProviderId(provider) && !hasStoredExtraSignIn(bundle, provider, id)) continue;
    kept[provider] = id;
  }
  if (Object.keys(kept).length === Object.keys(session.signIns).length) return false;
  fixSessionSignIns(session, kept);
  return true;
}

export type SignInRefusalReason = "not_stored" | "held" | "unusable";

/** A sign-in a session cannot take: the sentence says why, the reason names it for clients. */
export class SignInRefusal extends Error {
  constructor(
    readonly reason: SignInRefusalReason,
    message: string,
  ) {
    super(message);
    this.name = "SignInRefusal";
  }
}

export function isSignInRefusal(error: unknown): error is SignInRefusal {
  return error instanceof SignInRefusal;
}

/** Refuses an extra sign-in a session cannot take now: one not stored, one that cannot be used, or a held provider. */
export function requireUsableExtraSignIn(provider: ProviderId, id: string): void {
  const support = extraSignInSupport(provider);
  const listed = support?.list().find((entry) => entry.id === id);
  if (!support || !listed)
    throw new SignInRefusal("not_stored", "That sign-in is no longer stored.");
  const held = support.held();
  if (held !== null) throw new SignInRefusal("held", held);
  if (!listed.usable)
    throw new SignInRefusal("unusable", listed.unusable?.text ?? "That sign-in cannot be used.");
}

/**
 * The person switches the session's sign-in of `provider` to `id` (null for the
 * standard sign-in); from then on every request of the session on `provider`,
 * its agents' included, signs with it. Only the person switches: nothing else
 * calls this. Says whether the session changed; the caller records it after it did.
 */
export function chooseSessionSignIn(
  session: SignInHolder,
  provider: ProviderId,
  id: string | null,
): boolean {
  if (id === (session.signIns[provider] ?? null)) return false;
  if (id !== null) requireUsableExtraSignIn(provider, id);
  const signIns = { ...session.signIns };
  if (id === null) delete signIns[provider];
  else signIns[provider] = id;
  fixSessionSignIns(session, signIns);
  return true;
}

/**
 * Signs out of the sign-in the session uses on `provider`: its extra sign-in
 * when it has one, else the standard one. Returns the number of the sign-in
 * that was removed, null for the standard one.
 */
export async function signOutOfSessionSignIn(
  sessionId: string | null,
  provider: ProviderId,
): Promise<number | null> {
  const revoke = getProviderConfig(provider)?.revokeCredential;
  const id = sessionId === null ? null : openSessionSignInId(sessionId, provider);
  if (id !== null) {
    if (revoke) {
      const entry = readExtraSignIn(credentialsSnapshot(), provider, id);
      if (entry) await revoke(entry.credential).catch(() => {});
    }
    return removeExtraSignIn(provider, id);
  }
  const slug = credentialSlugFor(provider);
  if (revoke) {
    const stored = await loadFor(slug);
    if (stored) await revoke(stored).catch(() => {});
  }
  await deleteFor(slug);
  return null;
}

export function closeSessionSignIns(sessionId: string): void {
  if (!openSessions.delete(sessionId)) return;
  emitSessionSignIns();
}

function recordedSignIns(ref: SessionSignInRef & { sessionId: string }): SignIns {
  const known = recordedSessions.get(ref.sessionId);
  if (known) return known;
  const folder = ref.originalCwd ?? ref.cwd;
  if (folder === undefined) return {};
  let text: string;
  try {
    text = readFileSync(sessionPathForCwd(folder, ref.sessionId), "utf8");
  } catch {
    return {};
  }
  // The last meta record decides: one written without sign-ins says the session has none.
  let signIns: SignIns = {};
  for (const line of text.split("\n")) {
    if (!line.includes(SESSION_CONFIG_SUBTYPE)) continue;
    for (const record of lineToRecords(line))
      if (record.type === "session_meta") signIns = record.signIns ?? {};
  }
  const fixed = Object.freeze({ ...signIns });
  recordedSessions.set(ref.sessionId, fixed);
  return fixed;
}

/** The extra sign-in id per provider the session is fixed to; empty means standard sign-ins. */
export function sessionSignInIds(ref: SessionSignInRef & { sessionId: string }): SignIns {
  const owner = { ...ref, sessionId: owningSessionId(ref.sessionId) };
  return openSessions.get(owner.sessionId) ?? recordedSignIns(owner);
}

/** The session's extra sign-in of `provider` when it is open in this process, without reading storage. */
export function openSessionSignInId(sessionId: string, provider: ProviderId): string | null {
  return openSessions.get(sessionId)?.[provider] ?? null;
}

/** The id of the extra sign-in the session's requests on `provider` sign with, or null for the standard one. */
export function sessionSignInId(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): string | null {
  if (ref?.signInOverride?.provider === provider) return ref.signInOverride.signInId;
  const sessionId = ref?.sessionId;
  if (!sessionId) return null;
  return sessionSignInIds({ ...ref, sessionId })[provider] ?? null;
}

/**
 * The one answer to "which sign-in signs this session's request on `provider`":
 * the standard sign-in, the session's extra entry, or a `SessionSignInStop`.
 */
export function resolveSessionSignIn(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): SessionSignIn {
  const id = sessionSignInId(ref, provider);
  if (id === null) return STANDARD_SIGN_IN;
  return resolveExtraSignIn(provider, id);
}

export function sessionHasCredential(
  ref: SessionSignInRef,
  provider: ProviderId,
  standardAvailable: () => boolean,
): boolean {
  try {
    return resolveSessionSignIn(ref, provider).kind === "extra" || standardAvailable();
  } catch (error) {
    if (isSessionSignInStop(error)) return false;
    throw error;
  }
}

/** The key that tells the sign-ins of one provider apart in memory a provider keeps per account. */
export function signInKey(signIn: SessionSignIn): string {
  return signIn.kind === "standard" ? "standard" : signIn.entry.id;
}

/** An extra entry by id, or the stop that says why it cannot sign a request. */
export function resolveExtraSignIn(provider: ProviderId, id: string): SessionSignIn {
  const support = extraSignInSupport(provider);
  if (!support || !isExtraSignInId(id)) throw new SessionSignInStop("gone", provider, id);
  if (support.held() !== null) throw new SessionSignInStop("held", provider, id);
  const entry = readExtraSignIn(credentialsSnapshot(), provider, id);
  if (!entry) throw new SessionSignInStop("gone", provider, id);
  if (support.list().find((listed) => listed.id === id)?.usable === false)
    throw new SessionSignInStop("expired", provider, id);
  return { kind: "extra", entry };
}

/** How many sessions open on this machine, in any process, use each extra sign-in of `provider`. */
export function extraSignInSessionCounts(provider: ProviderId): Map<string, number> {
  const counts = new Map<string, number>();
  for (const signIns of liveSessionSignIns()) {
    const id = signIns[provider];
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * A session starts on a stable id, a person's own label or `standard`.
 * Generated labels describe positions that can move to another sign-in.
 */
export function pickExtraSignIn(provider: ProviderId, value: string): string | null {
  const name = providerDisplayName(provider);
  const wanted = value.trim();
  if (wanted === "standard") return null;
  const support = extraSignInSupport(provider);
  if (!support) throw new Error(`${name} takes no extra sign-in.`);
  const held = support.held();
  if (held !== null) throw new Error(held);
  const listed = support.list();
  const label = wanted.toLowerCase();
  const matches = isExtraSignInId(wanted)
    ? listed.filter((entry) => entry.id === wanted)
    : listed.filter((entry) => entry.ownLabel && entry.label.toLowerCase() === label);
  if (
    !matches.length &&
    listed.some((entry) => !entry.ownLabel && entry.label.toLowerCase() === label)
  ) {
    throw new Error(
      `"${wanted}" is a generated ${name} label that can change. Use the sign-in ID or a label you set yourself.`,
    );
  }
  if (matches.length > 1)
    throw new Error(
      `More than one extra sign-in of ${name} is named "${wanted}"; name it by id (${matches.map((entry) => entry.id).join(", ")}).`,
    );
  const [entry] = matches;
  if (!entry) throw new Error(`No extra sign-in of ${name} is named "${wanted}".`);
  if (!entry.usable) throw new Error(entry.unusable?.text ?? stopSentence("expired", provider));
  return entry.id;
}

/** The account a sign-in names, as replies are stamped with it and replay is gated on. */
export function signInAccount(provider: ProviderId, signIn: SessionSignIn): string {
  if (signIn.kind === "standard") return accountFingerprint(provider);
  return extraSignInSupport(provider)?.account(signIn.entry) ?? "";
}

/**
 * The account a reply the session's request produced on `provider` is stamped
 * with: its sign-in's. A sign-in that can no longer be used produced nothing
 * and stamps no account.
 */
export function producedAccount(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): string {
  try {
    return sessionAccount(ref, provider);
  } catch (error) {
    if (isSessionSignInStop(error)) return "";
    throw error;
  }
}

/** The account of the sign-in that signs the session's request on `provider`. */
export function sessionAccount(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): string {
  return signInAccount(provider, resolveSessionSignIn(ref, provider));
}

/**
 * The request id the billing chain names: the last reply's, unless that reply
 * was stamped with another account than the request's. Unstamped replies keep
 * today's chain.
 */
export function chainedRequestId(
  messages: readonly { role: string; requestId?: string; producedAccount?: string }[],
  account: string,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant" || !message.requestId) continue;
    if (
      message.producedAccount !== undefined &&
      !sameAccountFingerprint(message.producedAccount, account)
    )
      return undefined;
    return message.requestId;
  }
  return undefined;
}

/** The stop the session's sign-in of `provider` is in now, or null when it can sign a request. */
export function sessionSignInStop(
  ref: SessionSignInRef | null | undefined,
  provider: ProviderId,
): SessionSignInStop | null {
  try {
    resolveSessionSignIn(ref, provider);
    return null;
  } catch (error) {
    if (isSessionSignInStop(error)) return error;
    throw error;
  }
}

/** The display position of the session's extra sign-in, or null if none is listed. */
export function sessionSignInNumber(sessionId: string | null, provider: ProviderId): number | null {
  if (sessionId === null) return null;
  const id = openSessionSignInId(sessionId, provider);
  return id === null ? null : extraSignInNumberOf(credentialsSnapshot(), provider, id);
}

/** A session's sign-in of one provider as a client names it: its id, its number and its label. */
export interface SessionSignInDetail {
  id: string;
  number: number | null;
  label: string;
}

/** A removed sign-in keeps its id, never a position another entry can now occupy. */
export function sessionSignInDetails(
  signIns: Readonly<Record<string, string>>,
): Record<string, SessionSignInDetail> {
  const details: Record<string, SessionSignInDetail> = {};
  for (const [provider, id] of Object.entries(signIns)) {
    if (!isProviderId(provider) || !isExtraSignInId(id)) continue;
    const listed = extraSignInSupport(provider)
      ?.list()
      .find((entry) => entry.id === id);
    details[provider] = {
      id,
      number: listed?.number ?? null,
      label: listed?.label ?? REMOVED_SIGN_IN_LABEL,
    };
  }
  return details;
}

/** The agent's words for an extra sign-in that is no longer stored. */
export const REMOVED_SIGN_IN_LABEL = "Removed sign-in";
