import {
  authUnavailableReason,
  currentUserId,
  decodeUserId,
  forceRefreshAuth,
  loadAuth,
  loadFreshAuth,
} from "./auth.ts";
import { CortexApiError, cortexFetch } from "./cortex.ts";
import type { SessionWrap } from "./e2ee.ts";

export class RemoteApiError extends Error {
  readonly code: string;
  readonly requestId: string;
  readonly httpStatus: number;
  readonly retryAfterMs: number | undefined;
  constructor(
    code: string,
    message: string,
    requestId: string,
    httpStatus = 0,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RemoteApiError";
    this.code = code;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
  }
}

function authUnavailableError(): RemoteApiError {
  switch (authUnavailableReason()) {
    case "signed_out":
      return new RemoteApiError("unauthorized", "CLI is not linked — run /remote to link it", "");
    case "rejected":
      return new RemoteApiError(
        "unauthorized",
        "sign-in expired — run /remote to sign in again",
        "",
      );
    case "refresh_pending":
      return new RemoteApiError("auth_pending", "sign-in refresh pending — retrying", "");
  }
}

/** Run an authenticated request, refreshing once when the server rejects the token. */
export async function withAccessToken<T>(
  run: (accessToken: string) => Promise<T>,
  rejectedAccessToken?: string,
  userId = currentUserId(),
): Promise<T> {
  const auth = rejectedAccessToken
    ? await forceRefreshAuth(rejectedAccessToken)
    : await loadFreshAuth();
  if (!auth) throw authUnavailableError();
  if (decodeUserId(auth.accessToken) !== userId) {
    throw new RemoteApiError("account_changed", "the signed-in account changed", "");
  }
  try {
    return await run(auth.accessToken);
  } catch (err) {
    if (!(err instanceof CortexApiError)) throw err;
    if (err.code === "unauthorized" && !rejectedAccessToken) {
      return withAccessToken(run, auth.accessToken, userId);
    }
    throw new RemoteApiError(
      err.code,
      err.message,
      err.requestId,
      err.httpStatus,
      err.retryAfterMs,
    );
  }
}

export function callCortex<T>(path: string, body: unknown): Promise<T> {
  return withAccessToken((accessToken) =>
    cortexFetch<T>(path, {
      method: "POST",
      token: accessToken,
      body,
      idempotencyKey: crypto.randomUUID(),
      client: "cli",
    }),
  );
}

export const SESSION_EVENTS_TIMEOUT_MS = 10_000;

export interface SessionEventRow {
  id: string;
  session_id: string;
  instance_id: string;
  sender_device_id: string;
  type: string;
  payload: Record<string, unknown>;
  counter: number;
  ts: string;
}

export interface SessionEventCursor {
  ts: string;
  id: string;
}

export interface SessionEventPageOptions {
  limit?: number;
  after?: SessionEventCursor;
}

export function listSessionEvents(
  sessionId: string,
  options: SessionEventPageOptions = {},
  userId = currentUserId(),
): Promise<SessionEventRow[]> {
  const query = new URLSearchParams();
  query.set("limit", String(options.limit ?? 50));
  if (options.after) {
    query.set("after_ts", options.after.ts);
    query.set("after_id", options.after.id);
  }
  return withAccessToken(
    (accessToken) =>
      cortexFetch<SessionEventRow[]>(`/v1/sessions/${sessionId}/events?${query.toString()}`, {
        method: "GET",
        token: accessToken,
        client: "cli",
        timeoutMs: SESSION_EVENTS_TIMEOUT_MS,
      }),
    undefined,
    userId,
  );
}

export interface RegisterEnvironmentInput {
  id?: string;
  device_label: string;
  fingerprint_hash: string;
  kind?: "cli" | "app";
}

export interface RegisterEnvironmentResult {
  environment_id: string;
  created: boolean;
}

// Share concurrent registrations, not completed results bound to an ended sign-in.
const registerEnvironmentDedupeCache = new Map<string, Promise<RegisterEnvironmentResult>>();

function registerDedupeKey(input: RegisterEnvironmentInput): string {
  return JSON.stringify([loadAuth(), input]);
}

export function registerEnvironment(
  input: RegisterEnvironmentInput,
): Promise<RegisterEnvironmentResult> {
  const key = registerDedupeKey(input);
  const cached = registerEnvironmentDedupeCache.get(key);
  if (cached) return cached;
  const userId = currentUserId();
  const promise = withAccessToken((accessToken) => {
    if (!userId || decodeUserId(accessToken) !== userId || currentUserId() !== userId) {
      throw new RemoteApiError(
        "account_changed",
        "Account changed during registration — retry",
        "",
      );
    }
    return cortexFetch<{ id?: string; environment_id?: string; created?: boolean }>(
      "/v1/environments",
      {
        method: "POST",
        token: accessToken,
        body: { ...input, kind: input.kind ?? "cli" },
        idempotencyKey: crypto.randomUUID(),
        client: "cli",
      },
    );
  })
    .then((data) => ({
      environment_id: data.environment_id ?? data.id ?? input.id ?? "",
      created: data.created ?? true,
    }))
    .finally(() => {
      if (registerEnvironmentDedupeCache.get(key) === promise)
        registerEnvironmentDedupeCache.delete(key);
    });
  registerEnvironmentDedupeCache.set(key, promise);
  return promise;
}

export function _resetRegisterEnvironmentDedupeForTests(): void {
  registerEnvironmentDedupeCache.clear();
}

export interface SessionKeyEntry {
  device_id: string;
  sender_device_id: string;
  wrapped: SessionWrap;
}

export interface ShareSessionKeyInput {
  session_id: string;
  entries: SessionKeyEntry[];
}

export interface ShareSessionKeyResult {
  session_id?: string;
  inserted?: number;
  ok?: boolean;
  count?: number;
}

export function shareSessionKey(input: ShareSessionKeyInput): Promise<ShareSessionKeyResult> {
  return callCortex<ShareSessionKeyResult>(`/v1/sessions/${input.session_id}/keys`, {
    keys: input.entries,
  });
}
