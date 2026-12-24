import {
  type AccessRequestProgress,
  beginAccessRequest,
  type PublishedAccountKey,
} from "@/backend/app/account-access.ts";
import { bindingOf, readPublishedAccountKey } from "@/backend/app/account-admission.ts";
import { renderQr } from "@/backend/app/qr.ts";
import {
  type AccountKey,
  type DeviceSeal,
  openAccountKeySealedToDevice,
} from "@/backend/shared/account-key.ts";
import type { CortexCall } from "@/backend/shared/account-key-api.ts";
import { saveBoundAccountKey } from "@/backend/shared/account-key-store.ts";
import { assertAccountSignIn, saveAccountSignIn } from "@/backend/shared/account-sign-in.ts";
import {
  clearRevokedAuth,
  currentUserId,
  decodeTokenResponse,
  decodeUserId,
  type TokenResponse,
} from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import { CortexApiError, cortexFetch } from "@/backend/shared/cortex.ts";
import { type Device, deviceFingerprint, storeApprovedDevice } from "@/backend/shared/device.ts";
import {
  type Bytes,
  b64uDecodeStrict,
  generatePairNonce,
  KEY_LEN,
  randomBytes,
  uuidBytes,
} from "@/backend/shared/e2ee.ts";
import { encodeQrV4 } from "./qr-payload.ts";

const DEFAULT_PAIR_TTL_SECONDS = 15 * 60;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;

interface PairingCodeResponse {
  device_code: string;
  user_code: string;
  expires_in?: number;
  interval?: number;
}

export interface PairingCredential extends TokenResponse {
  auth_session_id: string;
  environment_id: string;
  account_key_seal?: unknown;
  account_key_id?: unknown;
  account_public_key?: unknown;
}

export interface PairHandle {
  qr: string;
  payload: string;
  userCode: string;
  expiresInSeconds: number;
  /**
   * True once the approval arrived without the account key — the code was typed
   * in, or the account key changed after approval — and this CLI asked the
   * account's linked devices for it instead.
   */
  accessRequested: Promise<boolean>;
  /** Six-digit comparison code once a linked device answers that request. */
  matchCode: Promise<string | null>;
  awaiting: Promise<PairResult>;
  cancel: () => void;
}

export interface PairResult {
  userId: string;
  environmentId: string;
}

