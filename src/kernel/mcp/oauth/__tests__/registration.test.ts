import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AuthServerMetadata } from "../discovery.ts";
import { OAUTH_CLIENT_METADATA_URL, registerClient, resolveOAuthClient } from "../registration.ts";

const REDIRECT_URI = "http://127.0.0.1:48123/oauth/callback";
const REGISTRATION_ENDPOINT = "https://auth.example.test/register";
const METADATA: AuthServerMetadata = {
  issuer: "https://auth.example.test",
  authorizationEndpoint: "https://auth.example.test/authorize",
  tokenEndpoint: "https://auth.example.test/token",
  registrationEndpoint: REGISTRATION_ENDPOINT,
};

let restoreFetch: (() => void) | null = null;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
});

interface SentRegistration {
  url: string;
  method: string | undefined;
  body: Record<string, unknown>;
}

function captureRegistration(response: Record<string, unknown>): SentRegistration[] {
  const requests: SentRegistration[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    requests.push({
      url: String(input),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json(response, { status: 201 });
  }) as typeof fetch);
  restoreFetch = () => fetchSpy.mockRestore();
  return requests;
}

describe("dynamic client registration", () => {
  test("introduces the product and its site, never the server being authorized", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });

    const client = await registerClient({
      registrationEndpoint: REGISTRATION_ENDPOINT,
      redirectUri: REDIRECT_URI,
      scope: undefined,
    });

    expect(client).toEqual({ clientId: "registered-client" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe("https://auth.example.test/register");
    expect(requests[0]!.body).toEqual({
      client_name: "Otherside",
      client_uri: "https://othersidecli.com",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    });
  });

  test("asks for the configured scope and keeps a returned client secret", async () => {
    const requests = captureRegistration({ client_id: "scoped", client_secret: "fixture-secret" });

    const client = await registerClient({
      registrationEndpoint: REGISTRATION_ENDPOINT,
      redirectUri: REDIRECT_URI,
      scope: "read write",
    });

    expect(client).toEqual({ clientId: "scoped", clientSecret: "fixture-secret" });
    expect(requests[0]!.body.scope).toBe("read write");
  });
});

describe("registration endpoint URL policy", () => {
  test("a plaintext remote registration endpoint is never posted to", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });

    await expect(
      registerClient({
        registrationEndpoint: "http://auth.example.test/register",
        redirectUri: REDIRECT_URI,
        scope: undefined,
      }),
    ).rejects.toThrow(
      "the registration endpoint is not allowed: plain http is allowed only on a loopback host",
    );
    expect(requests).toHaveLength(0);
  });
});

describe("client selection", () => {
  test("a server that fetches client metadata by URL gets the document URL, with no registration", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });

    const client = await resolveOAuthClient({
      serverName: "fixture",
      metadata: { ...METADATA, clientIdMetadataDocumentSupported: true },
      redirectUri: REDIRECT_URI,
      scope: "read",
    });

    expect(client).toEqual({ clientId: OAUTH_CLIENT_METADATA_URL });
    expect(requests).toHaveLength(0);
  });

  test("a server without client metadata by URL gets a dynamic registration", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });

    const client = await resolveOAuthClient({
      serverName: "fixture",
      metadata: METADATA,
      redirectUri: REDIRECT_URI,
      scope: undefined,
    });

    expect(client).toEqual({ clientId: "registered-client" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://auth.example.test/register");
  });

  test("a metadata document is preferred over a dynamic registration", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });

    const both = await resolveOAuthClient({
      serverName: "fixture",
      metadata: { ...METADATA, clientIdMetadataDocumentSupported: true },
      redirectUri: REDIRECT_URI,
      scope: undefined,
    });

    expect(both).toEqual({ clientId: OAUTH_CLIENT_METADATA_URL });
    expect(requests).toHaveLength(0);
  });

  test("a server offering neither is never sent an invented client id", async () => {
    const requests = captureRegistration({ client_id: "registered-client" });
    const { registrationEndpoint: _omitted, ...withoutRegistration } = METADATA;

    await expect(
      resolveOAuthClient({
        serverName: "fixture",
        metadata: withoutRegistration,
        redirectUri: REDIRECT_URI,
        scope: undefined,
      }),
    ).rejects.toThrow(
      'fixture\'s authorization server accepts neither a client metadata document nor dynamic registration. Register otherside with that server and set "oauth": { "clientId": "…" } for fixture in its MCP config.',
    );
    expect(requests).toHaveLength(0);
  });

  test("the client id is the URL the site publishes the document at", () => {
    expect(OAUTH_CLIENT_METADATA_URL).toBe("https://othersidecli.com/oauth/client-metadata.json");
  });
});
