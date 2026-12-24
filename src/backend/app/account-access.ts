import { handleAccountTrustBroadcast } from "@/backend/app/account-trust-revocation.ts";
import {
  type AccountKey,
  accessCommitment,
  accessMatchCode,
  accessSealSalt,
  accessTranscript,
  accountSigningPublicKey,
  generateAccessNonce,
  openAccountKeySealedToDevice,
  revealMatchesCommitment,
  sealAccountKeyToDevice,
} from "@/backend/shared/account-key.ts";
import {
  type AccessRequestRow,
  type CortexCall,
  cortexCall,
  createAccessRequest,
  fetchAccessRequest,
  fetchAccessRequests,
  postAccessApproval,
  postAccessChallenge,
  postAccessRejection,
  postAccessReveal,
} from "@/backend/shared/account-key-api.ts";
import { RemoteApiError } from "@/backend/shared/api.ts";
import { currentUserId, loadFreshAuth } from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import { type Device, ensureDevice } from "@/backend/shared/device.ts";
import { type DeviceKind, isDeviceKind } from "@/backend/shared/device-kind.ts";
import {
  type Bytes,
  b64uDecodeStrict,
  b64uEncode,
  constantTimeEqual,
  KEY_LEN,
  uuidBytes,
} from "@/backend/shared/e2ee.ts";
import { type RealtimeChannel, subscribeChannel } from "@/backend/shared/realtime.ts";

/** The realtime events the broker emits when an access request appears or moves. */
const ACCESS_EVENTS: ReadonlySet<string> = new Set(["access.requested", "access.updated"]);

const REVEAL_POLL_MS = 2_000;
const FORBIDDEN_CODE = "forbidden";
const APPROVER_UNCERTIFIED_MESSAGE =
  "this CLI could not be certified under the account's current key, so it cannot approve devices";
const LABEL_MAX_CHARS = 64;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** A broker-supplied label printed to the terminal carries no escape sequence. */
function displayLabel(label: string): string {
  const clean = label.replace(CONTROL_CHARACTERS, "").trim().slice(0, LABEL_MAX_CHARS);
  return clean || "new device";
}

/**
 * A device asking to join the account, as the approver first saw it. Its key and
 * commitment are captured before this CLI sends a challenge and never re-read
 * from a later row, so the broker cannot swap either once the challenge is known.
 */
export interface AccessRequest {
  requestId: string;
  deviceId: string;
  label: string;
  kind: DeviceKind;
  devicePub: Bytes;
  commitment: Bytes;
  expiresAt: number;
}

/** A request whose reveal checked out: the code both screens must show, and what to seal to. */
export interface AccessMatch {
  request: AccessRequest;
  code: string;
  sealSalt: Bytes;
}

function accessRequestOf(row: AccessRequestRow): AccessRequest | null {
  if (!isDeviceKind(row.kind)) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt)) return null;
  try {
    uuidBytes(row.request_id);
    uuidBytes(row.device_id);
    return {
      requestId: row.request_id,
      deviceId: row.device_id,
      label: displayLabel(row.device_label),
      kind: row.kind,
      devicePub: b64uDecodeStrict(row.device_pub, KEY_LEN),
      commitment: b64uDecodeStrict(row.commitment, KEY_LEN),
      expiresAt,
    };
  } catch {
    return null;
  }
}

/** Requests another device can still answer: never this CLI's own, never one already claimed. */
export async function listOpenAccessRequests(
  device: Device,
  call: CortexCall = cortexCall,
): Promise<AccessRequest[]> {
  const rows = await fetchAccessRequests(call);
  const open: AccessRequest[] = [];
  for (const row of rows) {
    if (row.status !== "pending" || row.device_id === device.id) continue;
    const request = accessRequestOf(row);
    if (request) open.push(request);
  }
  return open;
}

export class AccessApprovalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AccessApprovalError";
  }
}

function isForbidden(err: unknown): boolean {
  return err instanceof RemoteApiError && err.code === FORBIDDEN_CODE;
}

