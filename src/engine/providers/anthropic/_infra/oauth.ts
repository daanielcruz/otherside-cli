import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { AuthStrategy } from "@/engine/contract/types.ts";
import {
  generateState,
  type PkceFlowHandle,
  runPkceFlow,
} from "@/engine/providers/_shared/oauth/handle.ts";
import { generatePkce } from "@/engine/providers/_shared/pkce.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  type AnthropicTokens,
  isAnthropicOAuthCredential,
  loadFor,
  saveAnthropicSignIn,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import {
  CLIENT_ID,
  KEPT_SCOPES,
  LOGIN_SCOPES,
  OAUTH_AUTHORIZE_URL,
  OAUTH_REDIRECT_URI,
  OAUTH_TOKEN_URL,
  REFRESH_SCOPES,
  UA_AXIOS,
  VOICE_SCOPE,
} from "./fingerprint.ts";

const REFRESH_SAFETY_MARGIN_MS = 60_000;
const PROVIDER_ID = "anthropic";
const INFERENCE_SCOPE = "user:inference";

interface TokenResponse {
  token_type: string;
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_uuid: string;
  organization?: { uuid: string; name: string };
  account?: { uuid: string; email_address: string };
}

export type AnthropicLoginHandle = PkceFlowHandle<AnthropicTokens>;

/** Where a completed browser sign-in stores its tokens. */
export type AnthropicTokenStore = (tokens: AnthropicTokens, signal?: AbortSignal) => Promise<void>;

const storeStandardSignIn: AnthropicTokenStore = (tokens, signal) =>
  saveAnthropicSignIn({ lane: "oauth", credential: tokens }, signal);

/** Where one sign-in's tokens are read and its renewals written. */
export interface AnthropicTokenSlot {
  read(): Promise<AnthropicTokens | null>;
  /** Stores renewed tokens; `spent` is the refresh token they replace. */
  save(tokens: AnthropicTokens, spent: string): Promise<void>;
  /** The failure when the slot holds no tokens. */
  missing(): Error;
  /** The failure when the token service refused the refresh token and no other flow renewed it. */
  refused(responseText: string): Error;
  /** Options every request of this sign-in's renewal carries. */
  requestInit?: RequestInit;
}

const standardSlot: AnthropicTokenSlot = {
  read: async () => {
    const credential = await loadFor(PROVIDER_ID);
    return isAnthropicOAuthCredential(credential) ? credential : null;
  },
  save: (tokens) => saveFor(PROVIDER_ID, tokens),
  missing: () => new Error(`no ${PROVIDER_ID} credentials — ${signInGuidance(PROVIDER_ID)}`),
  refused: (body) => new ProviderHttpError({ provider: PROVIDER_ID, status: 401, body }),
};

function buildAuthorizeUrl(challenge: string, state: string, redirectUri: string): string {
  const u = new URL(OAUTH_AUTHORIZE_URL);
  u.searchParams.set("code", "true");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", LOGIN_SCOPES.join(" "));
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  return u.toString();
}

function tokensFromResponse(resp: TokenResponse): AnthropicTokens {
  return {
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token,
    expiresAt: Date.now() + resp.expires_in * 1000,
    scopes: resp.scope.split(/\s+/).filter(Boolean),
    ...(resp.account && {
      accountEmail: resp.account.email_address,
      accountUuid: resp.account.uuid,
    }),
    ...(resp.organization && {
      organizationName: resp.organization.name,
      organizationUuid: resp.organization.uuid,
    }),
  };
}

async function postJson(
  url: string,
  body: unknown,
  signal?: AbortSignal,
  init?: RequestInit,
): Promise<Response> {
  return fetch(url, {
    ...init,
    ...(signal ? { signal } : {}),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA_AXIOS,
    },
    body: JSON.stringify(body),
  });
}

class RefreshExchangeError extends Error {
  constructor(
    readonly status: number,
    readonly responseText: string,
  ) {
    super(`refresh exchange failed: HTTP ${status}: ${responseText}`);
  }
}

/** The refresh set followed by the kept scopes this token already carries. */
function refreshScopesFor(tokens: AnthropicTokens, extra: readonly string[] = []): string[] {
  const kept = KEPT_SCOPES.filter((scope) => tokens.scopes?.includes(scope) === true);
  return [...new Set([...REFRESH_SCOPES, ...kept, ...extra])];
}

function grants(tokens: AnthropicTokens, scope: string): boolean {
  return tokens.scopes?.includes(scope) === true;
}

/** The token service renewed the sign-in without granting a scope the call asked for. */
export class ScopeNotGrantedError extends Error {
  constructor(readonly scope: string) {
    super(`The sign-in was not granted ${scope}.`);
  }
}

function tokensChanged(current: AnthropicTokens, prior: AnthropicTokens): boolean {
  return current.accessToken !== prior.accessToken || current.refreshToken !== prior.refreshToken;
}

