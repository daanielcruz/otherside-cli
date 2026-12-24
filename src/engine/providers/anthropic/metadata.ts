import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type SessionSignIn, SessionSignInStop } from "@/engine/accounts/session-sign-in.ts";
import { anthropicAccountUuid } from "@/engine/providers/_shared/account-identity.ts";
import { anthropicCredentialOf } from "@/engine/providers/anthropic/request-sign-in.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";

const DEVICE_ID_HEX_LENGTH = 64;

let cachedDeviceId: string | null = null;

function deviceId(): string {
  if (cachedDeviceId !== null) return cachedDeviceId;
  const path = join(configRoot(), "device-id");
  if (existsSync(path)) {
    try {
      const existing = readFileSync(path, "utf8").trim();
      if (existing.length === DEVICE_ID_HEX_LENGTH) {
        cachedDeviceId = existing;
        return existing;
      }
    } catch {}
  }
  const fresh = freshDeviceId();
  try {
    writeFileSync(path, fresh, { mode: 0o600 });
  } catch {}
  cachedDeviceId = fresh;
  return fresh;
}

/** A new install's device id, made as the install's own was. */
export function freshDeviceId(): string {
  return createHash("sha256").update(randomUUID()).digest("hex");
}

/** The install's device id for the standard sign-in; an extra sign-in's own from its entry. */
function deviceIdOf(signIn: SessionSignIn): string {
  if (signIn.kind === "standard") return deviceId();
  const own = signIn.entry.install.deviceId;
  if (!own) throw new SessionSignInStop("gone", "anthropic", signIn.entry.id);
  return own;
}

export function claudeUserIdMetadata(
  sessionId: string,
  accountUuid: string,
  signIn: SessionSignIn,
): string {
  return JSON.stringify({
    device_id: deviceIdOf(signIn),
    account_uuid: accountUuid,
    session_id: sessionId,
  });
}

export function anthropicUserIdMetadata(sessionId: string, signIn: SessionSignIn): string {
  // Fresh per call: a credential switch (possibly from another client
  // mid-turn) must surface the new account on the very next request.
  return claudeUserIdMetadata(
    sessionId,
    anthropicAccountUuid(anthropicCredentialOf(signIn)),
    signIn,
  );
}
