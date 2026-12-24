import { randomBytes } from "node:crypto";
import type { ZaiUserInfo } from "@/kernel/storage/credentials.ts";
import { OAUTH_PROVIDER, zaiLoginEndpoints } from "./fingerprint.ts";

const ALLOWED_AUTHORIZE_ORIGINS = new Set(["https://chat.z.ai", "https://zcode.z.ai"]);

const MIN_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_FLOW_DURATION_MS = 300_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const POLL_TOKEN_BYTES = 32;

export interface ZaiOAuthReadyPayload {
  token: string;
  user?: ZaiUserInfo;
  zai: {
    access_token: string;
  };
}

export interface ZaiOAuthFlowHandle<T> {
  url: string;
  result: Promise<T>;
  cancel: () => void;
}

export interface ZaiOAuthPollingOptions {
  signal?: AbortSignal | undefined;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  requestTimeoutMs?: number;
  maxFlowDurationMs?: number;
}

interface ValidatedInitData {
  flowId: string;
  authorizeUrl: string;
  expiresAtSec: number;
  pollIntervalSec: number;
}

type ValidatedPollData =
  | { status: "pending" }
  | { status: "failed" }
  | { status: "ready"; payload: ZaiOAuthReadyPayload };

class ZaiOAuthCancelledError extends Error {
  constructor() {
    super("zai oauth authorization cancelled");
    this.name = "ZaiOAuthCancelledError";
  }
}

class ZaiOAuthTimeoutError extends Error {
  constructor() {
    super("zai oauth authorization timed out");
    this.name = "ZaiOAuthTimeoutError";
  }
}

class ZaiOAuthTransientError extends Error {
  constructor() {
    super("zai oauth transient poll failure");
    this.name = "ZaiOAuthTransientError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validateAuthorizeUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("zai oauth cli init returned invalid authorize url");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_AUTHORIZE_ORIGINS.has(parsed.origin)) {
    throw new Error("zai oauth cli init returned untrusted authorize origin");
  }
  return rawUrl;
}

function validateInitEnvelope(raw: unknown): ValidatedInitData {
  if (!isRecord(raw)) {
    throw new Error("zai oauth cli init returned invalid envelope");
  }
  if (raw.code !== undefined) {
    const code = finiteNumber(raw.code);
    if (code === undefined) {
      throw new Error("zai oauth cli init returned invalid status code");
    }
    if (code !== 0) {
      throw new Error(`zai oauth cli init rejected (code ${code})`);
    }
  }
  const data = raw.data;
  if (!isRecord(data)) {
    throw new Error("zai oauth cli init returned missing data");
  }
  const flowId = nonEmptyString(data.flow_id);
  const authorizeUrlRaw = nonEmptyString(data.authorize_url);
  const expiresAtSec = finiteNumber(data.expires_at);
  const pollIntervalSec = finiteNumber(data.poll_interval_sec);
  if (
    !flowId ||
    !authorizeUrlRaw ||
    expiresAtSec === undefined ||
    expiresAtSec <= 0 ||
    pollIntervalSec === undefined ||
    pollIntervalSec < 0
  ) {
    throw new Error("zai oauth cli init returned incomplete flow metadata");
  }
  return {
    flowId,
    authorizeUrl: validateAuthorizeUrl(authorizeUrlRaw),
    expiresAtSec,
    pollIntervalSec,
  };
}

function parseOptionalUser(raw: unknown): ZaiUserInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const user: ZaiUserInfo = {};
  const userId = nonEmptyString(raw.user_id);
  const email = nonEmptyString(raw.email);
  const avatar = nonEmptyString(raw.avatar);
  const name = nonEmptyString(raw.name);
  if (userId) user.user_id = userId;
  if (email) user.email = email;
  if (avatar) user.avatar = avatar;
  if (name) user.name = name;
  return Object.keys(user).length > 0 ? user : undefined;
}

function validatePollEnvelope(raw: unknown): ValidatedPollData {
  if (!isRecord(raw)) {
    throw new Error("zai oauth cli poll returned invalid envelope");
  }
  if (raw.code !== undefined) {
    const code = finiteNumber(raw.code);
    if (code === undefined) {
      throw new Error("zai oauth cli poll returned invalid status code");
    }
    if (code !== 0) {
      throw new Error(`zai oauth cli poll rejected (code ${code})`);
    }
  }
  const data = raw.data;
  if (!isRecord(data)) {
    throw new Error("zai oauth cli poll returned missing data");
  }
  const status = nonEmptyString(data.status);
  if (status === "pending") {
    return { status: "pending" };
  }
  if (status === "failed") {
    return { status: "failed" };
  }
  if (status !== "ready") {
    throw new Error("zai oauth cli poll returned unexpected status");
  }
  const token = nonEmptyString(data.token);
  const zai = isRecord(data.zai) ? data.zai : undefined;
  const accessToken = nonEmptyString(zai?.access_token);
  if (!token || !accessToken) {
    throw new Error("zai oauth cli poll ready payload missing required credentials");
  }
  const user = parseOptionalUser(data.user);
  return {
    status: "ready",
    payload: {
      token,
      ...(user ? { user } : {}),
      zai: { access_token: accessToken },
    },
  };
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new ZaiOAuthCancelledError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new ZaiOAuthCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withSignalAndDeadline<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutError: () => Error,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentSignal.aborted) {
    throw parentSignal.reason instanceof Error ? parentSignal.reason : new ZaiOAuthCancelledError();
  }
  if (timeoutMs <= 0) {
    throw timeoutError();
  }
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => {
    controller.abort(
      parentSignal.reason instanceof Error ? parentSignal.reason : new ZaiOAuthCancelledError(),
    );
  };
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError());
  }, timeoutMs);

  let abortReject: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortReject = () => {
      if (parentSignal.aborted) {
        reject(
          parentSignal.reason instanceof Error ? parentSignal.reason : new ZaiOAuthCancelledError(),
        );
      } else if (timedOut) {
        reject(timeoutError());
      } else {
        reject(
          controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new ZaiOAuthCancelledError(),
        );
      }
    };
    if (controller.signal.aborted) {
      abortReject();
    } else {
      controller.signal.addEventListener("abort", abortReject, { once: true });
    }
  });

  try {
    return await Promise.race([fn(controller.signal), abortPromise]);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
    if (abortReject) {
      controller.signal.removeEventListener("abort", abortReject);
    }
  }
}

