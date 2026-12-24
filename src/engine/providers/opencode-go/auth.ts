import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { extraTokenSlot } from "@/engine/accounts/extra-sign-in-support.ts";
import {
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  SessionSignInStop,
  STANDARD_SIGN_IN,
} from "@/engine/accounts/session-sign-in.ts";
import { notSignedInMessage, signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { OAuthHandle, SignInForm } from "@/engine/contract/login.ts";
import type { AuthCredentials, AuthStrategy } from "@/engine/contract/types.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import {
  CLIENT_ID,
  DEVICE_CODE_GRANT_TYPE,
  deviceCodeUrl,
  orgsUrl,
  revokeUrl,
  tokenUrl,
  usageUrl,
  userAgent,
  userInfoUrl,
} from "@/engine/providers/opencode-go/fingerprint.ts";
import { withFileLock } from "@/kernel/std/fs/file-lock.ts";
import { sleep } from "@/kernel/std/sleep.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  credentialsPath,
  deleteFor,
  isOpenCodeGoApiKeyCredential,
  isOpenCodeGoOAuthCredential,
  loadAll,
  loadFor,
  type OpenCodeGoCredential,
  type OpenCodeGoTokens,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { readExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

export const REFRESH_SAFETY_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_SEC = 3600;
const DEVICE_DEFAULT_INTERVAL_MS = 5_000;
const DEVICE_MIN_INTERVAL_MS = 10;
const DEVICE_SLOW_DOWN_INCREMENT_MS = 5_000;
const DEVICE_DEFAULT_EXPIRES_MS = 15 * 60 * 1000;
const DEVICE_MAX_POLL_MS = 5 * 60 * 1000;
const METADATA_TIMEOUT_MS = 5_000;
const REVOKE_TIMEOUT_MS = 5_000;

export const NO_GO_SUBSCRIPTION_MESSAGE =
  "This OpenCode workspace does not have an active OpenCode Go subscription.";

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  org_id?: string;
}

interface ResolvedDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  completeUrl: string;
  expiresIn?: number;
  interval?: number;
}

export interface OpenCodeGoLoginHandle extends OAuthHandle {
  message: string;
  userCode: string;
  verificationUrl: string;
  cancel: () => void;
  result: Promise<OpenCodeGoTokens>;
}

export interface OpenCodeGoRequestSigning {
  bearerToken: string;
  isOAuth: boolean;
  priorTokens?: OpenCodeGoTokens;
  signIn: SessionSignIn;
  connection: RequestInit;
}

class RefreshExchangeError extends Error {
  constructor(
    readonly status: number,
    readonly responseText: string,
  ) {
    super(`opencode-go token refresh ${status}: ${responseText}`);
  }
}