interface PairDependencies {
  now: () => number;
  request: typeof cortexFetch;
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const DEFAULT_DEPENDENCIES: PairDependencies = {
  now: Date.now,
  request: cortexFetch,
  wait: waitForRetry,
};

export async function beginPair(
  device: Device,
  dependencyOverrides: Partial<PairDependencies> = {},
): Promise<PairHandle> {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const code = await requestPairingCode(dependencies.request);
  const expiresInSeconds = Math.max(1, code.expires_in ?? DEFAULT_PAIR_TTL_SECONDS);
  const expiresAt = dependencies.now() + expiresInSeconds * 1000;
  return beginAccountLink({ device, code, expiresAt, expiresInSeconds, dependencies });
}

async function requestPairingCode(request: typeof cortexFetch): Promise<PairingCodeResponse> {
  return request<PairingCodeResponse>("/v1/auth/device/code", {
    method: "POST",
    body: { purpose: "pairing" },
  });
}

export async function pollPairingToken(args: {
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  signal: AbortSignal;
  now?: () => number;
  request?: typeof cortexFetch;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}): Promise<PairingCredential> {
  const now = args.now ?? Date.now;
  const request = args.request ?? cortexFetch;
  const wait = args.wait ?? waitForRetry;

  for (;;) {
    if (args.signal.aborted) throw abortError(args.signal);
    if (now() >= args.expiresAt) throw pairingExpiredError();
    try {
      return await request<PairingCredential>("/v1/pairings/token", {
        method: "POST",
        body: { device_code: args.deviceCode },
        signal: args.signal,
      });
    } catch (error) {
      if (args.signal.aborted) throw abortError(args.signal);
      if (isAuthorizationPending(error)) {
        const remainingMs = args.expiresAt - now();
        if (remainingMs <= 0) throw pairingExpiredError();
        await wait(Math.min(args.intervalMs, remainingMs), args.signal);
        continue;
      }
      throw pairingPollError(error);
    }
  }
}

/**
 * The account link: the QR carries a secret the scanning device never sends, and
 * the approval answers with the account key sealed under it. The CLI trusts the
 * key only when that seal opens, so the broker can neither read nor replace it.
 * No pair room is joined: a confirm frame is broker-relayed and proves nothing
 * this link needs.
 */
function beginAccountLink(args: {
  device: Device;
  code: PairingCodeResponse;
  expiresAt: number;
  expiresInSeconds: number;
  dependencies: PairDependencies;
}): PairHandle {
  const linkSecret = randomBytes(KEY_LEN);
  const qrData = encodeQrV4({
    deviceId: args.device.id,
    pub: args.device.pub,
    nonce: generatePairNonce(),
    fingerprintHex: deviceFingerprint(),
    userCode: args.code.user_code,
    linkSecret,
  });
  const abort = new AbortController();
  const expiredError = pairingExpiredError();
  const timeout = setTimeout(() => abort.abort(expiredError), args.expiresInSeconds * 1000);
  let resolveAccessRequested!: (requested: boolean) => void;
  const accessRequested = new Promise<boolean>((resolve) => {
    resolveAccessRequested = resolve;
  });
  let resolveMatchCode!: (code: string | null) => void;
  const matchCode = new Promise<string | null>((resolve) => {
    resolveMatchCode = resolve;
  });
  const onAccessProgress = (progress: AccessRequestProgress): void => {
    if (progress.stage === "waiting") resolveAccessRequested(true);
    else resolveMatchCode(progress.code);
  };
  const settleProgress = (): void => {
    resolveAccessRequested(false);
    resolveMatchCode(null);
  };
  const awaiting = pollPairingToken({
    deviceCode: args.code.device_code,
    expiresAt: args.expiresAt,
    intervalMs: Math.max(1, args.code.interval ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000,
    signal: abort.signal,
    now: args.dependencies.now,
    request: args.dependencies.request,
    wait: args.dependencies.wait,
  }).then((credential) =>
    persistAccountLink({
      credential,
      linkSecret,
      linkedDevice: args.device,
      request: args.dependencies.request,
      signal: abort.signal,
      onAccessProgress,
    }),
  );
  awaiting
    .then(settleProgress)
    .finally(() => clearTimeout(timeout))
    .catch(settleProgress);
  return {
    qr: renderQr(qrData),
    payload: qrData,
    userCode: args.code.user_code,
    expiresInSeconds: args.expiresInSeconds,
    accessRequested,
    matchCode,
    awaiting,
    cancel: () => {
      clearTimeout(timeout);
      abort.abort(new Error("Linking cancelled"));
    },
  };
}

interface SealedAccountKey {
  keyId: string;
  accountPub: Bytes;
  sealed: DeviceSeal;
}

function sealedAccountKeyOf(credential: PairingCredential): SealedAccountKey | null {
  const { account_key_seal: seal, account_key_id: keyId, account_public_key: pub } = credential;
  if (typeof keyId !== "string" || typeof pub !== "string") return null;
  if (typeof seal !== "object" || seal === null) return null;
  const { v, e, n, ct } = seal as Record<string, unknown>;
  if (v !== 1 || typeof e !== "string" || typeof n !== "string" || typeof ct !== "string") {
    return null;
  }
  try {
    uuidBytes(keyId);
    return { keyId, accountPub: b64uDecodeStrict(pub, KEY_LEN), sealed: { v: 1, e, n, ct } };
  } catch {
    return null;
  }
}

/**
 * The seal is addressed to the id this CLI put in the QR — the only id the
 * approving device knew — even when the broker then resolves the install to its
 * durable environment id.
 */
function openLinkSeal(args: {
  credential: PairingCredential;
  linkSecret: Bytes;
  linkedDevice: Device;
}): AccountKey {
  const sealed = sealedAccountKeyOf(args.credential);
  if (!sealed) {
    throw new Error(
      "the approving device sent no account key — update the otherside app and link again",
    );
  }
  try {
    return openAccountKeySealedToDevice({
      keyId: sealed.keyId,
      accountPub: sealed.accountPub,
      recipientDeviceId: args.linkedDevice.id,
      recipientPriv: args.linkedDevice.priv,
      salt: args.linkSecret,
      sealed: sealed.sealed,
    });
  } catch {
    throw new Error("account key did not open — aborting (possible MITM)");
  }
}

async function persistAccountLink(args: {
  credential: PairingCredential;
  linkSecret: Bytes;
  linkedDevice: Device;
  request: typeof cortexFetch;
  signal: AbortSignal;
  onAccessProgress: (progress: AccessRequestProgress) => void;
}): Promise<PairResult> {
  const userId = decodeUserId(args.credential.access_token);
  if (!userId) {
    await discardCredential(args.credential, args.request);
    throw new Error("Link credential did not identify an account");
  }

  const auth = decodeTokenResponse(args.credential);
  const call: CortexCall = (method, path, body) =>
    args.request(path, {
      method,
      token: auth.accessToken,
      ...(body !== undefined ? { body } : {}),
    });

  // The account and its published key are bound before anything is stored, so a
  // sign-in that changes while the key is on its way stores nothing.
  let published: PublishedAccountKey;
  let accountKey: AccountKey | null = null;
  try {
    assertAccountSignIn(userId);
    const row = await readPublishedAccountKey(call);
    if (!row) throw new Error("this account has no account key to link");
    published = row;
    if (sealedAccountKeyOf(args.credential)) accountKey = openLinkSeal(args);
  } catch (error) {
    await discardCredential(args.credential, args.request);
    throw error;
  }

  await saveAccountSignIn(auth, () => discardCredential(args.credential, args.request));
  const linkedDevice = storeApprovedDevice(args.linkedDevice, args.credential.environment_id);
  try {
    accountKey ??= await requestAccountKeyAfterCode({
      device: linkedDevice,
      call,
      published,
      signal: args.signal,
      onAccessProgress: args.onAccessProgress,
    });
    saveBoundAccountKey(accountKey, bindingOf(userId, published));
  } catch (error) {
    await discardCredential(args.credential, args.request);
    // Another sign-in may have replaced this credential meanwhile; leave it alone.
    if (currentUserId() === userId) clearRevokedAuth();
    throw error;
  }
  // The next sync start certifies again, so a broker hiccup here costs nothing.
  await ensureDeviceCertified(linkedDevice, accountKey, call).catch(() => {});

  return {
    userId: currentUserId() ?? userId,
    environmentId: linkedDevice.id,
  };
}

async function requestAccountKeyAfterCode(args: {
  device: Device;
  call: CortexCall;
  published: PublishedAccountKey;
  signal: AbortSignal;
  onAccessProgress: (progress: AccessRequestProgress) => void;
}): Promise<AccountKey> {
  const access = beginAccessRequest({
    device: args.device,
    published: args.published,
    call: args.call,
    onProgress: args.onAccessProgress,
  });
  const cancel = () => access.cancel();
  args.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (args.signal.aborted) access.cancel();
    return await access.result;
  } finally {
    args.signal.removeEventListener("abort", cancel);
  }
}

/** A credential issued for a link this CLI refused is revoked rather than left live. */
async function discardCredential(
  credential: PairingCredential,
  request: typeof cortexFetch,
): Promise<void> {
  try {
    await request("/v1/auth/device/revoke", {
      method: "POST",
      token: credential.access_token,
      body: {},
    });
  } catch {}
}

function isAuthorizationPending(error: unknown): boolean {
  return (
    error instanceof CortexApiError &&
    error.httpStatus === 428 &&
    error.code === "authorization_pending"
  );
}

function pairingPollError(error: unknown): Error {
  if (error instanceof CortexApiError && error.code === "not_found") {
    return pairingExpiredError();
  }
  if (error instanceof CortexApiError && error.code === "conflict") {
    return new Error("Link code was already used — generate a new code");
  }
  return error instanceof Error ? error : new Error(String(error));
}

function pairingExpiredError(): Error {
  return new Error("Link code expired — generate a new code");
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Linking cancelled");
}

function waitForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(abortError(signal));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
