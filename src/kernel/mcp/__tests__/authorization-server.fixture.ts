/**
 * A fictional OAuth authorization server on the loopback interface for one MCP server: it
 * publishes the server's protected resource metadata and its own metadata, registers any
 * client, answers an authorization request by redirecting with a code, exchanges that code
 * for a token, and accepts revocations. Everything it hands out is a fixture value.
 */

export interface FixtureAuthorizationServer {
  issuer: string;
  /** Where the protected server's challenge says its resource metadata lives. */
  resourceMetadataUrl: string;
  readonly code: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** The secret it registers every client with. */
  readonly clientSecret: string;
  /** The MCP server address it signs in to. */
  protect(resource: string): void;
  /** Each token request's form, in arrival order. */
  tokenRequests: URLSearchParams[];
  /** Each revocation request's form, in arrival order. */
  revocations: URLSearchParams[];
  /** Whether the revocation endpoint refuses. */
  refuseRevocation(refuses: boolean): void;
  /** Whether it advertises a revocation endpoint at all. */
  offerRevocation(offers: boolean): void;
  stop(): Promise<void>;
}

export function startAuthorizationServer(): FixtureAuthorizationServer {
  const code = "fixture-authorization-code-0000";
  const accessToken = "fixture-access-token-0000";
  const refreshToken = "fixture-refresh-token-0000";
  const clientSecret = "fixture-client-secret-0000";
  const tokenRequests: URLSearchParams[] = [];
  const revocations: URLSearchParams[] = [];
  let resource = "";
  let refusesRevocation = false;
  let offersRevocation = true;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const issuer = url.origin;
      switch (url.pathname) {
        case "/resource-metadata":
          return Response.json({ resource, authorization_servers: [issuer] });
        case "/.well-known/oauth-authorization-server":
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            registration_endpoint: `${issuer}/register`,
            ...(offersRevocation ? { revocation_endpoint: `${issuer}/revoke` } : {}),
            code_challenge_methods_supported: ["S256"],
          });
        case "/register":
          return Response.json(
            { client_id: "fixture-registered-client", client_secret: clientSecret },
            { status: 201 },
          );
        case "/authorize": {
          const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
          redirect.searchParams.set("code", code);
          redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
          return new Response(null, { status: 302, headers: { Location: redirect.href } });
        }
        case "/token": {
          const form = new URLSearchParams(await request.text());
          tokenRequests.push(form);
          if (form.get("code") !== code)
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          return Response.json({
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        case "/revoke":
          revocations.push(new URLSearchParams(await request.text()));
          return new Response(null, { status: refusesRevocation ? 503 : 200 });
        default:
          return new Response("not found", { status: 404 });
      }
    },
  });
  const issuer = `http://127.0.0.1:${server.port}`;

  return {
    issuer,
    resourceMetadataUrl: `${issuer}/resource-metadata`,
    code,
    accessToken,
    refreshToken,
    clientSecret,
    protect(url) {
      resource = url;
    },
    tokenRequests,
    revocations,
    refuseRevocation(refuses) {
      refusesRevocation = refuses;
    },
    offerRevocation(offers) {
      offersRevocation = offers;
    },
    async stop() {
      await server.stop(true);
    },
  };
}