async function parseJsonSafe(resp: Response, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await resp.text();
  } catch {
    throw new Error(`${label} failed to read response`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} returned invalid json`);
  }
}

export async function beginZaiOAuth<T>(
  complete: (payload: ZaiOAuthReadyPayload, signal: AbortSignal) => Promise<T>,
  opts: ZaiOAuthPollingOptions = {},
): Promise<ZaiOAuthFlowHandle<T>> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxFlowDurationMs = opts.maxFlowDurationMs ?? DEFAULT_MAX_FLOW_DURATION_MS;

  const pollToken = randomBytes(POLL_TOKEN_BYTES).toString("hex");
  const endpoints = zaiLoginEndpoints();
  const pollBaseUrl = endpoints.poll.replace(/\/+$/u, "");

  const initController = new AbortController();
  const initRaw = await withSignalAndDeadline(
    opts.signal ? AbortSignal.any([opts.signal, initController.signal]) : initController.signal,
    requestTimeoutMs,
    () => new Error("zai oauth cli init timed out"),
    async (signal) => {
      let resp: Response;
      try {
        resp = await fetch(endpoints.start, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${pollToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: OAUTH_PROVIDER }),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new Error("zai oauth cli init network failure");
      }
      if (!resp.ok) {
        throw new Error(`zai oauth cli init failed (HTTP ${resp.status})`);
      }
      return parseJsonSafe(resp, "zai oauth cli init");
    },
  );

  const initData = validateInitEnvelope(initRaw);
  const startMs = now();
  const deadlineMs = Math.min(startMs + maxFlowDurationMs, initData.expiresAtSec * 1_000);
  if (deadlineMs <= startMs) {
    throw new ZaiOAuthTimeoutError();
  }

  const pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, initData.pollIntervalSec * 1_000);
  const pollUrl = `${pollBaseUrl}/${encodeURIComponent(initData.flowId)}`;

  const flowController = new AbortController();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    flowController.abort(new ZaiOAuthCancelledError());
  };

  if (opts.signal?.aborted) cancel();
  else opts.signal?.addEventListener("abort", cancel, { once: true });

  const assertNotCancelled = (): void => {
    if (cancelled || flowController.signal.aborted) {
      throw new ZaiOAuthCancelledError();
    }
  };

  const result = (async (): Promise<T> => {
    await Promise.resolve();
    assertNotCancelled();

    while (now() < deadlineMs) {
      assertNotCancelled();
      const remainingMs = deadlineMs - now();
      if (remainingMs <= 0) break;

      let pollOutcome: ValidatedPollData | null = null;
      try {
        const rawPoll = await withSignalAndDeadline(
          flowController.signal,
          Math.min(requestTimeoutMs, remainingMs),
          () => (now() >= deadlineMs ? new ZaiOAuthTimeoutError() : new ZaiOAuthTransientError()),
          async (signal) => {
            let resp: Response;
            try {
              resp = await fetch(pollUrl, {
                method: "GET",
                headers: {
                  Authorization: `Bearer ${pollToken}`,
                },
                signal,
              });
            } catch (err) {
              if (cancelled || flowController.signal.aborted) {
                throw new ZaiOAuthCancelledError();
              }
              if (signal.aborted) throw err;
              throw new ZaiOAuthTransientError();
            }
            if (isTransientHttpStatus(resp.status)) {
              throw new ZaiOAuthTransientError();
            }
            if (!resp.ok) {
              throw new Error(`zai oauth cli poll failed (HTTP ${resp.status})`);
            }
            return parseJsonSafe(resp, "zai oauth cli poll");
          },
        );
        pollOutcome = validatePollEnvelope(rawPoll);
      } catch (err) {
        assertNotCancelled();
        if (err instanceof ZaiOAuthTransientError) {
          if (now() >= deadlineMs) break;
          pollOutcome = { status: "pending" };
        } else {
          throw err;
        }
      }

      assertNotCancelled();
      if (pollOutcome.status === "failed") {
        throw new Error("zai oauth authorization failed");
      }
      if (pollOutcome.status === "ready") {
        assertNotCancelled();
        const remainingForCompleteMs = deadlineMs - now();
        if (remainingForCompleteMs <= 0) {
          throw new ZaiOAuthTimeoutError();
        }
        const completed = await withSignalAndDeadline(
          flowController.signal,
          remainingForCompleteMs,
          () => new ZaiOAuthTimeoutError(),
          async (signal) => complete(pollOutcome.payload, signal),
        );
        assertNotCancelled();
        return completed;
      }

      if (now() >= deadlineMs) break;
      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadlineMs - now()));
      if (waitMs <= 0) break;
      await sleep(waitMs, flowController.signal);
    }

    assertNotCancelled();
    throw new ZaiOAuthTimeoutError();
  })();

  return {
    url: initData.authorizeUrl,
    result: result.finally(() => opts.signal?.removeEventListener("abort", cancel)),
    cancel,
  };
}