async function certifyApprover(args: {
  device: Device;
  accountKey: AccountKey;
  call: CortexCall;
}): Promise<void> {
  try {
    await ensureDeviceCertified(args.device, args.accountKey, args.call);
  } catch (err) {
    throw new AccessApprovalError(APPROVER_UNCERTIFIED_MESSAGE, { cause: err });
  }
}

/**
 * The broker takes a challenge only from an approver certified under the
 * account's current key, so this CLI certifies itself first. A refusal means
 * the certificate went missing meanwhile: certify once more and retry once.
 */
async function postCertifiedChallenge(args: {
  requestId: string;
  challenge: Bytes;
  device: Device;
  accountKey: AccountKey;
  call: CortexCall;
}): Promise<void> {
  const post = () =>
    postAccessChallenge(
      {
        requestId: args.requestId,
        approverDeviceId: args.device.id,
        challenge: b64uEncode(args.challenge),
      },
      args.call,
    );
  await certifyApprover(args);
  try {
    await post();
    return;
  } catch (err) {
    if (!isForbidden(err)) throw err;
  }
  await certifyApprover(args);
  try {
    await post();
  } catch (err) {
    if (!isForbidden(err)) throw err;
    throw new AccessApprovalError(APPROVER_UNCERTIFIED_MESSAGE, { cause: err });
  }
}

export interface AccessApprovalHandle {
  /** Resolves once the requester revealed a nonce that matches its commitment. */
  match: Promise<AccessMatch>;
  /** Wakes the wait early, for a realtime hint that the request moved. */
  nudge(): void;
  cancel(): void;
}

/**
 * Claims a request with this CLI's challenge and waits for the requester's
 * reveal. The requester committed to its key, the account key and its nonce
 * before seeing the challenge, and the match code covers the request, both keys
 * and both nonces, so a broker that swapped any of them is refused at the reveal
 * or faces a one-in-a-million guess that the user's comparison catches.
 */
export function beginAccessApproval(args: {
  request: AccessRequest;
  device: Device;
  accountKey: AccountKey;
  call?: CortexCall;
  now?: () => number;
  pollMs?: number;
}): AccessApprovalHandle {
  const call = args.call ?? cortexCall;
  const now = args.now ?? Date.now;
  const pollMs = args.pollMs ?? REVEAL_POLL_MS;
  const challenge = generateAccessNonce();
  let cancelled = false;
  let wake: (() => void) | null = null;
  const sleep = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, pollMs);
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
    });

  const match = (async (): Promise<AccessMatch> => {
    await postCertifiedChallenge({
      requestId: args.request.requestId,
      challenge,
      device: args.device,
      accountKey: args.accountKey,
      call,
    });
    for (;;) {
      if (cancelled) throw new AccessApprovalError("approval cancelled");
      if (now() >= args.request.expiresAt) throw new AccessApprovalError("the request expired");
      const row = await fetchAccessRequest(args.request.requestId, call);
      if (row.status === "rejected") throw new AccessApprovalError("the request was declined");
      if (row.status === "approved")
        throw new AccessApprovalError("the request was already answered");
      if (row.status === "revealed" && row.reveal) {
        return matchFromReveal({
          request: args.request,
          row,
          challenge,
          accountKey: args.accountKey,
        });
      }
      await sleep();
    }
  })();
  match.catch(() => {});

  return {
    match,
    nudge: () => wake?.(),
    cancel: () => {
      cancelled = true;
      wake?.();
    },
  };
}