export function envApiKey(): string | null {
  const canonical = process.env.OTHERSIDE_OPENCODE_GO_API_KEY?.trim();
  if (canonical) return canonical;
  const vendor = process.env.OPENCODE_API_KEY?.trim();
  if (vendor) return vendor;
  return null;
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "User-Agent": userAgent(),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/**
 * Resolves a device verification URI (which OpenCode returns as a relative path
 * such as `"/console/device"`) against the console origin and rejects any
 * cross-origin redirect or URI.
 */
export function resolveVerificationUri(rawUri: string, endpointUrl = deviceCodeUrl()): string {
  const base = new URL("/console/", endpointUrl);
  let resolved: URL;
  try {
    resolved = new URL(rawUri, base);
  } catch {
    throw new Error(`opencode-go returned an invalid verification URI: ${JSON.stringify(rawUri)}`);
  }
  if (resolved.origin !== base.origin) {
    throw new Error(
      `opencode-go verification URI origin mismatch: expected ${base.origin}, got ${resolved.origin}`,
    );
  }
  return resolved.toString();
}

function tokensChanged(current: OpenCodeGoTokens, prior: OpenCodeGoTokens): boolean {
  return current.accessToken !== prior.accessToken || current.refreshToken !== prior.refreshToken;
}

function isInvalidGrantError(err: unknown): err is RefreshExchangeError {
  return (
    err instanceof RefreshExchangeError &&
    err.status === 400 &&
    /\binvalid_grant\b/i.test(err.responseText)
  );
}

function intervalMsFor(seconds: number | undefined): number {
  const ms =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : DEVICE_DEFAULT_INTERVAL_MS;
  return Math.max(ms, DEVICE_MIN_INTERVAL_MS);
}

export function nextPollIntervalMs(currentMs: number, error: string | undefined): number {
  return error === "slow_down" ? currentMs + DEVICE_SLOW_DOWN_INCREMENT_MS : currentMs;
}

export function expiresMsFor(seconds: number | undefined): number {
  const serverMs =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : DEVICE_DEFAULT_EXPIRES_MS;
  return Math.min(serverMs, DEVICE_MAX_POLL_MS);
}

/** Verifies that `token` authenticates against OpenCode Go and has an active subscription. */
export async function verifyGoEntitlement(
  token: string,
  signal?: AbortSignal,
  init?: RequestInit,
): Promise<void> {
  const response = await fetch(usageUrl(), {
    ...init,
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": userAgent(),
    },
    ...(signal ? { signal } : {}),
  });
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  if (response.status === 401) {
    throw new Error(
      "OpenCode Go rejected the credential (HTTP 401). Check your API key or sign in again.",
    );
  }
  if (response.status === 403) {
    throw new Error(NO_GO_SUBSCRIPTION_MESSAGE);
  }
  const detail = truncateEllipsis(text.trim(), 240);
  throw new Error(
    `OpenCode Go entitlement check failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
  );
}

async function requestDeviceCode(signal: AbortSignal): Promise<ResolvedDeviceCode> {
  const endpoint = deviceCodeUrl();
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: jsonHeaders(),
    body: JSON.stringify({ client_id: CLIENT_ID, supports_org_scope: true }),
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `opencode-go device authorization redirected unexpectedly (${response.status})`,
    );
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `opencode-go device authorization ${response.status}: ${truncateEllipsis(text, 240)}`,
    );
  }
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) {
    throw new Error("opencode-go device authorization returned invalid JSON");
  }
  const data = parsed as unknown as DeviceCodeResponse;
  if (
    typeof data.device_code !== "string" ||
    !data.device_code ||
    typeof data.user_code !== "string" ||
    !data.user_code ||
    typeof data.verification_uri !== "string" ||
    !data.verification_uri
  ) {
    throw new Error(
      "opencode-go device response missing device_code / user_code / verification_uri",
    );
  }
  const verificationUrl = resolveVerificationUri(data.verification_uri, endpoint);
  const completeUrl =
    typeof data.verification_uri_complete === "string" && data.verification_uri_complete.length > 0
      ? resolveVerificationUri(data.verification_uri_complete, endpoint)
      : verificationUrl;
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl,
    completeUrl,
    ...(typeof data.expires_in === "number" ? { expiresIn: data.expires_in } : {}),
    ...(typeof data.interval === "number" ? { interval: data.interval } : {}),
  };
}

async function pollDeviceToken(
  device: ResolvedDeviceCode,
  signal: AbortSignal,
): Promise<TokenResponse> {
  const deadline = Date.now() + expiresMsFor(device.expiresIn);
  let intervalMs = intervalMsFor(device.interval);

  while (Date.now() < deadline) {
    const response = await fetch(tokenUrl(), {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        device_code: device.deviceCode,
        client_id: CLIENT_ID,
      }),
      signal,
    });
    if (response.ok) {
      const json: unknown = await response.json();
      if (!isRecord(json) || typeof json.access_token !== "string" || !json.access_token) {
        throw new Error("opencode-go device token response missing access_token");
      }
      return json as unknown as TokenResponse;
    }

    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      error_description?: string;
    };
    const remaining = Math.max(0, deadline - Date.now());
    if (body.error === "authorization_pending" || body.error === "slow_down") {
      intervalMs = nextPollIntervalMs(intervalMs, body.error);
      await sleep(Math.min(intervalMs, remaining), signal);
      continue;
    }
    if (body.error === "access_denied" || body.error === "authorization_denied") {
      throw new Error("OpenCode Go device authorization was denied.");
    }
    if (body.error === "expired_token") {
      throw new DOMException("Sign-in expired.", "TimeoutError");
    }
    const detail = body.error_description ?? body.error ?? "";
    throw new Error(
      `opencode-go device token exchange ${response.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  throw new DOMException("Sign-in expired.", "TimeoutError");
}

interface ConsoleMetadata {
  accountId?: string;
  accountEmail?: string;
  orgId?: string;
  orgName?: string;
}

/** Best-effort console profile lookup; never fails sign-in if unreachable. */
async function fetchConsoleMetadata(
  accessToken: string,
  orgIdHint: string | undefined,
  parentSignal: AbortSignal,
): Promise<ConsoleMetadata> {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]);
  const headers = { Authorization: `Bearer ${accessToken}`, "User-Agent": userAgent() };
  const [userPayload, orgsPayload] = await Promise.all([
    fetchJsonBestEffort(userInfoUrl(), headers, signal),
    fetchJsonBestEffort(orgsUrl(), headers, signal),
  ]);
  const meta: ConsoleMetadata = {};
  if (isRecord(userPayload)) {
    if (typeof userPayload.id === "string" && userPayload.id.trim()) {
      meta.accountId = userPayload.id.trim();
    }
    if (typeof userPayload.email === "string" && userPayload.email.trim()) {
      meta.accountEmail = userPayload.email.trim();
    }
  }
  if (orgIdHint?.trim()) meta.orgId = orgIdHint.trim();
  if (Array.isArray(orgsPayload)) {
    const matched =
      (orgIdHint
        ? orgsPayload.find((entry) => isRecord(entry) && entry.id === orgIdHint)
        : undefined) ?? (orgsPayload.length === 1 ? orgsPayload[0] : undefined);
    if (isRecord(matched)) {
      if (typeof matched.id === "string" && matched.id.trim()) meta.orgId = matched.id.trim();
      if (typeof matched.name === "string" && matched.name.trim()) {
        meta.orgName = matched.name.trim();
      }
    }
  }
  return meta;
}

