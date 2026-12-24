import type { DeviceKind } from "@/backend/shared/device-kind.ts";

const DEFAULT_BACKEND_URL = "https://api.othersidecli.com";

function isAllowedBackendHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  if (hostname === "othersidecli.com" || hostname.endsWith(".othersidecli.com")) return true;
  return false;
}

/** The error the broker returns over HTTP and Socket.IO for a credential of a revoked device. */
export const DEVICE_REVOKED_CODE = "device_revoked";

let warnedRejectedOverride = false;
let deviceRevokedHandler: ((accessToken?: string) => void | Promise<void>) | null = null;

/** Installs the local trust cleanup that must finish before a revoked request returns. */
export function setDeviceRevokedHandler(
  handler: (accessToken?: string) => void | Promise<void>,
): void {
  deviceRevokedHandler = handler;
}

/** Runs the local trust cleanup for a credential the broker reported as revoked. */
export async function reportDeviceRevoked(accessToken?: string): Promise<void> {
  await deviceRevokedHandler?.(accessToken);
}

/** Public base URL of the cortex broker (HTTP + Socket.IO origin). */
export function cortexUrl(): string {
  const override = process.env.OTHERSIDE_CORTEX_URL ?? process.env.OTHERSIDE_BACKEND_URL;
  if (!override) return DEFAULT_BACKEND_URL;
  try {
    const parsed = new URL(override);
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    const schemeOk = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocal);
    if (schemeOk && isAllowedBackendHost(parsed.hostname)) return override.replace(/\/+$/, "");
  } catch {
    /* fall through */
  }
  if (!warnedRejectedOverride) {
    warnedRejectedOverride = true;
    process.stderr.write(
      `remote: backend URL override rejected (host not in allowlist), using ${DEFAULT_BACKEND_URL}\n`,
    );
  }
  return DEFAULT_BACKEND_URL;
}

export interface CortexSuccess<T> {
  status: "success";
  data: T;
  request_id: string;
}

export interface CortexErrorBody {
  status: "error";
  error_code: string;
  message: string;
  request_id: string;
}

export const DEFAULT_CORTEX_TIMEOUT_MS = 20_000;

export function parseRetryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.max(0, timestamp - now);
}

export class CortexApiError extends Error {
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
    this.name = "CortexApiError";
    this.code = code;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface CortexFetchOpts {
  method?: string;
  token?: string;
  body?: unknown;
  idempotencyKey?: string;
  client?: DeviceKind;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** When true, return raw Response without envelope parse (rare). */
  raw?: boolean;
}

export async function cortexFetch<T>(path: string, opts: CortexFetchOpts = {}): Promise<T> {
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {
    "X-Request-ID": crypto.randomUUID(),
    "X-Otherside-Client": opts.client ?? "cli",
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  else if (method !== "GET" && method !== "HEAD") {
    headers["Idempotency-Key"] = crypto.randomUUID();
  }

  const url = path.startsWith("http")
    ? path
    : `${cortexUrl()}${path.startsWith("/") ? "" : "/"}${path}`;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_CORTEX_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(
      new DOMException(`cortex request timed out after ${timeoutMs}ms`, "TimeoutError"),
    );
  }, timeoutMs);
  timeoutTimer.unref?.();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal,
    });
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));

    const json = (await response.json().catch(() => null)) as
      | CortexSuccess<T>
      | CortexErrorBody
      | null;
    if (!json || typeof json !== "object" || !("status" in json)) {
      throw new CortexApiError(
        "internal",
        `invalid response HTTP ${response.status}`,
        "",
        response.status,
        retryAfterMs,
      );
    }
    if (json.status === "error") {
      const error = new CortexApiError(
        json.error_code || "internal",
        json.message || "request failed",
        json.request_id || "",
        response.status,
        retryAfterMs,
      );
      if (error.httpStatus === 410 && error.code === DEVICE_REVOKED_CODE) {
        await reportDeviceRevoked(opts.token);
      }
      throw error;
    }
    return json.data;
  } finally {
    clearTimeout(timeoutTimer);
  }
}