function matchFromReveal(args: {
  request: AccessRequest;
  row: AccessRequestRow;
  challenge: Bytes;
  accountKey: AccountKey;
}): AccessMatch {
  const failure = new AccessApprovalError("the requesting device's answer did not check out");
  let reveal: Bytes;
  let challengeOnRow: Bytes;
  try {
    reveal = b64uDecodeStrict(args.row.reveal ?? "", KEY_LEN);
    challengeOnRow = b64uDecodeStrict(args.row.challenge ?? "", KEY_LEN);
  } catch {
    throw failure;
  }
  const unchanged =
    args.row.device_id === args.request.deviceId &&
    args.row.device_pub === b64uEncode(args.request.devicePub) &&
    args.row.commitment === b64uEncode(args.request.commitment) &&
    constantTimeEqual(challengeOnRow, args.challenge);
  // The commitment covers the key captured before the challenge and the account
  // key this CLI holds, so a key swapped at either end fails here, not on screen.
  const committed = revealMatchesCommitment({
    devicePub: args.request.devicePub,
    accountPub: args.accountKey.pub,
    reveal,
    commitment: args.request.commitment,
  });
  if (!unchanged || !committed) throw failure;
  const transcript = accessTranscript({
    requestId: args.request.requestId,
    devicePub: args.request.devicePub,
    accountPub: args.accountKey.pub,
    challenge: args.challenge,
    reveal,
  });
  return {
    request: args.request,
    code: accessMatchCode(transcript),
    sealSalt: accessSealSalt(transcript),
  };
}

/** Releases the account key to the requester, sealed under the transcript both screens showed. */
export async function approveAccess(args: {
  match: AccessMatch;
  device: Device;
  accountKey: AccountKey;
  call?: CortexCall;
}): Promise<void> {
  const sealedKey = sealAccountKeyToDevice({
    accountKey: args.accountKey,
    recipientDeviceId: args.match.request.deviceId,
    recipientPub: args.match.request.devicePub,
    salt: args.match.sealSalt,
  });
  await postAccessApproval(
    { requestId: args.match.request.requestId, approverDeviceId: args.device.id, sealedKey },
    args.call ?? cortexCall,
  );
}

export async function rejectAccess(args: {
  requestId: string;
  device: Device;
  call?: CortexCall;
}): Promise<void> {
  await postAccessRejection(
    { requestId: args.requestId, deviceId: args.device.id },
    args.call ?? cortexCall,
  );
}

export interface PublishedAccountKey {
  keyId: string;
  pub: Bytes;
  signingPub: Bytes;
}

export type AccessRequestProgress =
  | { stage: "waiting"; requestId: string; expiresAt: number }
  | { stage: "compare"; requestId: string; expiresAt: number; code: string };

export interface AccessRequestHandle {
  result: Promise<AccountKey>;
  nudge(): void;
  cancel(): void;
}