async function fetchJsonBestEffort(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    const response = await fetch(url, { method: "GET", headers, signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function tokensFromResponse(
  response: TokenResponse,
  prior?: OpenCodeGoTokens,
  metadata?: ConsoleMetadata,
): OpenCodeGoTokens {
  const expiresInSec =
    typeof response.expires_in === "number" &&
    Number.isFinite(response.expires_in) &&
    response.expires_in > 0
      ? response.expires_in
      : DEFAULT_TOKEN_TTL_SEC;
  const out: OpenCodeGoTokens = {
    accessToken: response.access_token,
    refreshToken: response.refresh_token || prior?.refreshToken || "",
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  const accountId = metadata?.accountId ?? prior?.accountId;
  const accountEmail = metadata?.accountEmail ?? prior?.accountEmail;
  const orgId = metadata?.orgId ?? response.org_id ?? prior?.orgId;
  const orgName = metadata?.orgName ?? prior?.orgName;
  if (accountId) out.accountId = accountId;
  if (accountEmail) out.accountEmail = accountEmail;
  if (orgId) out.orgId = orgId;
  if (orgName) out.orgName = orgName;
  return out;
}

async function refreshTokensWire(refreshToken: string, init: RequestInit): Promise<TokenResponse> {
  const response = await fetch(tokenUrl(), {
    ...init,
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new RefreshExchangeError(response.status, text);
  }
  const parsed: unknown = await response.json();
  if (!isRecord(parsed) || typeof parsed.access_token !== "string" || !parsed.access_token) {
    throw new Error("opencode-go token refresh returned invalid payload");
  }
  return parsed as unknown as TokenResponse;
}

/** Where one sign-in's rotating OAuth tokens are read and written. */
interface OpenCodeGoTokenSlot {
  lockKey: string;
  read(): Promise<OpenCodeGoTokens | null>;
  save(tokens: OpenCodeGoTokens, spent: string): Promise<void>;
  missing(): Error;
  refused(error: Error): Error;
  requestInit: RequestInit;
}

function refreshLockTarget(lockKey: string): string {
  const base = credentialsPath();
  mkdirSync(dirname(base), { recursive: true });
  return `${base}.opencode-go-refresh-${lockKey}`;
}

const standardSlot: OpenCodeGoTokenSlot = {
  lockKey: "standard",
  read: async () => {
    const stored = await loadFor("opencode-go");
    return isOpenCodeGoOAuthCredential(stored) ? stored : null;
  },
  save: (tokens) => saveFor("opencode-go", tokens),
  missing: () => new Error(notSignedInMessage("opencode-go")),
  refused: () => new Error(`OpenCode Go session expired — ${signInGuidance("opencode-go")}`),
  requestInit: {},
};

function createOpenCodeGoOAuth(slot: OpenCodeGoTokenSlot) {
  let refreshInFlight: Promise<OpenCodeGoTokens> | null = null;

  async function executeRefresh(
    prior?: OpenCodeGoTokens,
    opts?: { force?: boolean },
  ): Promise<OpenCodeGoTokens> {
    try {
      // Single-use rotating refresh tokens must never be spent twice across processes.
      // Acquire a dedicated cross-process lock, re-read disk first, and share any rotation.
      return await withFileLock(refreshLockTarget(slot.lockKey), async () => {
        const stored = await slot.read();
        if (!stored) throw slot.missing();
        if (prior && tokensChanged(stored, prior)) return stored;
        if (!opts?.force && stored.expiresAt - REFRESH_SAFETY_MARGIN_MS > Date.now()) {
          return stored;
        }
        if (!stored.refreshToken) {
          throw slot.refused(new Error("opencode-go credential has no refresh token"));
        }
        try {
          const refreshed = await refreshTokensWire(stored.refreshToken, slot.requestInit);
          const next = tokensFromResponse(refreshed, stored);
          await slot.save(next, stored.refreshToken);
          return next;
        } catch (err) {
          if (isInvalidGrantError(err)) {
            const reloaded = await slot.read();
            if (reloaded && tokensChanged(reloaded, stored)) return reloaded;
            throw slot.refused(err);
          }
          throw err;
        }
      });
    } finally {
      refreshInFlight = null;
    }
  }

  function runRefresh(
    prior?: OpenCodeGoTokens,
    opts?: { force?: boolean },
  ): Promise<OpenCodeGoTokens> {
    if (!refreshInFlight) refreshInFlight = executeRefresh(prior, opts);
    return refreshInFlight;
  }

  async function currentTokens(): Promise<OpenCodeGoTokens> {
    const tokens = await slot.read();
    if (!tokens) throw slot.missing();
    if (tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS <= Date.now()) return runRefresh(tokens);
    return tokens;
  }

  return { runRefresh, currentTokens };
}

const standardOAuth = createOpenCodeGoOAuth(standardSlot);
const entryOAuth = new Map<string, ReturnType<typeof createOpenCodeGoOAuth>>();

function oauthOf(signIn: SessionSignIn): ReturnType<typeof createOpenCodeGoOAuth> {
  if (signIn.kind === "standard") return standardOAuth;
  const id = signIn.entry.id;
  let flow = entryOAuth.get(id);
  if (!flow) {
    const slot = extraTokenSlot("opencode-go", id, isOpenCodeGoOAuthCredential);
    flow = createOpenCodeGoOAuth({
      lockKey: `extra-${id}`,
      ...slot,
      refused: () => slot.refused(),
      requestInit: signInConnectionInit("opencode-go", signIn),
    });
    entryOAuth.set(id, flow);
  }
  return flow;
}

export function forceRefreshTokens(
  prior?: OpenCodeGoTokens,
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<OpenCodeGoTokens> {
  return oauthOf(signIn).runRefresh(prior, { force: true });
}

async function runDeviceLogin(
  signal: AbortSignal | undefined,
  keep: (tokens: OpenCodeGoTokens, storeSignal: AbortSignal) => Promise<OpenCodeGoTokens>,
): Promise<OpenCodeGoLoginHandle> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Sign-in expired.", "TimeoutError")),
    DEVICE_MAX_POLL_MS,
  );
  const dispose = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
  try {
    const device = await requestDeviceCode(controller.signal);
    const result = (async (): Promise<OpenCodeGoTokens> => {
      const exchanged = await pollDeviceToken(device, controller.signal);
      await verifyGoEntitlement(exchanged.access_token, controller.signal);
      const metadata = await fetchConsoleMetadata(
        exchanged.access_token,
        exchanged.org_id,
        controller.signal,
      );
      const tokens = tokensFromResponse(exchanged, undefined, metadata);
      return keep(tokens, controller.signal);
    })().finally(dispose);
    return {
      url: device.completeUrl,
      message: `Open ${device.verificationUrl} on any device and enter code: ${device.userCode}`,
      userCode: device.userCode,
      verificationUrl: device.verificationUrl,
      cancel: () => controller.abort(),
      result,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function beginLogin(signal?: AbortSignal): Promise<OpenCodeGoLoginHandle> {
  return runDeviceLogin(signal, async (tokens, storeSignal) => {
    await saveFor("opencode-go", tokens, storeSignal);
    return tokens;
  });
}

export function beginExtraLogin(
  store: (tokens: OpenCodeGoTokens, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<OpenCodeGoLoginHandle> {
  return runDeviceLogin(signal, async (tokens, storeSignal) => {
    await store(tokens, storeSignal);
    return tokens;
  });
}

/** Validates an OpenCode Go API key against the entitlement endpoint before persisting it. */
export function opencodeGoApiKeyFormStoringTo(
  store: (apiKey: string, signal?: AbortSignal) => Promise<void>,
): SignInForm {
  return {
    method: "api_key",
    label: "Use an API key",
    fields: [
      {
        ...API_KEY_FIELD,
        description:
          "An OpenCode Go API key (oc_sk_…). Validated against your workspace subscription.",
      },
    ],
    save: async ({ apiKey = "" }, signal) => {
      const key = apiKey.trim();
      if (!key) throw new Error("Enter an OpenCode Go API key.");
      await verifyGoEntitlement(key, signal);
      await store(key, signal);
    },
  };
}

export const opencodeGoApiKeyForm: SignInForm = opencodeGoApiKeyFormStoringTo((apiKey, signal) =>
  saveFor("opencode-go", { apiKey }, signal),
);

/** Best-effort RFC 7009 refresh-token revocation on logout. */
export async function revokeOpenCodeGoTokens(credential: unknown): Promise<void> {
  if (!isOpenCodeGoOAuthCredential(credential) || !credential.refreshToken) return;
  try {
    await fetch(revokeUrl(), {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        token: credential.refreshToken,
        token_type_hint: "refresh_token",
        client_id: CLIENT_ID,
      }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
  } catch {
    // Best-effort revocation must never block local credential cleanup.
  }
}

export async function logoutOpenCodeGo(): Promise<void> {
  const stored = await loadFor("opencode-go");
  await revokeOpenCodeGoTokens(stored);
  await deleteFor("opencode-go");
}

async function readExtraCredential(id: string): Promise<OpenCodeGoCredential | null> {
  const entry = readExtraSignIn(await loadAll(), "opencode-go", id);
  if (!entry) return null;
  if (isOpenCodeGoApiKeyCredential(entry.credential)) return entry.credential;
  if (isOpenCodeGoOAuthCredential(entry.credential)) return entry.credential;
  return null;
}

/** Resolves the active bearer token for a standard or extra sign-in, refreshing OAuth tokens when near expiry. */
export async function currentOpenCodeGoSigning(
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<OpenCodeGoRequestSigning> {
  const connection = signInConnectionInit("opencode-go", signIn);
  if (signIn.kind === "extra") {
    const credential = await readExtraCredential(signIn.entry.id);
    if (!credential) throw new SessionSignInStop("gone", "opencode-go", signIn.entry.id);
    if (isOpenCodeGoApiKeyCredential(credential)) {
      return {
        bearerToken: credential.apiKey.trim(),
        isOAuth: false,
        signIn,
        connection,
      };
    }
    const tokens = await oauthOf(signIn).currentTokens();
    return {
      bearerToken: tokens.accessToken,
      isOAuth: true,
      priorTokens: tokens,
      signIn,
      connection,
    };
  }

  const envKey = envApiKey();
  if (envKey) {
    return {
      bearerToken: envKey,
      isOAuth: false,
      signIn,
      connection,
    };
  }
  const stored = await loadFor("opencode-go");
  if (isOpenCodeGoApiKeyCredential(stored)) {
    return {
      bearerToken: stored.apiKey.trim(),
      isOAuth: false,
      signIn,
      connection,
    };
  }
  if (isOpenCodeGoOAuthCredential(stored)) {
    const tokens = await standardOAuth.currentTokens();
    return {
      bearerToken: tokens.accessToken,
      isOAuth: true,
      priorTokens: tokens,
      signIn,
      connection,
    };
  }
  throw new Error(notSignedInMessage("opencode-go"));
}

export function openCodeGoRequestSigning(
  ref: SessionSignInRef | null | undefined,
): Promise<OpenCodeGoRequestSigning> {
  return currentOpenCodeGoSigning(resolveSessionSignIn(ref, "opencode-go"));
}

export const Auth: AuthStrategy = {
  async load(): Promise<AuthCredentials | null> {
    const envKey = envApiKey();
    if (envKey) return { kind: "api_key", raw: { apiKey: envKey } };
    const stored = await loadFor("opencode-go");
    if (isOpenCodeGoApiKeyCredential(stored)) {
      return { kind: "api_key", raw: stored };
    }
    if (isOpenCodeGoOAuthCredential(stored)) {
      return { kind: "oauth", expiresAt: stored.expiresAt, raw: stored };
    }
    return null;
  },
  async refresh(credentials: AuthCredentials): Promise<AuthCredentials> {
    if (credentials.kind !== "oauth") return credentials;
    const next = await standardOAuth.runRefresh(credentials.raw as OpenCodeGoTokens);
    return { kind: "oauth", expiresAt: next.expiresAt, raw: next };
  },
  isExpired(credentials: AuthCredentials): boolean {
    if (credentials.kind !== "oauth") return false;
    const tokens = credentials.raw as OpenCodeGoTokens;
    return tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS <= Date.now();
  },
};
