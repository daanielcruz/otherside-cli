import { extraTokenSlot } from "@/engine/accounts/extra-sign-in-support.ts";
import {
  type SessionSignIn,
  SessionSignInStop,
  STANDARD_SIGN_IN,
} from "@/engine/accounts/session-sign-in.ts";
import { notSignedInMessage } from "@/engine/accounts/sign-in-guidance.ts";
import type { AuthStrategy } from "@/engine/contract/types.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { buildOauthAuthStrategy } from "@/engine/providers/_shared/oauth/auth-strategy.ts";
import { type PkceFlowHandle, runPkceFlow } from "@/engine/providers/_shared/oauth/handle.ts";
import {
  chatgptOnlyRefusal,
  codexApiKeyOf,
  codexSignInApiKey,
} from "@/engine/providers/codex/lane.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  type CodexApiKeyCreds,
  type CodexCredential,
  type CodexTokens,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import {
  CALLBACK_PATH,
  CALLBACK_PORTS,
  CLIENT_ID,
  DEFAULT_PORT,
  OAUTH_AUTHORIZE_URL,
  OAUTH_TOKEN_URL,
  ORIGINATOR_HTTP,
  SCOPE,
  userAgent,
} from "./fingerprint.ts";

const REFRESH_SAFETY_MARGIN_MS = 5 * 60_000;

interface ExchangeResponse {
  id_token: string;
  access_token: string;
  refresh_token: string;
}

interface RefreshResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
}

class RefreshExchangeError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`codex refresh ${status}: ${body}`);
  }
}

function tokensChanged(current: CodexTokens, prior: CodexTokens): boolean {
  return current.accessToken !== prior.accessToken || current.refreshToken !== prior.refreshToken;
}

function isRotatedRefreshTokenError(err: unknown): err is RefreshExchangeError {
  return (
    err instanceof RefreshExchangeError &&
    err.status === 400 &&
    /\b(?:invalid_grant|refresh_token_reused)\b/i.test(err.body)
  );
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  const seg = parts[1];
  if (!seg) return null;
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const norm = padded.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(norm, "base64").toString("utf8");
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseJwtExp(jwt: string): number | null {
  const p = decodeJwtPayload(jwt);
  if (!p) return null;
  const exp = p.exp;
  if (typeof exp === "number") return Math.floor(exp);
  return null;
}

export function parseJwtAccountId(jwt: string): string | null {
  const p = decodeJwtPayload(jwt);
  if (!p) return null;
  const auth = p["https://api.openai.com/auth"];
  if (auth && typeof auth === "object") {
    const aid = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof aid === "string") return aid;
  }
  return null;
}

/** The account email an id token names, when it names one. */
export function parseJwtEmail(jwt: string): string | null {
  const email = decodeJwtPayload(jwt)?.email;
  return typeof email === "string" ? email : null;
}

/**
 * Build the authorize URL.
 *
 * Key/value order is fixed. `originStableId` is
 * the per-install surface id (persisted `installationId`, generate-once). The
 * `redirect_uri` MUST use an IdP-registered loopback port (see CALLBACK_PORTS);
 * any other port returns authorize_hydra_invalid_request.
 */
function buildAuthorizeUrl(
  challenge: string,
  state: string,
  redirectUri: string,
  originStableId: string,
): string {
  const u = new URL(OAUTH_AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", SCOPE);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("id_token_add_organizations", "true");
  u.searchParams.set("codex_cli_simplified_flow", "true");
  u.searchParams.set("state", state);
  u.searchParams.set("originator", ORIGINATOR_HTTP);
  u.searchParams.set("source_surface_stable_id", originStableId);
  u.searchParams.set("codex_origin_stable_id", originStableId);
  u.searchParams.set("codex_streamlined_login", "true");
  return u.toString();
}

async function exchangeCode(input: {
  code: string;
  verifier: string;
  redirectUri: string;
  signal: AbortSignal;
}): Promise<ExchangeResponse> {
  const { code, verifier, redirectUri, signal } = input;
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", code);
  form.set("redirect_uri", redirectUri);
  form.set("client_id", CLIENT_ID);
  form.set("code_verifier", verifier);
  // Live exchange is form-urlencoded with minimal headers (no originator).
  const resp = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "*/*",
    },
    body: form.toString(),
    signal,
  });
  if (!resp.ok) throw new Error("Token exchange failed.");
  return (await resp.json()) as ExchangeResponse;
}

