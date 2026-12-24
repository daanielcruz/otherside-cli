import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountKeyBroker,
  BrokerRefusal,
  filesHolding,
  recoveryCodeSpellings,
  seedLegacyPendingFile,
} from "@/backend/app/__tests__/account-key-broker.ts";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { hasUnconfirmedRecoveryCode, loadAccountKey } from "@/backend/shared/account-key-store.ts";
import {
  loadAccountRootCandidate,
  loadOrCreateAccountRootCandidate,
} from "@/backend/shared/account-root-candidate-store.ts";
import { saveAuth } from "@/backend/shared/auth.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

// A stored key starts the approval watch; its socket must never reach a real broker.
const fakeSocketIo = await installFakeSocketIo();
const { createRemoteAccountPanel } = await import("@/ui/panels/account/string-view.ts");

afterAll(() => {
  fakeSocketIo.restore();
});

const USER_ID = "2b7e1c4a-5d3f-4e6a-9b8c-0d1e2f3a4b5c";
const OTHER_USER_ID = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const CODE_PATTERN = /[0-9A-Z]{4}(?:-[0-9A-Z]{4}){5}/;
const originalRemoteHome = process.env.OTHERSIDE_REMOTE_HOME;
const originalFetch = globalThis.fetch;
let home: string;
let broker: AccountKeyBroker;
/** One broker double per account; a request reaches the one its credential names. */
let brokers: Map<string, AccountKeyBroker>;
/** Holds an account's key reads until the test releases them. */
let heldKeyReads: Map<string, Promise<void>>;
let panel: StringViewPanel | undefined;

function signInAs(userId: string): void {
  const claims = Buffer.from(JSON.stringify({ sub: userId, scp: "full" })).toString("base64url");
  saveAuth({
    accessToken: `header.${claims}.signature`,
    refreshToken: "refresh-placeholder",
    expiresAt: Date.now() / 1000 + 3600,
  });
}

function brokerFor(userId: string): AccountKeyBroker {
  const existing = brokers.get(userId);
  if (existing) return existing;
  const created = new AccountKeyBroker(userId);
  brokers.set(userId, created);
  return created;
}

function credentialUser(headers: Headers): string {
  const token = headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
  const claims = token.split(".")[1] ?? "";
  return (JSON.parse(Buffer.from(claims, "base64url").toString() || "{}") as { sub: string }).sub;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "otherside-key-creation-"));
  process.env.OTHERSIDE_REMOTE_HOME = home;
  signInAs(USER_ID);
  brokers = new Map();
  heldKeyReads = new Map();
  broker = brokerFor(USER_ID);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const account = credentialUser(headers);
      const read = (init?.method ?? "GET") === "GET";
      if (read && url.pathname === "/v1/account-key") await heldKeyReads.get(account);
      try {
        const method = init?.method ?? "GET";
        const data = url.pathname.startsWith("/v1/account-key")
          ? brokerFor(account).handle(
              method,
              url.pathname,
              body,
              headers.get("Idempotency-Key") ?? undefined,
            )
          : method === "POST"
            ? {}
            : [];
        return Response.json({ status: "success", data, request_id: "test-request" });
      } catch (err) {
        const code = err instanceof BrokerRefusal ? err.code : "internal";
        return Response.json(
          { status: "error", error_code: code, message: String(err), request_id: "test-request" },
          { status: code === "conflict" ? 409 : 400 },
        );
      }
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  globalThis.fetch = originalFetch;
  if (originalRemoteHome === undefined) delete process.env.OTHERSIDE_REMOTE_HOME;
  else process.env.OTHERSIDE_REMOTE_HOME = originalRemoteHome;
  removeScratch(home);
});

