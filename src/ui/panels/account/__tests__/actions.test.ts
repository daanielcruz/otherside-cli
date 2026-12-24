import { describe, expect, test } from "bun:test";
import {
  type AccountActionInput,
  type AccountSnapshot,
  accountActions,
  remoteLabel,
} from "@/ui/panels/account/data.ts";
import { Color } from "@/ui/theme/theme.ts";

const signedIn: AccountActionInput = {
  signedIn: true,
  scope: "full",
  accountLinked: false,
  recoveryUnconfirmed: false,
  accountHasKey: null,
  hasAudience: false,
};

describe("account panel action matrix", () => {
  test("a signed-out CLI pairs first, then offers sign-in", () => {
    expect(accountActions({ ...signedIn, signedIn: false, scope: null })).toEqual([
      "pair",
      "login",
    ]);
  });

  test("a CLI holding the key sees Remote, approval, pairing, then the one sign-out", () => {
    expect(accountActions({ ...signedIn, accountLinked: true, hasAudience: true })).toEqual([
      "remoteSession",
      "autoEnable",
      "approve",
      "pair",
      "signOut",
    ]);
  });

  test("a full sign-in without the key links by approval or recovery code", () => {
    expect(accountActions({ ...signedIn, accountHasKey: true })).toEqual([
      "link",
      "recover",
      "pair",
      "signOut",
    ]);
  });

  test("a device-scope credential is never offered the recovery code", () => {
    const actions = accountActions({ ...signedIn, scope: "device", accountHasKey: true });
    expect(actions).toContain("link");
    expect(actions).not.toContain("recover");
  });

  test("linking waits until the broker says the account has a key", () => {
    expect(accountActions(signedIn)).not.toContain("link");
    expect(accountActions({ ...signedIn, accountHasKey: false })).not.toContain("link");
  });

  test("creating the key is offered only to a full sign-in whose account has no key", () => {
    expect(accountActions({ ...signedIn, accountHasKey: false })).toEqual([
      "createKey",
      "pair",
      "signOut",
    ]);
    expect(accountActions(signedIn)).not.toContain("createKey");
    expect(accountActions({ ...signedIn, accountHasKey: true })).not.toContain("createKey");
    expect(accountActions({ ...signedIn, scope: "device", accountHasKey: false })).not.toContain(
      "createKey",
    );
    expect(
      accountActions({ ...signedIn, accountLinked: true, accountHasKey: false }),
    ).not.toContain("createKey");
  });

  test("a key created here with an unconfirmed recovery code offers a new code first", () => {
    const actions = accountActions({ ...signedIn, accountLinked: true, recoveryUnconfirmed: true });
    expect(actions[0]).toBe("newRecoveryCode");
    expect(accountActions({ ...signedIn, accountLinked: true })).not.toContain("newRecoveryCode");
    expect(
      accountActions({
        ...signedIn,
        scope: "device",
        accountLinked: true,
        recoveryUnconfirmed: true,
      }),
    ).not.toContain("newRecoveryCode");
  });

  test("a pinned device without the account key still controls Remote", () => {
    expect(accountActions({ ...signedIn, hasAudience: true })).toEqual([
      "remoteSession",
      "autoEnable",
      "pair",
      "signOut",
    ]);
    expect(accountActions({ ...signedIn, hasAudience: true })).not.toContain("approve");
  });

  test("a session owner mismatch offers rebindSession first", () => {
    const actions = accountActions({
      ...signedIn,
      accountLinked: true,
      hasAudience: true,
      sessionOwnerMismatch: true,
    });
    expect(actions).toEqual([
      "rebindSession",
      "remoteSession",
      "autoEnable",
      "approve",
      "pair",
      "signOut",
    ]);
    expect(accountActions({ ...signedIn, sessionOwnerMismatch: true })).not.toContain(
      "rebindSession",
    );
  });
});

describe("remoteLabel", () => {
  const baseSnapshot: AccountSnapshot = {
    remoteEnabled: true,
    autoEnable: false,
    deviceName: "dev-machine",
    peers: [],
    accountLinked: true,
    recoveryUnconfirmed: false,
    hasAudience: true,
    syncStatus: "disconnected",
    bootstrapFailure: null,
    mismatchSessionId: null,
    revocationNotice: null,
  };

  test("explains a session owner mismatch instead of flashing disconnected", () => {
    expect(remoteLabel({ ...baseSnapshot, bootstrapFailure: "session_owner_mismatch" })).toEqual({
      label: "session belongs to another account",
      color: Color.warning,
    });
  });

  test("says a session was removed from the account instead of only disconnected", () => {
    expect(remoteLabel({ ...baseSnapshot, bootstrapFailure: "session_deleted" })).toEqual({
      label: "session was removed from the account",
      color: Color.warning,
    });
  });

  test("shows retrying countdown in connecting colour while waiting to retry, and connecting while attempting", () => {
    const now = 100_000;
    expect(
      remoteLabel({ ...baseSnapshot, syncStatus: "connecting", retryAtMs: now + 8_000 }, now),
    ).toEqual({
      label: "retrying in 8s",
      color: Color.warning,
    });
    expect(
      remoteLabel({ ...baseSnapshot, syncStatus: "connecting", retryAtMs: now + 7_100 }, now),
    ).toEqual({
      label: "retrying in 8s",
      color: Color.warning,
    });
    expect(
      remoteLabel({ ...baseSnapshot, syncStatus: "connecting", retryAtMs: null }, now),
    ).toEqual({
      label: "connecting...",
      color: Color.warning,
    });
    expect(remoteLabel({ ...baseSnapshot, syncStatus: "connecting", retryAtMs: now }, now)).toEqual(
      {
        label: "connecting...",
        color: Color.warning,
      },
    );
  });

  test("shows disconnected for other bootstrap failures or none", () => {
    expect(remoteLabel(baseSnapshot)).toEqual({ label: "disconnected", color: Color.muted });
    expect(remoteLabel({ ...baseSnapshot, bootstrapFailure: "missing_user_id" })).toEqual({
      label: "disconnected",
      color: Color.muted,
    });
  });
});
