import { type SessionSignIn, signInKey } from "@/engine/accounts/session-sign-in.ts";
import { applyCchAttestation } from "@/engine/providers/anthropic/cch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

// Messages bodies go out gzipped when they travel straight to the first-party
// host and are large enough to gain from it. A proxy or an extra CA in the path
// keeps them plain, and so does any earlier refusal of a gzipped body in this
// process: the refused request is resent plain and gzip stays off from then on.

const COMPRESSED_HOSTS: ReadonlySet<string> = new Set(["api.anthropic.com"]);
const MIN_COMPRESSED_BODY_CHARS = 4096;
const MAX_PADDING_CHARS = 256;
const PROXY_ENV_KEYS = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"] as const;
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 403, 415]);
const REFUSAL_SCAN_CHARS = 8192;
const INVALID_JSON_MESSAGES = [
  "The request body is not valid JSON",
  "Failed to parse request: could not parse request body as JSON",
];
const INVALID_JSON_TEXT =
  /^bad json: (?:invalid character |unexpected EOF$|unexpected end of JSON input$|EOF$)/;

interface GzipRequestInit extends RequestInit {
  compress?: "gzip";
}

/** The sign-ins whose gzipped body was refused in this process; each install learns it on its own. */
const compressionRefused = new Set<string>();

function proxyUrl(env: NodeJS.ProcessEnv): URL | undefined {
  const key = PROXY_ENV_KEYS.find((name) => env[name]);
  if (key === undefined) return undefined;
  try {
    const url = new URL(env[key] ?? "");
    return url.host ? url : undefined;
  } catch {
    return undefined;
  }
}

function noProxyList(env: NodeJS.ProcessEnv): string | undefined {
  if (env.no_proxy === "*" || env.NO_PROXY === "*") return "*";
  const { no_proxy: lower, NO_PROXY: upper } = env;
  if (lower && upper && lower !== upper) return `${lower},${upper}`;
  return lower || upper;
}

function bypassesProxy(target: URL, env: NodeJS.ProcessEnv): boolean {
  const list = noProxyList(env);
  if (!list) return false;
  if (list === "*") return true;
  const host = target.hostname.toLowerCase();
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const hostPort = `${host}:${target.port || (secure ? "443" : "80")}`;
  return list
    .split(/[,\s]+/)
    .filter(Boolean)
    .some((rawEntry) => {
      const entry = rawEntry.toLowerCase().trim();
      if (entry.includes(":")) return hostPort === entry;
      if (entry.startsWith(".")) return host === entry.slice(1) || host.endsWith(entry);
      return host === entry;
    });
}

function hasInterposedTransport(target: URL, env: NodeJS.ProcessEnv): boolean {
  if (proxyUrl(env) !== undefined && !bypassesProxy(target, env)) return true;
  return Boolean(env.NODE_EXTRA_CA_CERTS);
}

export function compressesRequestBody(
  url: string,
  serializedBody: string,
  env: NodeJS.ProcessEnv,
  signIn: SessionSignIn,
): boolean {
  if (compressionRefused.has(signInKey(signIn))) return false;
  if (serializedBody.length < MIN_COMPRESSED_BODY_CHARS) return false;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return COMPRESSED_HOSTS.has(target.host) && !hasInterposedTransport(target, env);
}

/** A newline and up to 256 random spaces or tabs, so the gzipped length does not track the content alone. */
export function padCompressedBody(
  serializedBody: string,
  random: () => number = Math.random,
): string {
  const length = Math.floor(random() * (MAX_PADDING_CHARS + 1));
  const padding = Array.from({ length }, () => (random() < 0.5 ? " " : "\t")).join("");
  return `${serializedBody}\n${padding}`;
}

function answeredByApi(headers: Headers): boolean {
  return (headers.get("request-id")?.startsWith("req_") ?? false) || headers.get("cf-ray") !== null;
}

function reportsInvalidJson(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return INVALID_JSON_TEXT.test(text.trimEnd());
  }
  if (!isRecord(parsed)) return false;
  const { error } = parsed;
  if (
    parsed.type === "error" &&
    isRecord(error) &&
    typeof error.type === "string" &&
    typeof error.message === "string"
  ) {
    const message = error.message;
    return INVALID_JSON_MESSAGES.some((prefix) => message.startsWith(prefix));
  }
  return typeof error === "string" && parsed.reason === "bad_json" && INVALID_JSON_TEXT.test(error);
}

/**
 * A gzipped body was refused for its encoding: a 400/403/415 that did not come
 * from the API at all, or an API 400 saying the body did not parse as JSON.
 */
export async function refusesCompressedBody(resp: Response): Promise<boolean> {
  if (!REFUSAL_STATUSES.has(resp.status)) return false;
  if (!answeredByApi(resp.headers)) return true;
  if (resp.status !== 400) return false;
  const text = await resp
    .clone()
    .text()
    .catch(() => "");
  return reportsInvalidJson(text.slice(0, REFUSAL_SCAN_CHARS));
}

/** POST a serialized Messages body, attested, gzipped when eligible, resent plain when gzip is refused. */
export async function postMessagesBody(
  url: string,
  serializedBody: string,
  init: RequestInit,
  signIn: SessionSignIn,
): Promise<Response> {
  const sendPlain = () => fetch(url, { ...init, body: applyCchAttestation(serializedBody) });
  if (!compressesRequestBody(url, serializedBody, process.env, signIn)) return sendPlain();

  const gzipInit: GzipRequestInit = {
    ...init,
    body: applyCchAttestation(padCompressedBody(serializedBody)),
    compress: "gzip",
  };
  const resp = await fetch(url, gzipInit);
  if (!(await refusesCompressedBody(resp))) return resp;

  compressionRefused.add(signInKey(signIn));
  resp.body?.cancel().catch(() => {});
  return sendPlain();
}

export function _resetBodyCompressionForTests(): void {
  compressionRefused.clear();
}