/** Requests the account key after a pairing approval arrived without it. */
export function beginAccessRequest(args: {
  device: Device;
  published: PublishedAccountKey;
  onProgress: (progress: AccessRequestProgress) => void;
  call?: CortexCall;
  now?: () => number;
  pollMs?: number;
}): AccessRequestHandle {
  const call = args.call ?? cortexCall;
  const now = args.now ?? Date.now;
  const pollMs = args.pollMs ?? REVEAL_POLL_MS;
  const reveal = generateAccessNonce();
  const commitment = accessCommitment({
    devicePub: args.device.pub,
    accountPub: args.published.pub,
    reveal,
  });
  const devicePub = b64uEncode(args.device.pub);
  const commitmentB64 = b64uEncode(commitment);
  let cancelled = false;
  let wake: (() => void) | null = null;
  const sleep = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, pollMs);
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
    });

  const result = (async (): Promise<AccountKey> => {
    const created = await createAccessRequest(
      { deviceId: args.device.id, devicePub, commitment: commitmentB64 },
      call,
    );
    const expiresAt = Date.parse(created.expires_at);
    if (!Number.isFinite(expiresAt)) throw new AccessApprovalError("invalid approval expiry");
    args.onProgress({ stage: "waiting", requestId: created.request_id, expiresAt });

    let transcript: Bytes | null = null;
    for (;;) {
      if (cancelled) throw new AccessApprovalError("approval cancelled");
      if (now() >= expiresAt) throw new AccessApprovalError("the request expired");
      const row = await fetchAccessRequest(created.request_id, call);
      const unchanged =
        row.device_id === args.device.id &&
        row.device_pub === devicePub &&
        row.commitment === commitmentB64;
      if (!unchanged) throw new AccessApprovalError("the approval response did not check out");
      if (row.status === "rejected") throw new AccessApprovalError("the request was declined");

      if (transcript === null && row.status === "challenged") {
        let challenge: Bytes;
        try {
          challenge = b64uDecodeStrict(row.challenge ?? "", KEY_LEN);
        } catch {
          throw new AccessApprovalError("the approval response did not check out");
        }
        await postAccessReveal(
          { requestId: created.request_id, deviceId: args.device.id, reveal: b64uEncode(reveal) },
          call,
        );
        transcript = accessTranscript({
          requestId: created.request_id,
          devicePub: args.device.pub,
          accountPub: args.published.pub,
          challenge,
          reveal,
        });
        args.onProgress({
          stage: "compare",
          requestId: created.request_id,
          expiresAt,
          code: accessMatchCode(transcript),
        });
        continue;
      }

      if (transcript && row.status === "approved") {
        if (!row.sealed_key) throw new AccessApprovalError("the approved key is unavailable");
        let accountKey: AccountKey;
        try {
          accountKey = openAccountKeySealedToDevice({
            keyId: args.published.keyId,
            accountPub: args.published.pub,
            recipientDeviceId: args.device.id,
            recipientPriv: args.device.priv,
            salt: accessSealSalt(transcript),
            sealed: row.sealed_key,
          });
        } catch {
          throw new AccessApprovalError("the approved key did not check out");
        }
        if (!constantTimeEqual(accountSigningPublicKey(accountKey), args.published.signingPub)) {
          throw new AccessApprovalError("the approved key did not check out");
        }
        return accountKey;
      }
      if (transcript === null && (row.status === "revealed" || row.status === "approved")) {
        throw new AccessApprovalError("the approval response did not check out");
      }
      await sleep();
    }
  })();
  result.catch(() => {});
  return {
    result,
    nudge: () => wake?.(),
    cancel: () => {
      cancelled = true;
      wake?.();
    },
  };
}

/**
 * Calls `onChange` whenever the broker reports an access request appearing or
 * moving on the account's env room. The hint carries ids only; callers refetch.
 */
export async function watchAccessRequests(onChange: () => void): Promise<() => void> {
  const channel = await subscribeAccount(onChange);
  return () => channel?.close();
}

async function subscribeAccount(onChange: () => void): Promise<RealtimeChannel | null> {
  const userId = currentUserId();
  if (!userId) return null;
  const deviceId = ensureDevice().id;
  return subscribeChannel({
    topic: `user:${userId}:env`,
    accessToken: async () => {
      const auth = await loadFreshAuth();
      if (!auth || currentUserId() !== userId) throw new Error("not signed in");
      return auth.accessToken;
    },
    onBroadcast: (frame) => {
      if (currentUserId() !== userId || ensureDevice().id !== deviceId) return;
      if (handleAccountTrustBroadcast(frame, deviceId)) return;
      if (ACCESS_EVENTS.has(frame.event)) onChange();
    },
  });
}

/** Account trust stays live for the process, not for a panel or Remote toggle. */
export function watchAccountTrust(): () => void {
  let stopped = false;
  let binding: string | null = null;
  let generation = 0;
  let channel: RealtimeChannel | null = null;
  let pending = false;
  const check = (): void => {
    if (stopped) return;
    const userId = currentUserId();
    const nextBinding = userId ? `${userId}:${ensureDevice().id}` : null;
    if (binding !== nextBinding || (channel && !channel.connected)) {
      generation += 1;
      channel?.close();
      channel = null;
      pending = false;
      binding = nextBinding;
    }
    if (!binding || channel || pending) return;
    pending = true;
    const watchingGeneration = generation;
    void subscribeAccount(() => {})
      .then((subscribed) => {
        if (stopped || generation !== watchingGeneration) subscribed?.close();
        else channel = subscribed;
      })
      .catch(() => {})
      .finally(() => {
        if (generation === watchingGeneration) pending = false;
      });
  };
  const poll = setInterval(check, 1_000);
  poll.unref();
  check();
  return () => {
    stopped = true;
    generation += 1;
    clearInterval(poll);
    channel?.close();
  };
}