async function refreshOauth(refreshToken: string, init: RequestInit): Promise<RefreshResponse> {
  const resp = await fetch(OAUTH_TOKEN_URL, {
    ...init,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "*/*",
      "User-Agent": userAgent(),
      originator: ORIGINATOR_HTTP,
    },
    body: JSON.stringify({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new RefreshExchangeError(resp.status, t);
  }
  return (await resp.json()) as RefreshResponse;
}

function tokensFromExchange(resp: ExchangeResponse, prior?: CodexCredential): CodexTokens {
  const expS = parseJwtExp(resp.access_token) ?? 0;
  const expiresAt = expS * 1000;
  const accountId = parseJwtAccountId(resp.id_token) ?? undefined;
  const out: CodexTokens = {
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token,
    idToken: resp.id_token,
    expiresAt,
    scopes: SCOPE.split(/\s+/).filter(Boolean),
  };
  if (accountId) out.accountId = accountId;
  if (prior?.installationId) out.installationId = prior.installationId;
  if (prior?.windowId) out.windowId = prior.windowId;
  return out;
}

function applyRefresh(prior: CodexTokens, refreshed: RefreshResponse): CodexTokens {
  const next: CodexTokens = { ...prior };
  if (refreshed.access_token) {
    next.accessToken = refreshed.access_token;
    const exp = parseJwtExp(refreshed.access_token) ?? 0;
    next.expiresAt = exp * 1000;
  }
  if (refreshed.refresh_token) next.refreshToken = refreshed.refresh_token;
  if (refreshed.id_token) {
    next.idToken = refreshed.id_token;
    const aid = parseJwtAccountId(refreshed.id_token);
    if (aid) next.accountId = aid;
  }
  return next;
}

export async function ensureInstallationId(): Promise<{
  installationId: string;
  windowId: string;
}> {
  const cur = await loadFor("codex");
  if (cur?.installationId && cur?.windowId) {
    return { installationId: cur.installationId, windowId: cur.windowId };
  }
  const installationId = cur?.installationId ?? uuidv4();
  const windowId = cur?.windowId ?? uuidv4();
  if (cur) await saveFor("codex", { ...cur, installationId, windowId });
  return { installationId, windowId };
}

/** A new installation identity, made as the standard sign-in's own was. */
export function freshCodexInstall(): { installationId: string; windowId: string } {
  return { installationId: uuidv4(), windowId: uuidv4() };
}

/** The installation id a sign-in's requests carry: the standard one, or the extra entry's own. */
export async function installationIdOf(signIn: SessionSignIn): Promise<string> {
  if (signIn.kind === "standard") return (await ensureInstallationId()).installationId;
  const own = signIn.entry.install.installationId;
  if (!own) throw new SessionSignInStop("gone", "codex", signIn.entry.id);
  return own;
}

export async function login(): Promise<CodexTokens> {
  const flow = await beginLogin();
  await openBrowser(flow.url);
  return flow.result;
}

export type CodexLoginHandle = PkceFlowHandle<CodexTokens>;

export async function beginLogin(signal?: AbortSignal): Promise<CodexLoginHandle> {
  const prior = (await loadFor("codex")) ?? undefined;
  const originStableId = prior?.installationId ?? uuidv4();
  return runCodexLogin(originStableId, signal, async (exchanged, storeSignal) => {
    const next = tokensFromExchange(exchanged, prior);
    if (!next.installationId) next.installationId = originStableId;
    if (!next.windowId) next.windowId = uuidv4();
    await saveFor("codex", next, storeSignal);
    return next;
  });
}

/**
 * The browser sign-in of an extra entry: it presents the entry's own
 * installation id, and its tokens go to `store` instead of the standard sign-in.
 */
export function beginExtraLogin(
  install: Readonly<Record<string, string>>,
  store: (tokens: CodexTokens, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<CodexLoginHandle> {
  const originStableId = install.installationId;
  if (!originStableId) return Promise.reject(new Error("That sign-in is no longer stored."));
  return runCodexLogin(originStableId, signal, async (exchanged, storeSignal) => {
    const tokens = tokensFromExchange(exchanged);
    await store(tokens, storeSignal);
    return tokens;
  });
}

function runCodexLogin(
  originStableId: string,
  signal: AbortSignal | undefined,
  keep: (exchanged: ExchangeResponse, signal: AbortSignal) => Promise<CodexTokens>,
): Promise<CodexLoginHandle> {
  return runPkceFlow<CodexTokens>({
    signal,
    providerLabel: "Codex",
    callbackPath: CALLBACK_PATH,
    portStart: DEFAULT_PORT,
    portEnd: DEFAULT_PORT + 32,
    // The OAuth client only registers these two loopback redirect URIs; any
    // other port is rejected by the IdP (authorize_hydra_invalid_request).
    ports: CALLBACK_PORTS,
    redirectUriHost: "localhost",
    // App-server uses a 64-byte PKCE verifier (86-char base64url).
    verifierBytes: 64,
    buildAuthorizeUrl: ({ challenge, state, redirectUri }) =>
      buildAuthorizeUrl(challenge, state, redirectUri, originStableId),
    exchange: async (input) => keep(await exchangeCode(input), input.signal),
  });
}

/** Where one sign-in's tokens are read and its renewals written. */
interface CodexTokenSlot {
  read(): Promise<CodexTokens | null>;
  /** Stores renewed tokens; `spent` is the refresh token they replace. */
  save(tokens: CodexTokens, spent: string): Promise<void>;
  /** What a renewal starts from when the slot holds no tokens, or the failure that says why not. */
  missing(prior: CodexTokens | undefined): CodexTokens;
  /** The failure when the token service refused the refresh token and no other flow renewed it. */
  refused(error: Error): Error;
  /** Options every renewal request of this sign-in carries. */
  requestInit: RequestInit;
}

const standardSlot: CodexTokenSlot = {
  read: async () => {
    const stored = await loadFor("codex");
    return isCodexTokens(stored) ? stored : null;
  },
  save: (tokens) => saveFor("codex", tokens),
  missing: (prior) => {
    if (prior) return prior;
    throw new Error(notSignedInMessage("codex"));
  },
  refused: (error) => error,
  requestInit: {},
};

function createCodexOAuth(slot: CodexTokenSlot) {
  let activeRefreshPromise: Promise<CodexTokens> | null = null;

  async function executeRefresh(
    prior?: CodexTokens,
    opts?: { force?: boolean },
  ): Promise<CodexTokens> {
    try {
      const tokens = (await slot.read()) ?? slot.missing(prior);
      // A token pair written by another flow won the rotation race. Use it instead
      // of spending the single-use refresh token the caller originally observed.
      if (prior && tokensChanged(tokens, prior)) return tokens;
      if (!opts?.force && tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS > Date.now()) {
        return tokens;
      }
      try {
        const refreshed = await refreshOauth(tokens.refreshToken, slot.requestInit);
        const next = applyRefresh(tokens, refreshed);
        await slot.save(next, tokens.refreshToken);
        return next;
      } catch (err) {
        // ChatGPT reports a spent rotating refresh token as either standard
        // invalid_grant or refresh_token_reused. Another process may have
        // persisted its winning pair after our initial storage read; use it once.
        const rotated = isRotatedRefreshTokenError(err);
        if (rotated) {
          const reloaded = await slot.read();
          if (reloaded && tokensChanged(reloaded, tokens)) return reloaded;
        }
        if (!opts?.force && tokens.expiresAt > Date.now()) {
          return tokens;
        }
        throw rotated ? slot.refused(err) : err;
      }
    } finally {
      activeRefreshPromise = null;
    }
  }

  function runRefresh(prior?: CodexTokens, opts?: { force?: boolean }): Promise<CodexTokens> {
    if (!activeRefreshPromise) {
      activeRefreshPromise = executeRefresh(prior, opts);
    }
    return activeRefreshPromise;
  }

  async function currentTokens(): Promise<CodexTokens> {
    let tokens = await slot.read();
    if (!tokens) tokens = slot.missing(undefined);
    if (tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS <= Date.now()) {
      tokens = await runRefresh(tokens);
    }
    return tokens;
  }

  return { runRefresh, currentTokens };
}

const standardOAuth = createCodexOAuth(standardSlot);

/** Each extra sign-in renews its own tokens, one renewal at a time, written to its entry only. */
const entryOAuth = new Map<string, ReturnType<typeof createCodexOAuth>>();

function oauthOf(signIn: SessionSignIn): ReturnType<typeof createCodexOAuth> {
  if (signIn.kind === "standard") return standardOAuth;
  const id = signIn.entry.id;
  let flow = entryOAuth.get(id);
  if (!flow) {
    const slot = extraTokenSlot("codex", id, isCodexTokens);
    flow = createCodexOAuth({
      ...slot,
      missing: () => {
        throw slot.missing();
      },
      refused: () => slot.refused(),
      requestInit: signInConnectionInit("codex", signIn),
    });
    entryOAuth.set(id, flow);
  }
  return flow;
}

/** Whether a stored value has the shape of Codex tokens. */
export function isCodexTokens(credential: unknown): credential is CodexTokens {
  return (
    isRecord(credential) &&
    typeof credential.accessToken === "string" &&
    typeof credential.refreshToken === "string" &&
    typeof credential.expiresAt === "number"
  );
}

// Server-driven 401 recovery: the token looked valid locally but the server
// rejected it, so the expiry margin must not short-circuit the refresh.
export function forceRefreshTokens(
  prior?: CodexTokens,
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<CodexTokens> {
  return oauthOf(signIn).runRefresh(prior, { force: true });
}

const oauthStrategy: AuthStrategy = buildOauthAuthStrategy<CodexTokens>({
  providerId: "codex",
  refresh: async (prior) => {
    return standardOAuth.runRefresh(prior);
  },
});

/** The standard sign-in as stored: a Platform key never expires and is never refreshed. */
export const Auth: AuthStrategy = {
  async load() {
    const stored = await loadFor("codex");
    const key = codexApiKeyOf(stored);
    if (key) return { kind: "api_key", raw: key };
    return oauthStrategy.load();
  },
  async refresh(creds) {
    return creds.kind === "api_key" ? creds : oauthStrategy.refresh(creds);
  },
  isExpired(creds) {
    return creds.kind === "oauth" && oauthStrategy.isExpired(creds);
  },
};

/** What a request of one sign-in signs with: ChatGPT tokens, or a Platform key. */
export type CodexRequestAuth =
  | { kind: "oauth"; tokens: CodexTokens }
  | { kind: "api_key"; credential: CodexApiKeyCreds };

/**
 * The one answer to how a sign-in's request signs: its Platform key when it
 * holds one, else its ChatGPT tokens, renewed first when they are about to expire.
 */
export async function currentRequestAuth(
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<CodexRequestAuth> {
  const key =
    signIn.kind === "extra" ? codexSignInApiKey(signIn) : codexApiKeyOf(await loadFor("codex"));
  if (key) return { kind: "api_key", credential: key };
  return { kind: "oauth", tokens: await oauthOf(signIn).currentTokens() };
}

/**
 * The ChatGPT tokens a ChatGPT-only feature signs with. A Platform key sign-in
 * is refused, naming `feature`.
 */
export async function chatgptTokens(
  feature: string,
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<CodexTokens> {
  const auth = await currentRequestAuth(signIn);
  if (auth.kind === "api_key") throw new Error(chatgptOnlyRefusal(feature));
  return auth.tokens;
}

/** The tokens a ChatGPT sign-in's request signs with, renewed first when they are about to expire. */
export function currentTokens(signIn: SessionSignIn = STANDARD_SIGN_IN): Promise<CodexTokens> {
  return chatgptTokens("This request", signIn);
}
