import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { OAuthHandle, SelectionHandler, SignInChoice } from "@/engine/contract/login.ts";
import { sleep } from "@/kernel/std/sleep.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { BedrockSsoCredential } from "@/kernel/storage/credentials.ts";

/** The device grant and refresh grant this client registers for; both are needed to stay signed in. */
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const REFRESH_GRANT = "refresh_token";
const CLIENT_NAME = "otherside";
const SSO_SCOPES = ["sso:account:access"];
const PAGE_SIZE = "100";
const SLOW_DOWN_STEP_MS = 5_000;

/** Identity Center ended the sign-in: only signing in again brings it back. */
export class IdentityCenterSessionEnded extends Error {
  constructor(reason: string) {
    super(
      `not logged in to Amazon Bedrock: your AWS IAM Identity Center sign-in has ended (${reason}). Sign in again — ${signInGuidance("anthropic")}`,
    );
    this.name = "IdentityCenterSessionEnded";
  }
}

/** A refused Identity Center request; `error` is the OAuth error code when the body names one. */
export class IdentityCenterError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = "IdentityCenterError";
  }
}

export function oidcBaseUrl(ssoRegion: string): string {
  return (
    process.env.AWS_ENDPOINT_URL_SSO_OIDC?.trim().replace(/\/+$/, "") ||
    `https://oidc.${ssoRegion}.amazonaws.com`
  );
}

export function portalBaseUrl(ssoRegion: string): string {
  return (
    process.env.AWS_ENDPOINT_URL_SSO?.trim().replace(/\/+$/, "") ||
    `https://portal.sso.${ssoRegion}.amazonaws.com`
  );
}

/** The portal address as users copy it from the browser, without its fragment or trailing slash. */
export function normalizeStartUrl(value: string): string {
  return value.trim().replace(/#.*$/, "").replace(/\/+$/, "");
}

async function errorFrom(response: Response): Promise<IdentityCenterError> {
  const text = await response.text().catch(() => "");
  let error = "";
  let message = text || `HTTP ${response.status}`;
  try {
    const body: unknown = JSON.parse(text);
    if (isRecord(body)) {
      error = typeof body.error === "string" ? body.error : "";
      const described = body.error_description ?? body.message ?? body.Message;
      if (typeof described === "string") message = described;
    }
  } catch {}
  return new IdentityCenterError(response.status, error, message);
}

async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await errorFrom(response);
  return response.json();
}

