import { describe, expect, test } from "bun:test";
import {
  type AccessRequest,
  approveAccess,
  beginAccessApproval,
  listOpenAccessRequests,
} from "@/backend/app/account-access.ts";
import {
  accessCommitment,
  accessMatchCode,
  accessSealSalt,
  accessTranscript,
  accountKeyFromPrivate,
  type DeviceSeal,
  openAccountKeySealedToDevice,
} from "@/backend/shared/account-key.ts";
import type {
  AccessRequestRow,
  CortexCall,
  EnvironmentRow,
} from "@/backend/shared/account-key-api.ts";
import { RemoteApiError } from "@/backend/shared/api.ts";
import type { Device } from "@/backend/shared/device.ts";
import { b64uDecode, b64uEncode, generateDeviceKeyPair } from "@/backend/shared/e2ee.ts";

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const REQUEST_ID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
const REQUESTER_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const APPROVER_ID = "6e2a1b0c-9d8e-4765-8a4b-3c2d1e0f9a8b";

const accountKey = accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7));
const approver: Device = {
  id: APPROVER_ID,
  name: "test-cli",
  ...generateDeviceKeyPair(),
  createdAt: "2026-01-01T00:00:00.000Z",
};

function pendingRow(overrides: Partial<AccessRequestRow> = {}): AccessRequestRow {
  return {
    request_id: REQUEST_ID,
    device_id: REQUESTER_ID,
    device_label: "Test phone",
    kind: "app",
    device_pub: "",
    commitment: "",
    challenge: null,
    approver_device_id: null,
    reveal: null,
    status: "pending",
    created_at: "2026-01-01T00:00:00.000Z",
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

/**
 * A broker relaying one request between a requester and this CLI. `tamper`
 * lets a test play a broker that rewrites the row the approver reads back;
 * `presentedPub` one that shows the approver another key than the requester's;
 * `fetchedAccountPub` one that handed the requester another account key;
 * `refusedChallenges` one that answers that many challenges `forbidden`;
 * `certificateRefused` one that refuses the approver's certificate.
 */
function relay(
  args: {
    tamper?: (row: AccessRequestRow) => AccessRequestRow;
    presentedPub?: Uint8Array;
    fetchedAccountPub?: Uint8Array;
    refusedChallenges?: number;
    certificateRefused?: boolean;
  } = {},
) {
  const requester = generateDeviceKeyPair();
  const reveal = crypto.getRandomValues(new Uint8Array(32));
  const commitment = accessCommitment({
    devicePub: requester.pub,
    accountPub: args.fetchedAccountPub ?? accountKey.pub,
    reveal,
  });
  let row = pendingRow({
    device_pub: b64uEncode(args.presentedPub ?? requester.pub),
    commitment: b64uEncode(commitment),
  });
  let sealed: DeviceSeal | null = null;
  let refusedChallenges = args.refusedChallenges ?? 0;
  const calls: string[] = [];
  const approverRow: EnvironmentRow = {
    id: APPROVER_ID,
    kind: "cli",
    device_label: "test-cli",
    device_pub: null,
    certificate: null,
    certificate_key_id: null,
  };
  const call = (async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/v1/environments") return [approverRow] as T;
    if (method === "PUT" && path === `/v1/environments/${APPROVER_ID}/certificate`) {
      if (args.certificateRefused) throw new RemoteApiError("forbidden", "refused", "");
      return {} as T;
    }
    if (method === "GET" && path === "/v1/account-key/requests") return [row] as T;
    if (method === "GET" && path === `/v1/account-key/requests/${REQUEST_ID}`) {
      return (args.tamper ? args.tamper(row) : row) as T;
    }
    if (path.endsWith("/challenge")) {
      if (refusedChallenges > 0) {
        refusedChallenges -= 1;
        throw new RemoteApiError("forbidden", "approver is not certified", "");
      }
      const { challenge } = body as { challenge: string };
      // The requester answers the challenge with its reveal at once.
      row = { ...row, status: "revealed", challenge, reveal: b64uEncode(reveal) };
      return {} as T;
    }
    if (path.endsWith("/approve")) {
      sealed = (body as { sealed_key: DeviceSeal }).sealed_key;
      return {} as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  }) as CortexCall;
  return {
    call,
    calls,
    requester,
    reveal,
    challenge: () => b64uDecode(row.challenge ?? ""),
    sealed: () => sealed,
  };
}

async function onlyRequest(call: CortexCall): Promise<AccessRequest> {
  const [request] = await listOpenAccessRequests(approver, call);
  if (!request) throw new Error("no request listed");
  return request;
}

describe("approving a new device from the CLI", () => {
  test("both screens derive the same code and the requester opens the sealed key", async () => {
    const broker = relay();
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    const match = await handle.match;

    const requesterTranscript = accessTranscript({
      requestId: REQUEST_ID,
      devicePub: broker.requester.pub,
      accountPub: accountKey.pub,
      challenge: broker.challenge(),
      reveal: broker.reveal,
    });
    expect(match.code).toBe(accessMatchCode(requesterTranscript));

    await approveAccess({ match, device: approver, accountKey, call: broker.call });
    const sealed = broker.sealed();
    if (!sealed) throw new Error("nothing was sealed");
    const opened = openAccountKeySealedToDevice({
      keyId: KEY_ID,
      accountPub: accountKey.pub,
      recipientDeviceId: REQUESTER_ID,
      recipientPriv: broker.requester.priv,
      salt: accessSealSalt(requesterTranscript),
      sealed,
    });
    expect(opened.priv).toEqual(accountKey.priv);
  });

  test("certifies the approver before it posts the challenge", async () => {
    const broker = relay();
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await handle.match;

    const certified = broker.calls.indexOf(`PUT /v1/environments/${APPROVER_ID}/certificate`);
    const challenged = broker.calls.indexOf(
      `POST /v1/account-key/requests/${REQUEST_ID}/challenge`,
    );
    expect(certified).toBeGreaterThanOrEqual(0);
    expect(certified).toBeLessThan(challenged);
  });

  test("certifies again and retries once when the challenge is refused", async () => {
    const broker = relay({ refusedChallenges: 1 });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await handle.match;

    expect(broker.calls.filter((entry) => entry.endsWith("/challenge"))).toHaveLength(2);
    expect(broker.calls.filter((entry) => entry.endsWith("/certificate"))).toHaveLength(2);
  });

  test("explains the missing certificate when the retried challenge is refused too", async () => {
    const broker = relay({ refusedChallenges: 2 });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });

    await expect(handle.match).rejects.toThrow("cannot approve devices");
    expect(broker.calls.filter((entry) => entry.endsWith("/challenge"))).toHaveLength(2);
  });

  test("explains the missing certificate and sends no challenge when certification fails", async () => {
    const broker = relay({ certificateRefused: true });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });

    await expect(handle.match).rejects.toThrow("cannot approve devices");
    expect(broker.calls.some((entry) => entry.endsWith("/challenge"))).toBe(false);
  });

  test("refuses a reveal that does not match the commitment", async () => {
    const broker = relay({
      tamper: (row) => ({ ...row, reveal: b64uEncode(new Uint8Array(32).fill(1)) }),
    });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("did not check out");
  });

  test("refuses a requester key the broker swaps after the challenge", async () => {
    const swapped = generateDeviceKeyPair();
    const broker = relay({
      tamper: (row) => ({ ...row, device_pub: b64uEncode(swapped.pub) }),
    });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("did not check out");
  });

  test("refuses a key the broker presented in place of the requester's from the start", async () => {
    const broker = relay({ presentedPub: generateDeviceKeyPair().pub });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("did not check out");
    expect(broker.sealed()).toBeNull();
  });

  test("refuses a requester that was handed another account key", async () => {
    const broker = relay({ fetchedAccountPub: generateDeviceKeyPair().pub });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("did not check out");
  });

  test("refuses a challenge the broker rewrote on the way back", async () => {
    const broker = relay({
      tamper: (row) => ({ ...row, challenge: b64uEncode(new Uint8Array(32).fill(2)) }),
    });
    const request = await onlyRequest(broker.call);
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: broker.call,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("did not check out");
  });

  test("lists only open requests from other devices, with a printable label", async () => {
    const requester = generateDeviceKeyPair();
    const commitment = b64uEncode(
      accessCommitment({
        devicePub: requester.pub,
        accountPub: accountKey.pub,
        reveal: new Uint8Array(32).fill(3),
      }),
    );
    const devicePub = b64uEncode(requester.pub);
    const rows = [
      pendingRow({ device_pub: devicePub, commitment, device_label: "Phone\u001b[31m red\u0007" }),
      pendingRow({ device_pub: devicePub, commitment, device_id: APPROVER_ID }),
      pendingRow({ device_pub: devicePub, commitment, status: "challenged" }),
      pendingRow({ device_pub: "not-a-key", commitment }),
      pendingRow({ device_pub: devicePub, commitment, request_id: "../../v1/account" }),
    ];
    const call = (async <T>() => rows as T) as CortexCall;
    const listed = await listOpenAccessRequests(approver, call);
    expect(listed.map((request) => request.label)).toEqual(["Phone[31m red"]);
  });

  test("stops waiting once the request expires", async () => {
    const broker = relay();
    const request = { ...(await onlyRequest(broker.call)), expiresAt: 0 };
    const handle = beginAccessApproval({
      request,
      device: approver,
      accountKey,
      call: (async <T>(method: string, path: string): Promise<T> => {
        if (path.endsWith("/challenge")) return {} as T;
        return broker.call<T>(method as "GET", path);
      }) as CortexCall,
      pollMs: 1,
    });
    await expect(handle.match).rejects.toThrow("expired");
  });
});
