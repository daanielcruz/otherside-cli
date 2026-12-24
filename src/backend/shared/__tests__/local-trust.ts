import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAuth, saveAuth } from "@/backend/shared/auth.ts";
import { accountKeyPath, remoteHome } from "@/backend/shared/paths.ts";

export const TEST_USER_ID = "11111111-2222-4333-8444-555555555555";

/** Stores a credential for a test account and returns its access token. */
export function signInTestAccount(
  scope: "device" | "full" = "device",
  userId = TEST_USER_ID,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, scp: scope })).toString("base64url");
  const accessToken = `${header}.${claims}.${crypto.randomUUID()}`;
  saveAuth({
    accessToken,
    refreshToken: "refresh-placeholder",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  return accessToken;
}

/** What remains on disk of the test account's trust, read without the signed-in account. */
export interface LocalTrust {
  accountKey: boolean;
  pendingRoot: boolean;
  auth: boolean;
  sessionKeys: number;
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function ownsEntry(record: unknown): boolean {
  return typeof record === "object" && record !== null && TEST_USER_ID in record;
}

export function localTrust(): LocalTrust {
  const pendingUsers = readJson(join(remoteHome(), "account_root_pending.json")).users as
    | Record<string, { root?: unknown }>
    | undefined;
  const sessionKeysDir = join(remoteHome(), "session_keys");
  return {
    accountKey: ownsEntry(readJson(accountKeyPath()).keys),
    pendingRoot: pendingUsers?.[TEST_USER_ID]?.root !== undefined,
    auth: loadAuth() !== null,
    sessionKeys: existsSync(sessionKeysDir) ? readdirSync(sessionKeysDir).length : 0,
  };
}

export const ERASED_TRUST: LocalTrust = {
  accountKey: false,
  pendingRoot: false,
  auth: false,
  sessionKeys: 0,
};
