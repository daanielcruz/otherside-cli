import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPeers, removeLocalPeerFile, savePeer } from "@/backend/app/peers.ts";
import {
  isRemoteSyncSuspended,
  resumeRemoteSync,
  setRemoteEnabled,
  suspendRemoteSync,
} from "@/backend/index.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { accountKeyOwners, saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { saveAccountSignIn } from "@/backend/shared/account-sign-in.ts";
import { clearAuth, clearRevokedAuth, currentUserId, saveAuth } from "@/backend/shared/auth.ts";
import { ensureSessionKey } from "@/backend/shared/session-crypto.ts";
import {
  notifyRemoteInvalidated,
  setRemoteSyncRetryAt,
  setRemoteSyncStatus,
} from "@/kernel/channels/remote-sync.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { RecoveryFlow } from "@/ui/panels/account/recovery-flow.ts";
import { SignOutFlow } from "@/ui/panels/account/sign-out-flow.ts";
import { createRemoteAccountPanel } from "@/ui/panels/account/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

const originalFetch = globalThis.fetch;
let home: string;
let isolatedEnv: IsolatedTestEnv | undefined;
let panel: StringViewPanel | undefined;
let requests: string[];
let publishedKey: Record<string, string> | null;
let holdLogout: Promise<void> | null;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "otherside-panel-actions-"));
  isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
  const claims = Buffer.from(JSON.stringify({ sub: "test-account" })).toString("base64url");
  saveAuth({
    accessToken: `header.${claims}.signature`,
    refreshToken: "test-refresh",
    expiresAt: Date.now() / 1000 + 3600,
  });
  requests = [];
  publishedKey = null;
  holdLogout = null;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/v1/auth/logout") && holdLogout) await holdLogout;
      const data = url.endsWith("/v1/account-key") ? { key: publishedKey } : [];
      return Response.json({ status: "success", data, request_id: "test-request" });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  globalThis.fetch = originalFetch;
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(home);
});

function key(name: string, sequence = ""): KeyEventData {
  return { name, sequence, ctrl: false, meta: false, shift: false } as KeyEventData;
}

function press(name: string, sequence = ""): void {
  panel!.handleKey(key(name, sequence));
}

function text(): string {
  return panel!.render(100).map(stripAnsi).join("\n");
}

function selectedLine(): string {
  return (
    panel!
      .render(100)
      .map(stripAnsi)
      .find((line) => line.includes("❯") && !line.includes("/")) ?? ""
  );
}

function mount(): void {
  panel!.mount?.({ requestRender() {} } as StringViewContext);
  text();
}

async function settle(rounds = 1): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function selectAction(label: string): void {
  for (let step = 0; step < 12 && !selectedLine().includes(label); step++) press("down");
  expect(selectedLine()).toContain(label);
}

function accountRequests(): string[] {
  return requests.filter((url) => !url.endsWith("/v1/account-key"));
}

test("residual multi-account trust offers full sign-out and allows sign-in afterwards", async () => {
  const auth = (sub: string) => ({
    accessToken: `header.${Buffer.from(JSON.stringify({ sub, email: `${sub}@example.test` })).toString("base64url")}.signature`,
    refreshToken: sub,
    expiresAt: Date.now() / 1000 + 3600,
  });
  const key = accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(7));
  saveAuth(auth("account-a"));
  saveAccountKey(key);
  saveAuth(auth("account-b"));
  saveAccountKey(key);
  await expect(saveAccountSignIn(auth("account-b"))).resolves.toBeUndefined();
  savePeer({
    deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
    userId: "account-a",
    label: "phone",
    kind: "app",
    pub: new Uint8Array(32),
    verifiedAt: new Date().toISOString(),
  });
  ensureSessionKey(crypto.randomUUID());
  clearRevokedAuth();
  await expect(saveAccountSignIn(auth("account-a"))).rejects.toThrow("Sign out of this machine");
  panel = createRemoteAccountPanel(() => {});
  mount();
  await settle();
  selectAction("Sign out of this machine");
  press("return");
  press("s", "S");
  await settle(10);
  expect(accountKeyOwners()).toEqual([]);
  expect(listPeers(null)).toEqual([]);
  expect(existsSync(join(home, "session_keys"))).toBe(false);
  await expect(saveAccountSignIn(auth("account-a"))).resolves.toBeUndefined();
});

test("a signed-out single-key owner can return but rejects and revokes another account", async () => {
  const auth = (sub: string) => ({
    accessToken: `header.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.signature`,
    refreshToken: sub,
    expiresAt: Date.now() / 1000 + 3600,
  });
  saveAuth(auth("account-a"));
  saveAccountKey(accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(7)));
  savePeer({
    deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
    userId: "legacy-account",
    label: "old phone",
    kind: "app",
    pub: new Uint8Array(32),
    verifiedAt: new Date().toISOString(),
  });
  clearRevokedAuth();
  let revoked = false;
  await expect(
    saveAccountSignIn(auth("account-b"), async () => {
      revoked = true;
    }),
  ).rejects.toThrow("Sign out of this machine");
  expect(revoked).toBe(true);
  await expect(saveAccountSignIn(auth("account-a"))).resolves.toBeUndefined();
});

test("sign-out requires S; repeated Enter cancels without revoking credentials", async () => {
  panel = createRemoteAccountPanel(() => {});
  // Rendering and key handling need no subscription side effects for this flow.
  text();
  selectAction("Sign out of this machine");
  press("return");
  expect(text()).toContain("S to sign out");
  expect(text()).toContain("Every otherside session on this machine signs out");
  press("return");
  expect(text()).not.toContain("S to sign out");
  expect(selectedLine()).not.toContain("Sign out");
  expect(currentUserId()).toBe("test-account");
  expect(accountRequests()).toHaveLength(0);
  selectAction("Sign out of this machine");
  press("return");
  press("s", "s");
  await settle(4);
  expect(currentUserId()).toBeNull();
  expect(requests.filter((url) => url.endsWith("/v1/auth/logout"))).toHaveLength(1);
});

