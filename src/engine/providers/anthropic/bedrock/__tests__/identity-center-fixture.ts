/**
 * An in-process stand-in for the IAM Identity Center OIDC and portal endpoints,
 * scripted per test. Every value is a fixture.
 */
export interface IdentityCenterScript {
  /** Token polls answered `authorization_pending` before the token is issued. */
  pendingPolls: number;
  /** An OAuth error to answer device-code polls with after the pending ones. */
  pollError?: string;
  /** How many polls get `pollError`; every one when absent. */
  pollErrorCount?: number;
  /** Accounts with their roles; several pairs make the sign-in ask for a choice. */
  accounts: { accountId: string; accountName: string; roles: string[] }[];
  /** Accounts and roles are served this many to a page. */
  pageSize: number;
  issueRefreshToken: boolean;
  refuseRefresh?: boolean;
  /** Role credentials expire this long after they are issued. */
  roleLifetimeMs: number;
  accessTokenLifetimeSeconds: number;
}

export interface IdentityCenterLog {
  paths: string[];
  /** When each device-code poll arrived, epoch milliseconds. */
  pollTimes: number[];
  roleFetches: number;
  refreshes: number;
  devicePolls: number;
}

export function defaultScript(overrides: Partial<IdentityCenterScript> = {}): IdentityCenterScript {
  return {
    pendingPolls: 1,
    accounts: [
      { accountId: "000000000001", accountName: "fixture-account", roles: ["FixtureRole"] },
    ],
    pageSize: 100,
    issueRefreshToken: true,
    roleLifetimeMs: 12 * 60 * 60 * 1000,
    accessTokenLifetimeSeconds: 3600,
    ...overrides,
  };
}

function oauthError(error: string, status = 400): Response {
  return Response.json({ error, error_description: `fixture ${error}` }, { status });
}

function page<T>(items: T[], nextToken: string | null, size: number) {
  const start = Number(nextToken ?? "0");
  const slice = items.slice(start, start + size);
  const next = start + size < items.length ? String(start + size) : null;
  return { slice, next };
}

export function startIdentityCenterFixture(script: IdentityCenterScript) {
  const log: IdentityCenterLog = {
    paths: [],
    pollTimes: [],
    roleFetches: 0,
    refreshes: 0,
    devicePolls: 0,
  };
  let pollErrors = script.pollErrorCount ?? Number.POSITIVE_INFINITY;
  let accessTokenSerial = 0;
  let pending = script.pendingPolls;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      log.paths.push(url.pathname);
      if (url.pathname === "/client/register") {
        return Response.json({
          clientId: "fixture-client-id",
          clientSecret: "fixture-client-secret",
          clientIdIssuedAt: Math.floor(Date.now() / 1000),
          clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 24 * 3600,
        });
      }
      if (url.pathname === "/device_authorization") {
        return Response.json({
          deviceCode: "fixture-device-code",
          userCode: "FIXT-CODE",
          verificationUri: `${server.url}verify`,
          verificationUriComplete: `${server.url}verify?code=FIXT-CODE`,
          expiresIn: 600,
          interval: 1,
        });
      }
      if (url.pathname === "/token") {
        const body = (await request.json()) as Record<string, string>;
        if (body.grantType === "refresh_token") {
          log.refreshes += 1;
          if (script.refuseRefresh) return oauthError("invalid_grant");
        } else {
          log.devicePolls += 1;
          log.pollTimes.push(Date.now());
          if (pending > 0) {
            pending -= 1;
            return oauthError("authorization_pending");
          }
          if (script.pollError && pollErrors > 0) {
            pollErrors -= 1;
            return oauthError(script.pollError);
          }
        }
        accessTokenSerial += 1;
        return Response.json({
          accessToken: `fixture-access-token-${accessTokenSerial}`,
          expiresIn: script.accessTokenLifetimeSeconds,
          tokenType: "Bearer",
          ...(script.issueRefreshToken
            ? { refreshToken: `fixture-refresh-token-${accessTokenSerial}` }
            : {}),
        });
      }
      const bearer = request.headers.get("x-amz-sso_bearer_token") ?? "";
      if (!bearer.startsWith("fixture-access-token-")) {
        return Response.json(
          {
            message: "Session token not found or invalid",
            __type: "fixture#UnauthorizedException",
          },
          { status: 401 },
        );
      }
      if (url.pathname === "/assignment/accounts") {
        const { slice, next } = page(
          script.accounts,
          url.searchParams.get("next_token"),
          script.pageSize,
        );
        return Response.json({
          nextToken: next,
          accountList: slice.map(({ accountId, accountName }) => ({
            accountId,
            accountName,
            emailAddress: "fixture@example.invalid",
          })),
        });
      }
      if (url.pathname === "/assignment/roles") {
        const account = script.accounts.find(
          (a) => a.accountId === url.searchParams.get("account_id"),
        );
        const { slice, next } = page(
          account?.roles ?? [],
          url.searchParams.get("next_token"),
          script.pageSize,
        );
        return Response.json({
          nextToken: next,
          roleList: slice.map((roleName) => ({ roleName, accountId: account?.accountId })),
        });
      }
      if (url.pathname === "/federation/credentials") {
        log.roleFetches += 1;
        await Bun.sleep(5);
        return Response.json({
          roleCredentials: {
            accessKeyId: `ASIAFIXTURE${String(log.roleFetches).padStart(9, "0")}`,
            secretAccessKey: "fixturerolesecretfixturerolesecret000000",
            sessionToken: `fixture-role-session-${log.roleFetches}`,
            expiration: Date.now() + script.roleLifetimeMs,
          },
        });
      }
      return new Response("fixture: unknown route", { status: 404 });
    },
  });
  return { url: server.url.href.replace(/\/$/, ""), log, stop: () => server.stop(true) };
}
