export type ErrorKind =
  | "api-retryable-exhausted"
  | "quota-rate-limit"
  | "loop-halt"
  | "network-transient"
  | "auth"
  | "context-window"
  | "request-too-large"
  | "tool"
  | "subagent-background"
  | "hook"
  | "other";

export const ERROR_KIND_HTTP_STATUS: Readonly<Record<ErrorKind, number | null>> = {
  "api-retryable-exhausted": 502,
  "quota-rate-limit": 429,
  "loop-halt": null,
  "network-transient": 503,
  auth: 401,
  "context-window": 413,
  "request-too-large": 413,
  tool: null,
  "subagent-background": null,
  hook: null,
  other: null,
} as const;

export class QuotaExhaustedError extends Error {
  provider: string;
  model: string;
  resetEpochMs: number | null;
  constructor(opts: {
    provider: string;
    model: string;
    resetEpochMs: number | null;
    message: string;
  }) {
    super(opts.message);
    this.name = "QuotaExhaustedError";
    this.provider = opts.provider;
    this.model = opts.model;
    this.resetEpochMs = opts.resetEpochMs;
  }
}

/** A message followed by the page that verifies the account, when there is one. */
export function withVerificationLink(message: string, verificationUrl: string): string {
  return verificationUrl ? `${message} — verify at ${verificationUrl}` : message;
}

/**
 * The provider refuses the account until its holder verifies it at `verificationUrl`.
 * The message carries the link too, for any surface that shows only the message.
 */
export class AccountVerificationError extends Error {
  provider: string;
  reason: string;
  verificationUrl: string;
  /** Set when the account is refused for a reason verifying cannot lift (its region, its age). */
  ineligible: boolean;
  constructor(opts: {
    provider: string;
    reason: string;
    verificationUrl: string;
    ineligible?: boolean;
  }) {
    super(withVerificationLink(opts.reason, opts.verificationUrl));
    this.name = "AccountVerificationError";
    this.provider = opts.provider;
    this.reason = opts.reason;
    this.verificationUrl = opts.verificationUrl;
    this.ineligible = opts.ineligible === true;
  }
}

export class ProviderHttpError extends Error {
  provider: string;
  status: number;
  body: string;
  retryAfterHeader: string | null;
  shouldRetryHeader: string | null;
  headers: Record<string, string>;
  quotaExhausted: boolean;
  quotaResetEpochMs: number | null;
  constructor(opts: {
    provider: string;
    status: number;
    body: string;
    retryAfterHeader?: string | null;
    shouldRetryHeader?: string | null;
    headers?: Headers | Record<string, string | null | undefined>;
    quotaExhausted?: boolean;
    quotaResetEpochMs?: number | null;
  }) {
    const preview = opts.body.length > 500 ? `${opts.body.slice(0, 500)}…` : opts.body;
    super(`HTTP ${opts.status} from ${opts.provider}: ${preview}`);
    this.name = "ProviderHttpError";
    this.provider = opts.provider;
    this.status = opts.status;
    this.body = opts.body;
    this.headers = normalizeHeaders(opts.headers);
    this.retryAfterHeader = opts.retryAfterHeader ?? this.headers["retry-after"] ?? null;
    this.shouldRetryHeader = opts.shouldRetryHeader ?? this.headers["x-should-retry"] ?? null;
    if (this.retryAfterHeader !== null) this.headers["retry-after"] = this.retryAfterHeader;
    if (this.shouldRetryHeader !== null) this.headers["x-should-retry"] = this.shouldRetryHeader;
    this.quotaExhausted = opts.quotaExhausted ?? false;
    this.quotaResetEpochMs = opts.quotaResetEpochMs ?? null;
  }
}

export class AccountSuspendedError extends ProviderHttpError {}

function normalizeHeaders(
  headers: Headers | Record<string, string | null | undefined> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const normalized: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === "function") {
    (headers as Headers).forEach((value, key) => {
      normalized[key.toLowerCase()] = value;
    });
    return normalized;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== null && value !== undefined) normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

export type ErrorClass = ErrorKind;

export type ErrorActionId = "retry" | "switch-model" | "compact" | "continue-anyway" | "cancel";

export class RequestRetryExhaustedError extends Error {
  constructor(
    message: string,
    readonly meta: ErrorMeta,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "RequestRetryExhaustedError";
  }
}

export interface ErrorAction {
  id: ErrorActionId;
  label: string;
}

/**
 * What a failed provider request means for the work that sent it, the same for
 * every provider: whether waiting, the user, or nothing at all can recover it.
 */
export type RequestFailure =
  /** A short throttle; the same request goes through shortly. */
  | "rate_limited"
  /** A usage window is spent until it resets. */
  | "usage_limit"
  /** Credits or payment ran out; nothing resets them on its own. */
  | "billing"
  /** Overload, a server fault or a dropped connection. */
  | "transient"
  /** A failure the provider did not explain. */
  | "unclassified"
  /** The provider refused this request as sent, its content included. */
  | "rejected"
  /** The credentials or the account cannot be used. */
  | "auth"
  /** The account must be verified before it is served again. */
  | "verification"
  /** The model does not exist or the account cannot use it. */
  | "model_unavailable"
  /** The conversation no longer fits the model's context. */
  | "context_full";

/** What a provider's error body names: identifiers only, never its message text. */
export interface ProviderErrorNames {
  errorCode?: string;
  errorType?: string;
  errorParam?: string;
}

export interface ProviderContext extends ProviderErrorNames {
  provider?: string | undefined;
  model?: string | undefined;
  status?: number | undefined;
  attempt?: number | undefined;
  resetEpochMs?: number | null | undefined;
  failure?: RequestFailure | undefined;
}

export interface ErrorMeta {
  source:
    | "stream-retry"
    | "turn-loop"
    | "tool-pipeline"
    | "hook"
    | "subagent"
    | "compaction"
    | "transport";
  errorClass: ErrorClass;
  modal: boolean;
  retryable: boolean;
  title: string;
  summary: string;
  rawDetail: string;
  displayText?: string;
  truncatedAfterOutput?: true;
  actions: ErrorAction[];
  providerContext?: ProviderContext;
}