const PUBLISHED_KEY = {
  key_id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  public_key: Buffer.alloc(32, 1).toString("base64url"),
  signing_public_key: Buffer.alloc(32, 2).toString("base64url"),
  created_at: new Date().toISOString(),
};

/** What the panel holds of a typed recovery code, read without reopening its view. */
function typedRecoveryCode(): string {
  return (panel as unknown as { recovery: RecoveryFlow }).recovery.typed;
}

async function typeRecoveryCode(): Promise<void> {
  publishedKey = PUBLISHED_KEY;
  panel = createRemoteAccountPanel(() => {});
  mount();
  await settle(3);
  selectAction("Use recovery code");
  press("return");
  press("a", "abcd-efgh");
  expect(text()).toContain("ABCD-EFGH");
  expect(typedRecoveryCode()).toBe("abcd-efgh");
}

test("leaving the recovery view with Esc forgets the typed code", async () => {
  await typeRecoveryCode();
  press("escape");
  expect(typedRecoveryCode()).toBe("");
  expect(requests.some((url) => url.includes("/v1/account-key/recovery"))).toBe(false);
});

test("a sign-out elsewhere that ends the recovery view forgets the typed code", async () => {
  await typeRecoveryCode();
  clearAuth();
  notifyRemoteInvalidated();
  expect(text()).not.toContain("Use recovery code ");
  expect(typedRecoveryCode()).toBe("");
});

test("closing the panel forgets the typed code", async () => {
  await typeRecoveryCode();
  panel!.unmount?.();
  expect(typedRecoveryCode()).toBe("");
});

test("Esc during a running sign-out keeps the sign-out view", async () => {
  let release!: () => void;
  holdLogout = new Promise<void>((resolve) => {
    release = resolve;
  });
  panel = createRemoteAccountPanel(() => {});
  text();
  selectAction("Sign out of this machine");
  press("return");
  press("s", "s");
  await settle(2);
  press("escape");
  press("return");
  expect(text()).toContain("Signing out…");
  release();
  await settle(4);
  expect(currentUserId()).toBeNull();
  expect(requests.filter((url) => url.endsWith("/v1/auth/logout"))).toHaveLength(1);
});

test("a failed sign-out stays on its view with the error, and S retries", async () => {
  let attempts = 0;
  const flow = new SignOutFlow(
    () => {},
    () => {
      throw new Error("must not report success");
    },
    () => {},
    async () => {
      attempts += 1;
      throw new Error("the account key file is read-only");
    },
  );
  const facts = { peers: [], accountLinked: true };
  flow.handleKey(key("s", "s"));
  await settle(2);
  const shown = flow.bodyLines(facts).map(stripAnsi).join("\n");
  expect(shown).toContain("Sign-out did not finish: the account key file is read-only");
  expect(flow.busy).toBe(false);
  flow.handleKey(key("s", "S"));
  await settle(2);
  expect(attempts).toBe(2);
});

test("remote resets the cursor when audience loss replaces auto-enable with sign-out", async () => {
  savePeer({
    deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
    userId: "test-account",
    label: "Test phone",
    kind: "app",
    pub: new Uint8Array(32),
    verifiedAt: new Date().toISOString(),
  });
  panel = createRemoteAccountPanel(() => {});
  mount();
  await settle();
  // Backend sync removes the fake peer; re-add it and let the panel observe it.
  savePeer({
    deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
    userId: "test-account",
    label: "Test phone",
    kind: "app",
    pub: new Uint8Array(32),
    verifiedAt: new Date().toISOString(),
  });
  notifyRemoteInvalidated();
  selectAction("Always active on startup");
  removeLocalPeerFile("7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c");
  notifyRemoteInvalidated();
  // The account publishes no key, so its creation heads the Remote section.
  expect(selectedLine()).toContain("Create account key");
  expect(currentUserId()).toBe("test-account");
  await settle();
});

test("remote mismatch offers explicit session rebind and authorizes the current account on Enter", async () => {
  const mismatchSessionId = crypto.randomUUID();
  saveAccountKey(accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(9)));
  setRemoteEnabled(true);
  const owners = join(home, "session_owners");
  mkdirSync(owners, { recursive: true });
  writeFileSync(
    join(owners, `${mismatchSessionId}.json`),
    JSON.stringify({ user_id: "other-account" }),
  );
  suspendRemoteSync("session_owner_mismatch", mismatchSessionId);
  try {
    panel = createRemoteAccountPanel(() => {});
    mount();
    expect(selectedLine()).toContain("Sync this session with this account");
    press("return");
    expect(isRemoteSyncSuspended()).toBe(false);
    expect(
      JSON.parse(readFileSync(join(owners, `${mismatchSessionId}.json`), "utf8")).user_id,
    ).toBe("test-account");
    expect(text()).toContain("Session authorized for this account");
  } finally {
    resumeRemoteSync();
    setRemoteEnabled(false);
  }
});

test("remote panel renders retrying countdown while waiting and connecting while attempting", () => {
  saveAccountKey(accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(9)));
  setRemoteEnabled(true);
  setRemoteSyncStatus("connecting");
  setRemoteSyncRetryAt(Date.now() + 8_000);
  try {
    panel = createRemoteAccountPanel(() => {});
    mount();
    expect(text()).toMatch(/Remote\s+retrying in [78]s/);

    setRemoteSyncRetryAt(null);
    expect(text()).toMatch(/Remote\s+connecting\.\.\./);
  } finally {
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    setRemoteEnabled(false);
  }
});