async function portalGet(
  ssoRegion: string,
  path: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${portalBaseUrl(ssoRegion)}${path}`, {
    headers: { "x-amz-sso_bearer_token": accessToken, Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await errorFrom(response);
  const body: unknown = await response.json();
  return isRecord(body) ? body : {};
}

function text(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function count(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret: string;
  /** Epoch milliseconds. */
  clientSecretExpiresAt: number;
}

export async function registerClient(
  ssoRegion: string,
  signal?: AbortSignal,
): Promise<RegisteredClient> {
  const body = await postJson(
    `${oidcBaseUrl(ssoRegion)}/client/register`,
    {
      clientName: CLIENT_NAME,
      clientType: "public",
      scopes: SSO_SCOPES,
      grantTypes: [DEVICE_CODE_GRANT, REFRESH_GRANT],
    },
    signal,
  );
  const record = isRecord(body) ? body : {};
  return {
    clientId: text(record, "clientId"),
    clientSecret: text(record, "clientSecret"),
    clientSecretExpiresAt: count(record, "clientSecretExpiresAt") * 1000,
  };
}

interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  /** Milliseconds. */
  expiresIn: number;
  interval: number;
}

async function startDeviceAuthorization(
  ssoRegion: string,
  client: RegisteredClient,
  startUrl: string,
  signal: AbortSignal,
): Promise<DeviceAuthorization> {
  const body = await postJson(
    `${oidcBaseUrl(ssoRegion)}/device_authorization`,
    { clientId: client.clientId, clientSecret: client.clientSecret, startUrl },
    signal,
  );
  const record = isRecord(body) ? body : {};
  return {
    deviceCode: text(record, "deviceCode"),
    userCode: text(record, "userCode"),
    verificationUri: text(record, "verificationUri"),
    verificationUriComplete: text(record, "verificationUriComplete"),
    expiresIn: (count(record, "expiresIn") || 600) * 1000,
    interval: Math.max(1, count(record, "interval") || 5) * 1000,
  };
}

export interface IssuedTokens {
  accessToken: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt: number;
  refreshToken?: string;
}

function issuedTokens(body: unknown): IssuedTokens {
  const record = isRecord(body) ? body : {};
  const refreshToken = text(record, "refreshToken");
  return {
    accessToken: text(record, "accessToken"),
    accessTokenExpiresAt: Date.now() + count(record, "expiresIn") * 1000,
    ...(refreshToken ? { refreshToken } : {}),
  };
}

/** Polls the token endpoint until the user approves, declines or the code expires. */
export async function pollForTokens(
  ssoRegion: string,
  client: RegisteredClient,
  device: Pick<DeviceAuthorization, "deviceCode" | "interval" | "expiresIn">,
  signal: AbortSignal,
): Promise<IssuedTokens> {
  const deadline = Date.now() + device.expiresIn;
  let interval = device.interval;
  while (Date.now() < deadline) {
    // The wait ends with the signal's own reason, so a sign-in that ran out of time says so.
    await sleep(interval, signal).catch(() => signal.throwIfAborted());
    try {
      return issuedTokens(
        await postJson(
          `${oidcBaseUrl(ssoRegion)}/token`,
          {
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            grantType: DEVICE_CODE_GRANT,
            deviceCode: device.deviceCode,
          },
          signal,
        ),
      );
    } catch (error) {
      if (!(error instanceof IdentityCenterError)) throw error;
      if (error.error === "authorization_pending") continue;
      if (error.error === "slow_down") {
        interval += SLOW_DOWN_STEP_MS;
        continue;
      }
      if (error.error === "expired_token") break;
      if (error.error === "access_denied")
        throw new Error("The sign-in was declined in the browser.");
      throw error;
    }
  }
  throw new DOMException("Sign-in expired.", "TimeoutError");
}

/** Redeems the refresh token for a new access token; a refusal ends the sign-in. */
export async function refreshAccessToken(credential: BedrockSsoCredential): Promise<IssuedTokens> {
  if (!credential.refreshToken) throw new IdentityCenterSessionEnded("no refresh token was issued");
  if (credential.clientSecretExpiresAt <= Date.now()) {
    throw new IdentityCenterSessionEnded("the client registration expired");
  }
  try {
    return issuedTokens(
      await postJson(`${oidcBaseUrl(credential.ssoRegion)}/token`, {
        clientId: credential.clientId,
        clientSecret: credential.clientSecret,
        grantType: REFRESH_GRANT,
        refreshToken: credential.refreshToken,
      }),
    );
  } catch (error) {
    if (error instanceof IdentityCenterError && error.status < 500) {
      throw new IdentityCenterSessionEnded(error.error || error.message);
    }
    throw error;
  }
}

export interface AccountRole {
  accountId: string;
  accountName: string;
  roleName: string;
}

async function paginate(
  fetchPage: (nextToken: string) => Promise<Record<string, unknown>>,
  listKey: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let nextToken = "";
  do {
    const page = await fetchPage(nextToken);
    const list = page[listKey];
    if (Array.isArray(list)) items.push(...list.filter(isRecord));
    nextToken = text(page, "nextToken");
  } while (nextToken);
  return items;
}

export async function listAccountRoles(
  ssoRegion: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<AccountRole[]> {
  const query = (params: Record<string, string>, nextToken: string) =>
    new URLSearchParams({
      ...params,
      max_result: PAGE_SIZE,
      ...(nextToken ? { next_token: nextToken } : {}),
    }).toString();
  const accounts = await paginate(
    (nextToken) =>
      portalGet(ssoRegion, `/assignment/accounts?${query({}, nextToken)}`, accessToken, signal),
    "accountList",
  );
  const pairs: AccountRole[] = [];
  for (const account of accounts) {
    const accountId = text(account, "accountId");
    const roles = await paginate(
      (nextToken) =>
        portalGet(
          ssoRegion,
          `/assignment/roles?${query({ account_id: accountId }, nextToken)}`,
          accessToken,
          signal,
        ),
      "roleList",
    );
    for (const role of roles) {
      pairs.push({
        accountId,
        accountName: text(account, "accountName"),
        roleName: text(role, "roleName"),
      });
    }
  }
  return pairs;
}

export interface RoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Epoch milliseconds. */
  expiration: number;
}

export async function fetchRoleCredentials(
  credential: Pick<BedrockSsoCredential, "ssoRegion" | "accountId" | "roleName" | "accessToken">,
): Promise<RoleCredentials> {
  const query = new URLSearchParams({
    account_id: credential.accountId,
    role_name: credential.roleName,
  }).toString();
  let body: Record<string, unknown>;
  try {
    body = await portalGet(
      credential.ssoRegion,
      `/federation/credentials?${query}`,
      credential.accessToken,
    );
  } catch (error) {
    if (error instanceof IdentityCenterError && error.status === 401) {
      throw new IdentityCenterSessionEnded("the access token was refused");
    }
    throw error;
  }
  const role = isRecord(body.roleCredentials) ? body.roleCredentials : {};
  return {
    accessKeyId: text(role, "accessKeyId"),
    secretAccessKey: text(role, "secretAccessKey"),
    sessionToken: text(role, "sessionToken"),
    expiration: count(role, "expiration"),
  };
}

function choiceFor(pair: AccountRole): SignInChoice {
  return {
    label: `${pair.accountName || pair.accountId} · ${pair.roleName}`,
    description: `account ${pair.accountId}`,
    fields: { accountId: pair.accountId, roleName: pair.roleName },
  };
}

export interface IdentityCenterSignIn {
  startUrl: string;
  ssoRegion: string;
  region: string;
}

/**
 * Device authorization against IAM Identity Center. The handle carries the
 * approval address; its result is the credential to store once the user has
 * approved and an account and role are chosen (asked only when there are several).
 */
export async function beginIdentityCenterSignIn(
  input: IdentityCenterSignIn,
  options: { signal: AbortSignal; onSelection: SelectionHandler },
): Promise<Omit<OAuthHandle, "result"> & { result: Promise<BedrockSsoCredential> }> {
  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal.reason);
  options.signal.addEventListener("abort", abort, { once: true });
  const signal = controller.signal;
  const startUrl = normalizeStartUrl(input.startUrl);
  const client = await registerClient(input.ssoRegion, signal);
  const device = await startDeviceAuthorization(input.ssoRegion, client, startUrl, signal);
  const result = (async (): Promise<BedrockSsoCredential> => {
    const tokens = await pollForTokens(input.ssoRegion, client, device, signal);
    const pairs = await listAccountRoles(input.ssoRegion, tokens.accessToken, signal);
    if (pairs.length === 0) {
      throw new Error("This AWS IAM Identity Center user has no account and role assigned.");
    }
    const [only] = pairs;
    const chosen =
      pairs.length === 1 && only
        ? choiceFor(only).fields
        : (
            await options.onSelection(
              "Choose the AWS account and role to use with Amazon Bedrock.",
              pairs.map(choiceFor),
              signal,
            )
          ).fields;
    return {
      startUrl,
      ssoRegion: input.ssoRegion,
      region: input.region,
      accountId: chosen.accountId ?? "",
      roleName: chosen.roleName ?? "",
      ...client,
      ...tokens,
    };
  })().finally(() => options.signal.removeEventListener("abort", abort));
  return {
    url: device.verificationUriComplete || device.verificationUri,
    userCode: device.userCode,
    verificationUrl: device.verificationUri,
    message: `Approve the sign-in in your browser; the code is ${device.userCode}.`,
    cancel: () => controller.abort(options.signal.reason),
    result,
  };
}