function isInvalidGrantError(err: unknown): err is RefreshExchangeError {
  return (
    err instanceof RefreshExchangeError &&
    err.status === 400 &&
    /\binvalid_grant\b/i.test(err.responseText)
  );
}

function isInvalidScopeError(err: unknown): err is RefreshExchangeError {
  return (
    err instanceof RefreshExchangeError &&
    err.status === 400 &&
    /\binvalid_scope\b/i.test(err.responseText)
  );
}

async function settled(work: Promise<unknown> | null): Promise<void> {
  await work?.catch(() => {});
}

export function createAnthropicOAuth(slot: AnthropicTokenSlot = standardSlot) {
  // A refresh token is spent once, so a refresh and a voice grant take turns. Neither
  // answers for the other: a refused voice scope must not fail an ordinary request.
  let activeRefresh: Promise<AnthropicTokens> | null = null;
  let activeVoiceGrant: Promise<AnthropicTokens> | null = null;

  function storedTokens(): Promise<AnthropicTokens | null> {
    return slot.read();
  }

  async function exchangeCode(input: {
    code: string;
    state: string;
    verifier: string;
    redirectUri: string;
    signal?: AbortSignal;
    store: AnthropicTokenStore;
    init?: RequestInit;
  }): Promise<AnthropicTokens> {
    const { code, state, verifier, redirectUri, signal, store, init } = input;
    const resp = await postJson(
      OAUTH_TOKEN_URL,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: verifier,
        state,
      },
      signal,
      init,
    );
    if (!resp.ok) throw new Error("Token exchange failed.");
    const tokens = tokensFromResponse((await resp.json()) as TokenResponse);
    await store(tokens, signal);
    return tokens;
  }

  async function refreshTokens(
    refreshToken: string,
    scopes: readonly string[],
  ): Promise<AnthropicTokens> {
    const resp = await postJson(
      OAUTH_TOKEN_URL,
      {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        scope: scopes.join(" "),
      },
      undefined,
      slot.requestInit,
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new RefreshExchangeError(resp.status, text);
    }
    const fresh = tokensFromResponse((await resp.json()) as TokenResponse);
    // Refresh grants can omit identity fields; retain this namespace's stored identity.
    const prior = await storedTokens();
    if (!prior) throw new Error(`${PROVIDER_ID} credentials changed during OAuth refresh`);
    if (prior.refreshToken !== refreshToken) return prior;
    const tokens: AnthropicTokens = { ...fresh };
    const accountUuid = fresh.accountUuid ?? prior?.accountUuid;
    const accountEmail = fresh.accountEmail ?? prior?.accountEmail;
    const organizationName = fresh.organizationName ?? prior?.organizationName;
    const organizationUuid = fresh.organizationUuid ?? prior?.organizationUuid;
    if (accountUuid) tokens.accountUuid = accountUuid;
    if (accountEmail) tokens.accountEmail = accountEmail;
    if (organizationName) tokens.organizationName = organizationName;
    if (organizationUuid) tokens.organizationUuid = organizationUuid;
    await slot.save(tokens, refreshToken);
    return tokens;
  }

  // A token granted before a scope joined the refresh set can refuse the wider
  // set; an inference token then refreshes with the scopes it already holds.
  async function refreshWithGrantedFallback(stored: AnthropicTokens): Promise<AnthropicTokens> {
    try {
      return await refreshTokens(stored.refreshToken, refreshScopesFor(stored));
    } catch (err) {
      const granted = stored.scopes ?? [];
      if (!isInvalidScopeError(err) || !granted.includes(INFERENCE_SCOPE)) throw err;
      return refreshTokens(stored.refreshToken, granted);
    }
  }

  async function executeRefresh(
    prior: AnthropicTokens | undefined,
    opts?: { force?: boolean },
  ): Promise<AnthropicTokens> {
    const stored = await storedTokens();
    if (!stored) throw slot.missing();
    // Another flow won the rotation race; do not reuse the single-use refresh token.
    if (prior && tokensChanged(stored, prior)) return stored;
    if (!opts?.force && stored.expiresAt - REFRESH_SAFETY_MARGIN_MS > Date.now()) return stored;

    try {
      return await refreshWithGrantedFallback(stored);
    } catch (err) {
      // A different process can rotate the token after our read. Adopt its stored winner.
      if (isInvalidGrantError(err)) {
        const reloaded = await storedTokens();
        if (reloaded && tokensChanged(reloaded, stored)) return reloaded;
        throw slot.refused(err.responseText);
      }
      throw err;
    }
  }

  function runRefresh(
    prior?: AnthropicTokens,
    opts?: { force?: boolean },
  ): Promise<AnthropicTokens> {
    activeRefresh ??= settled(activeVoiceGrant)
      .then(() => executeRefresh(prior, opts))
      .finally(() => {
        activeRefresh = null;
      });
    return activeRefresh;
  }

  async function executeVoiceGrant(): Promise<AnthropicTokens> {
    const stored = await storedTokens();
    if (!stored) throw slot.missing();
    if (grants(stored, VOICE_SCOPE)) return stored;
    let renewed: AnthropicTokens;
    try {
      renewed = await refreshTokens(stored.refreshToken, refreshScopesFor(stored, [VOICE_SCOPE]));
    } catch (err) {
      if (isInvalidScopeError(err)) throw new ScopeNotGrantedError(VOICE_SCOPE);
      if (isInvalidGrantError(err)) {
        const reloaded = await storedTokens();
        if (reloaded && tokensChanged(reloaded, stored)) {
          if (grants(reloaded, VOICE_SCOPE)) return reloaded;
          throw new ScopeNotGrantedError(VOICE_SCOPE);
        }
        throw slot.refused(err.responseText);
      }
      throw err;
    }
    if (!grants(renewed, VOICE_SCOPE)) throw new ScopeNotGrantedError(VOICE_SCOPE);
    return renewed;
  }

  /** Tokens that carry the voice scope, renewing the sign-in to ask for it when missing. */
  async function voiceTokens(): Promise<AnthropicTokens> {
    const stored = await storedTokens();
    if (!stored) throw slot.missing();
    if (grants(stored, VOICE_SCOPE)) return currentTokens();
    activeVoiceGrant ??= settled(activeRefresh)
      .then(executeVoiceGrant)
      .finally(() => {
        activeVoiceGrant = null;
      });
    return activeVoiceGrant;
  }

  async function login(): Promise<AnthropicTokens> {
    const flow = await beginLogin();
    await openBrowser(flow.url);
    return flow.result;
  }

  async function beginLogin(
    signal?: AbortSignal,
    store: AnthropicTokenStore = storeStandardSignIn,
    init?: RequestInit,
  ): Promise<AnthropicLoginHandle> {
    return runPkceFlow<AnthropicTokens>({
      signal,
      providerLabel: providerDisplayName(PROVIDER_ID),
      callbackPath: "/callback",
      portStart: 54545,
      portEnd: 54545 + 64,
      redirectUriHost: "localhost",
      buildAuthorizeUrl: ({ challenge, state, redirectUri }) =>
        buildAuthorizeUrl(challenge, state, redirectUri),
      exchange: (exchange) => exchangeCode({ ...exchange, store, ...(init ? { init } : {}) }),
    });
  }

  async function loginManual(pasted: string): Promise<AnthropicTokens> {
    const pkce = await generatePkce();
    const state = generateState();
    const url = buildAuthorizeUrl(pkce.challenge, state, OAUTH_REDIRECT_URI);
    await openBrowser(url);
    const trimmed = pasted.trim();
    const idx = trimmed.indexOf("#");
    if (idx <= 0 || idx === trimmed.length - 1) {
      throw new Error(`callback input must be \`<code>#<state>\`, got ${JSON.stringify(trimmed)}`);
    }
    const code = trimmed.slice(0, idx);
    const returnedState = trimmed.slice(idx + 1);
    if (returnedState !== state) {
      throw new Error(`state mismatch: sent ${state}, got ${returnedState}`);
    }
    return exchangeCode({
      code,
      state: returnedState,
      verifier: pkce.verifier,
      redirectUri: OAUTH_REDIRECT_URI,
      store: storeStandardSignIn,
    });
  }

  const Auth: AuthStrategy = {
    async load() {
      const tokens = await storedTokens();
      return tokens ? { kind: "oauth", expiresAt: tokens.expiresAt, raw: tokens } : null;
    },
    async refresh(creds) {
      if (!isAnthropicOAuthCredential(creds.raw))
        throw new Error(`${PROVIDER_ID} requires OAuth credentials`);
      const tokens = await runRefresh(creds.raw);
      return { kind: "oauth", expiresAt: tokens.expiresAt, raw: tokens };
    },
    isExpired(creds) {
      return (creds.expiresAt ?? 0) - REFRESH_SAFETY_MARGIN_MS <= Date.now();
    },
  };

  async function currentTokens(): Promise<AnthropicTokens> {
    let tokens = await storedTokens();
    if (!tokens) throw slot.missing();
    if (tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS <= Date.now()) {
      tokens = await runRefresh(tokens);
    }
    return tokens;
  }

  // Server-driven 401 recovery must bypass the local expiry margin.
  function forceRefreshTokens(prior?: AnthropicTokens): Promise<AnthropicTokens> {
    return runRefresh(prior, { force: true });
  }

  async function authorizationHeader(): Promise<string> {
    const tokens = await currentTokens();
    return `Bearer ${tokens.accessToken}`;
  }

  return {
    Auth,
    beginLogin,
    login,
    loginManual,
    currentTokens,
    voiceTokens,
    forceRefreshTokens,
    authorizationHeader,
  };
}
