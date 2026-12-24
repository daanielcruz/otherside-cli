import type {
  AccountKeyProofPurpose,
  DeviceSeal,
  SecretSeal,
} from "@/backend/shared/account-key.ts";
import { withAccessToken } from "@/backend/shared/api.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import { cortexFetch } from "@/backend/shared/cortex.ts";

/** One authenticated call to the broker; tests substitute their own. */
export type CortexCall = <T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  idempotencyKey?: string,
) => Promise<T>;

function callAs(userId: string | null): CortexCall {
  return <T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> =>
    withAccessToken(
      (accessToken) =>
        cortexFetch<T>(path, {
          method,
          token: accessToken,
          ...(body !== undefined ? { body } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          client: "cli",
        }),
      undefined,
      userId,
    );
}

/** One broker call with whatever account is signed in when it is sent. */
export const cortexCall: CortexCall = <T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> => callAs(currentUserId())<T>(method, path, body, idempotencyKey);

/**
 * Broker calls sent only with `userId`'s credential, so every answer is that
 * account's; once another account is signed in, nothing is sent.
 */
export function accountCortexCall(userId: string): CortexCall {
  return callAs(userId);
}

export interface AccountKeyRow {
  key_id: string;
  public_key: string;
  signing_public_key: string;
  created_at: string;
}

export interface AccountKeyChallengeRow {
  challenge_id: string;
  challenge: string;
  key_id: string;
  purpose: AccountKeyProofPurpose;
  expires_at: string;
}

export type AccountKeyAuthorityType = "account_key" | "recovery_code" | "creation_session";

export interface AccountKeyProofPayload {
  challengeId: string;
  signature: string;
}

export interface AccountKeyAuthorityProofPayload extends AccountKeyProofPayload {
  type: AccountKeyAuthorityType;
}

export interface AccountKeyMaterialPayload {
  keyId: string;
  publicKey: string;
  signingPublicKey: string;
  recoverySeal: SecretSeal;
  recoveryPublicKey: string;
}

function keyMaterialBody(input: AccountKeyMaterialPayload) {
  return {
    key_id: input.keyId,
    public_key: input.publicKey,
    signing_public_key: input.signingPublicKey,
    recovery_seal: input.recoverySeal,
    recovery_public_key: input.recoveryPublicKey,
  };
}

function proofBody(proof: AccountKeyProofPayload) {
  return { challenge_id: proof.challengeId, signature: proof.signature };
}

export function createAccountKeyChallenge(
  input: { keyId: string; purpose: AccountKeyProofPurpose; idempotencyKey: string },
  call: CortexCall = cortexCall,
): Promise<AccountKeyChallengeRow> {
  return call(
    "POST",
    "/v1/account-key/challenges",
    { key_id: input.keyId, purpose: input.purpose },
    input.idempotencyKey,
  );
}

/** Publishes the account's first key; the broker refuses it once any key exists. */
export function createAccountKeyRoot(
  input: AccountKeyMaterialPayload & {
    currentDeviceId: string;
    proof: AccountKeyProofPayload;
    idempotencyKey: string;
  },
  call: CortexCall = cortexCall,
): Promise<AccountKeyRow> {
  return call(
    "POST",
    "/v1/account-key",
    {
      ...keyMaterialBody(input),
      current_device_id: input.currentDeviceId,
      proof: proofBody(input.proof),
    },
    input.idempotencyKey,
  );
}

export function replaceAccountKeyRoot(
  input: AccountKeyMaterialPayload & {
    currentDeviceId: string;
    authorityProof: AccountKeyAuthorityProofPayload;
    possessionSignature: string;
    idempotencyKey: string;
  },
  call: CortexCall = cortexCall,
): Promise<AccountKeyRow & { devices_revoked: number }> {
  return call(
    "PUT",
    "/v1/account-key",
    {
      ...keyMaterialBody(input),
      current_device_id: input.currentDeviceId,
      authority_proof: { type: input.authorityProof.type, ...proofBody(input.authorityProof) },
      possession_signature: input.possessionSignature,
    },
    input.idempotencyKey,
  );
}

export function resetAccountKeyRoot(
  input: AccountKeyMaterialPayload & {
    currentDeviceId: string;
    proof: AccountKeyProofPayload;
    acknowledgeDataLoss: "ERASE_UNREADABLE_DATA";
    idempotencyKey: string;
  },
  call: CortexCall = cortexCall,
): Promise<AccountKeyRow & { devices_revoked: number }> {
  return call(
    "POST",
    "/v1/account-key/reset",
    {
      ...keyMaterialBody(input),
      current_device_id: input.currentDeviceId,
      proof: proofBody(input.proof),
      acknowledge_data_loss: input.acknowledgeDataLoss,
    },
    input.idempotencyKey,
  );
}

export interface RecoveryCopyRow {
  key_id: string;
  public_key: string;
  recovery_seal: SecretSeal;
  recovery_confirmed: boolean;
}

export function fetchRecoveryCopy(call: CortexCall = cortexCall): Promise<RecoveryCopyRow> {
  return call("GET", "/v1/account-key/recovery");
}

export function replaceRecoveryCopy(
  input: {
    keyId: string;
    currentDeviceId: string;
    recoverySeal: SecretSeal;
    recoveryPublicKey: string;
    proof: AccountKeyAuthorityProofPayload;
    idempotencyKey: string;
  },
  call: CortexCall = cortexCall,
): Promise<{ key_id: string; updated_at: string }> {
  return call(
    "PUT",
    "/v1/account-key/recovery",
    {
      key_id: input.keyId,
      current_device_id: input.currentDeviceId,
      recovery_seal: input.recoverySeal,
      recovery_public_key: input.recoveryPublicKey,
      proof: { type: input.proof.type, ...proofBody(input.proof) },
    },
    input.idempotencyKey,
  );
}

export function confirmRecoveryCopy(
  input: {
    keyId: string;
    currentDeviceId: string;
    proof: AccountKeyAuthorityProofPayload;
    idempotencyKey: string;
  },
  call: CortexCall = cortexCall,
): Promise<{ key_id: string; confirmed_at: string }> {
  return call(
    "POST",
    "/v1/account-key/recovery/confirm",
    {
      key_id: input.keyId,
      current_device_id: input.currentDeviceId,
      proof: { type: input.proof.type, ...proofBody(input.proof) },
    },
    input.idempotencyKey,
  );
}

export interface EnvironmentRow {
  id: string;
  kind: string;
  device_label: string;
  device_pub: string | null;
  certificate: string | null;
  certificate_key_id: string | null;
}

export type AccessRequestStatus = "pending" | "challenged" | "revealed" | "approved" | "rejected";

export interface AccessRequestRow {
  request_id: string;
  device_id: string;
  device_label: string;
  kind: string;
  device_pub: string;
  commitment: string;
  challenge: string | null;
  approver_device_id: string | null;
  reveal: string | null;
  sealed_key?: DeviceSeal | null;
  status: AccessRequestStatus;
  created_at: string;
  expires_at: string;
}

export async function fetchAccountKey(
  call: CortexCall = cortexCall,
): Promise<AccountKeyRow | null> {
  const data = await call<{ key?: AccountKeyRow | null } | null>("GET", "/v1/account-key");
  // Only an explicit null means "no key": a missing answer must never offer a first key.
  if (typeof data !== "object" || data === null || !("key" in data) || data.key === undefined) {
    throw new Error("the broker returned no account-key answer");
  }
  if (data.key !== null && (typeof data.key !== "object" || typeof data.key.key_id !== "string")) {
    throw new Error("the broker returned an invalid account key");
  }
  return data.key;
}

export function fetchEnvironments(call: CortexCall = cortexCall): Promise<EnvironmentRow[]> {
  return call<EnvironmentRow[]>("GET", "/v1/environments");
}

export function putDeviceCertificate(
  input: { environmentId: string; devicePub: string; certificate: string; keyId: string },
  call: CortexCall = cortexCall,
): Promise<unknown> {
  return call("PUT", `/v1/environments/${input.environmentId}/certificate`, {
    device_pub: input.devicePub,
    certificate: input.certificate,
    key_id: input.keyId,
  });
}

export function createAccessRequest(
  input: { deviceId: string; devicePub: string; commitment: string },
  call: CortexCall = cortexCall,
): Promise<{ request_id: string; expires_at: string }> {
  return call("POST", "/v1/account-key/requests", {
    device_id: input.deviceId,
    device_pub: input.devicePub,
    commitment: input.commitment,
  });
}

export function fetchAccessRequests(call: CortexCall = cortexCall): Promise<AccessRequestRow[]> {
  return call<AccessRequestRow[]>("GET", "/v1/account-key/requests");
}

export function fetchAccessRequest(
  requestId: string,
  call: CortexCall = cortexCall,
): Promise<AccessRequestRow> {
  return call<AccessRequestRow>("GET", `/v1/account-key/requests/${requestId}`);
}

export function postAccessChallenge(
  input: { requestId: string; approverDeviceId: string; challenge: string },
  call: CortexCall = cortexCall,
): Promise<unknown> {
  return call("POST", `/v1/account-key/requests/${input.requestId}/challenge`, {
    approver_device_id: input.approverDeviceId,
    challenge: input.challenge,
  });
}

export function postAccessReveal(
  input: { requestId: string; deviceId: string; reveal: string },
  call: CortexCall = cortexCall,
): Promise<unknown> {
  return call("POST", `/v1/account-key/requests/${input.requestId}/reveal`, {
    device_id: input.deviceId,
    reveal: input.reveal,
  });
}

export function postAccessApproval(
  input: { requestId: string; approverDeviceId: string; sealedKey: DeviceSeal },
  call: CortexCall = cortexCall,
): Promise<unknown> {
  return call("POST", `/v1/account-key/requests/${input.requestId}/approve`, {
    approver_device_id: input.approverDeviceId,
    sealed_key: input.sealedKey,
  });
}

export function postAccessRejection(
  input: { requestId: string; deviceId: string },
  call: CortexCall = cortexCall,
): Promise<unknown> {
  return call("POST", `/v1/account-key/requests/${input.requestId}/reject`, {
    device_id: input.deviceId,
  });
}