function press(name: string, sequence = ""): void {
  panel!.handleKey({ name, sequence, ctrl: false, meta: false, shift: false } as KeyEventData);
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

function selectAction(label: string): void {
  for (let step = 0; step < 12 && !selectedLine().includes(label); step++) press("down");
  expect(selectedLine()).toContain(label);
}

async function settle(rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function openPanel(): Promise<void> {
  panel = createRemoteAccountPanel(() => {});
  panel.mount?.({ requestRender() {} } as StringViewContext);
  await settle();
}

function shownCode(): string {
  const code = CODE_PATTERN.exec(text())?.[0];
  if (!code) throw new Error(`no recovery code on screen:\n${text()}`);
  return code;
}

async function createKey(): Promise<string> {
  await openPanel();
  selectAction("Create account key…");
  press("return");
  expect(text()).toContain("Create this account's key on this CLI?");
  press("return");
  await settle();
  return shownCode();
}

test("creation is offered only while the broker reports the account has no key", async () => {
  broker.publishOther(accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(3)));
  await openPanel();
  expect(text()).not.toContain("Create account key");
  expect(text()).toContain("Link by approval from a trusted device");
  panel!.unmount?.();

  broker.root = null;
  await openPanel();
  expect(text()).toContain("Create account key…");
  expect(text()).not.toContain("Link by approval from a trusted device");
});

test("cancelling the offer creates nothing", async () => {
  await openPanel();
  selectAction("Create account key…");
  press("return");
  press("escape");
  await settle();
  expect(broker.count("POST", "/v1/account-key/challenges")).toBe(0);
  expect(broker.root).toBeNull();
  expect(loadAccountKey()).toBeNull();
  expect(text()).toContain("Create account key…");
});

test("the code is shown once, confirmed with S, and never written to disk", async () => {
  const code = await createKey();
  expect(broker.openWithCode(code).keyId).toBe(loadAccountKey()!.keyId);
  expect(text()).toContain("S once you saved it");
  // Enter must not count as having saved it.
  press("return");
  await settle();
  expect(broker.root?.recoveryConfirmed).toBe(false);
  press("s", "S");
  await settle();
  expect(broker.root?.recoveryConfirmed).toBe(true);
  expect(hasUnconfirmedRecoveryCode()).toBe(false);
  expect(text()).toContain("Recovery code confirmed");
  expect(text()).not.toContain(code);
  expect(text()).toContain("linked to the account");
  panel!.unmount?.();
  panel = undefined;
  expect(filesHolding(home, recoveryCodeSpellings(code))).toEqual([]);
});

test("leaving the code unconfirmed forgets it and offers a new code, never the old one", async () => {
  const first = await createKey();
  press("escape");
  await settle();
  expect(text()).not.toContain(first);
  expect(text()).toContain("Recovery code");
  expect(text()).toContain("never confirmed");
  selectAction("Show a new recovery code…");
  press("return");
  expect(text()).toContain("any earlier code stops working");
  expect(text()).not.toContain(first);
  press("return");
  await settle();
  const second = shownCode();
  expect(second).not.toBe(first);
  expect(() => broker.openWithCode(first)).toThrow();
  expect(broker.openWithCode(second).keyId).toBe(loadAccountKey()!.keyId);
  press("s", "s");
  await settle();
  expect(broker.root?.recoveryConfirmed).toBe(true);
  expect(text()).not.toContain("Show a new recovery code");
  expect(filesHolding(home, [first, second].flatMap(recoveryCodeSpellings))).toEqual([]);
});

test("a key another device created first stores nothing and leads to linking", async () => {
  const other = accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(5));
  broker.beforeWrite = () => broker.publishOther(other);
  await openPanel();
  selectAction("Create account key…");
  press("return");
  press("return");
  await settle();
  expect(text()).toContain("Another device created this account's key first.");
  expect(text()).toContain("Nothing was stored on this CLI.");
  expect(loadAccountKey()).toBeNull();
  expect(broker.root?.row.key_id).toBe(other.keyId);
  press("return");
  await settle();
  expect(text()).toContain("Link this CLI");
  expect(broker.count("POST", "/v1/account-key/requests")).toBe(1);
});

test("leaving while the key is being created is refused until the broker answers", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/v1/account-key" && init?.method === "POST") {
        await held;
      }
      return realFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  await openPanel();
  selectAction("Create account key…");
  press("return");
  press("return");
  await settle();
  press("escape");
  expect(text()).toContain("Creating the account key…");
  release();
  await settle();
  expect(shownCode()).toMatch(CODE_PATTERN);
});

test("an answer read for one account never discards another account's pending key", async () => {
  // This account's creation was published but its answer was lost: the pending
  // file holds the only copy of the key the broker now publishes.
  const pending = loadOrCreateAccountRootCandidate("create", null, USER_ID);
  broker.publishOther(pending.accountKey);
  brokerFor(OTHER_USER_ID).publishOther(
    accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(6)),
  );
  signInAs(OTHER_USER_ID);
  let release!: () => void;
  heldKeyReads.set(
    OTHER_USER_ID,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  await openPanel();
  // The other account's answer arrives only after this account signed back in.
  signInAs(USER_ID);
  release();
  await settle();
  expect(loadAccountRootCandidate(USER_ID)?.accountKey.keyId).toBe(pending.accountKey.keyId);
  expect(loadAccountKey()).toBeNull();
  panel!.unmount?.();

  await openPanel();
  expect(loadAccountKey()?.keyId).toBe(pending.accountKey.keyId);
  expect(text()).toContain("never confirmed");
  expect(text()).toContain("Show a new recovery code…");
});

test("opening the panel scrubs a recovery secret an older build left pending", async () => {
  const proposed = accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(8));
  const root = { purpose: "create", sourceKeyId: null, accountKey: proposed };
  const secret = seedLegacyPendingFile(join(home, "account_root_pending.json"), USER_ID, root);
  await openPanel();
  expect(filesHolding(home, [secret])).toEqual([]);
  expect(loadAccountRootCandidate(USER_ID)?.accountKey).toEqual(proposed);
  expect(text()).toContain("Create account key…");
});
