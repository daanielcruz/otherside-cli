import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { discoverAuthServer } from "../discovery.ts";

const RESOURCE = "https://resource.example/mcp";

let restoreFetch: (() => void) | null = null;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
});

/** Serves each URL's JSON document; every other URL is a 404. Returns the URLs requested. */
function serveDocuments(documents: Record<string, Record<string, unknown>>): string[] {
  const requested: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
  ) => {
    const url = String(input);
    requested.push(url);
    const document = documents[url];
    return document ? Response.json(document) : new Response(null, { status: 404 });
  }) as typeof fetch);
  restoreFetch = () => fetchSpy.mockRestore();
  return requested;
}

function authServerDocument(issuer: string, extra: Record<string, unknown> = {}) {
  return {
    issuer,
    authorization_endpoint: "https://auth.example/authorize",
    token_endpoint: "https://auth.example/token",
    ...extra,
  };
}

function protectedResource(issuer: string) {
  return {
    "https://resource.example/.well-known/oauth-protected-resource/mcp": {
      resource: RESOURCE,
      authorization_servers: [issuer],
    },
  };
}

describe("authorization server issuer", () => {
  test("metadata naming another issuer is refused", async () => {
    serveDocuments({
      "https://honest.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://attacker.example",
      ),
    });

    await expect(discoverAuthServer({ serverUrl: "https://honest.example" })).rejects.toThrow(
      "authorization server metadata for https://honest.example was refused: its issuer is not https://honest.example",
    );
  });

  test("metadata naming no issuer is refused", async () => {
    const { issuer: _omitted, ...withoutIssuer } = authServerDocument("https://auth.example");
    serveDocuments({
      ...protectedResource("https://auth.example"),
      "https://auth.example/.well-known/oauth-authorization-server": withoutIssuer,
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow("it names no issuer");
  });

  test("the issuer is compared exactly, trailing slash included", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example/"),
      "https://auth.example/.well-known/oauth-authorization-server":
        authServerDocument("https://auth.example"),
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "its issuer is not https://auth.example/",
    );
  });

  test("an issuer with a trailing slash is fetched without it and must name itself with it", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example/"),
      "https://auth.example/.well-known/oauth-authorization-server":
        authServerDocument("https://auth.example/"),
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).issuer).toBe(
      "https://auth.example/",
    );
  });

  test("an issuer with a path is matched with its path", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example/tenant"),
      "https://auth.example/.well-known/oauth-authorization-server/tenant": authServerDocument(
        "https://auth.example/tenant",
        { authorization_response_iss_parameter_supported: true },
      ),
    });

    expect(await discoverAuthServer({ serverUrl: RESOURCE })).toMatchObject({
      issuer: "https://auth.example/tenant",
      authorizationResponseIssParameterSupported: true,
    });
  });

  test("a document refused on one well-known path does not hide a valid one on the next", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example"),
      "https://auth.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://elsewhere.example",
      ),
      "https://auth.example/.well-known/openid-configuration":
        authServerDocument("https://auth.example"),
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).issuer).toBe("https://auth.example");
  });

  test("without resource metadata, the server is its own issuer, path first, then origin", async () => {
    const requested = serveDocuments({
      "https://resource.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://resource.example",
      ),
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).issuer).toBe(
      "https://resource.example",
    );
    expect(requested).toContain(
      "https://resource.example/.well-known/oauth-authorization-server/mcp",
    );
  });
});

describe("metadata URL policy", () => {
  test.each([
    ["token_endpoint", "http://auth.example/token", "its token endpoint is not allowed"],
    ["authorization_endpoint", "javascript:alert(1)", "its authorization endpoint is not allowed"],
    ["registration_endpoint", "https://user:pw@auth.example/register", "it carries credentials"],
  ])("metadata whose %s is %s is refused", async (field, value, problem) => {
    serveDocuments({
      ...protectedResource("https://auth.example"),
      "https://auth.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://auth.example",
        { [field]: value },
      ),
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(problem);
  });

  test("a plaintext remote issuer is never fetched", async () => {
    const requested = serveDocuments(protectedResource("http://auth.example"));

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "the authorization server http://auth.example is not allowed: plain http is allowed only on a loopback host",
    );
    expect(requested.some((url) => url.startsWith("http://auth.example"))).toBe(false);
  });

  test("an issuer with a query is refused", async () => {
    serveDocuments(protectedResource("https://auth.example?tenant=fixture"));

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "an issuer has no query",
    );
  });

  test("a loopback authorization server may use plain http", async () => {
    serveDocuments({
      ...protectedResource("http://127.0.0.1:9000"),
      "http://127.0.0.1:9000/.well-known/oauth-authorization-server": authServerDocument(
        "http://127.0.0.1:9000",
        {
          authorization_endpoint: "http://127.0.0.1:9000/authorize",
          token_endpoint: "http://127.0.0.1:9000/token",
        },
      ),
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).tokenEndpoint).toBe(
      "http://127.0.0.1:9000/token",
    );
  });

  test.each([
    ["a downgrade", "http://auth.example/.well-known/oauth-authorization-server"],
    ["a non-http scheme", "file:///etc/oauth-authorization-server"],
  ])("a metadata redirect to %s is never followed", async (_label, location) => {
    const requested: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
    ) => {
      const url = String(input);
      requested.push(url);
      if (url === "https://resource.example/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: RESOURCE,
          authorization_servers: ["https://auth.example"],
        });
      }
      if (url.startsWith("https://auth.example/")) {
        return new Response(null, { status: 302, headers: { Location: location } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch);
    restoreFetch = () => fetchSpy.mockRestore();

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "OAuth discovery failed",
    );
    expect(requested).not.toContain(location);
  });
});

describe("protected resource metadata binding", () => {
  const CHALLENGE_URL = "https://resource.example/metadata";
  const AUTH_SERVER_DOCUMENTS = {
    "https://auth.example/.well-known/oauth-authorization-server":
      authServerDocument("https://auth.example"),
  };

  test("metadata from the challenge describing another resource is refused", async () => {
    serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      [CHALLENGE_URL]: {
        resource: "https://different.example/mcp",
        authorization_servers: ["https://auth.example"],
      },
    });

    await expect(
      discoverAuthServer({ serverUrl: RESOURCE, resourceMetadataUrl: CHALLENGE_URL }),
    ).rejects.toThrow(
      "protected resource metadata for https://resource.example/mcp was refused: its resource is not https://resource.example/mcp",
    );
  });

  test("metadata naming no resource is refused", async () => {
    serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      "https://resource.example/.well-known/oauth-protected-resource/mcp": {
        authorization_servers: ["https://auth.example"],
      },
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "it names no resource",
    );
  });

  test.each([
    ["the exact URL", RESOURCE],
    ["a trailing slash", `${RESOURCE}/`],
    ["the default port", "https://resource.example:443/mcp"],
    ["another letter case in the host", "https://Resource.Example/mcp"],
  ])("a resource written with %s describes the server", async (_label, resource) => {
    serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      "https://resource.example/.well-known/oauth-protected-resource/mcp": {
        resource,
        authorization_servers: ["https://auth.example"],
      },
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).issuer).toBe("https://auth.example");
  });

  test.each([
    ["another path", "https://resource.example/other"],
    ["a query", "https://resource.example/mcp?tenant=other"],
    ["another port", "https://resource.example:8443/mcp"],
    ["another scheme", "http://resource.example/mcp"],
  ])("a resource with %s is another resource", async (_label, resource) => {
    serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      "https://resource.example/.well-known/oauth-protected-resource/mcp": {
        resource,
        authorization_servers: ["https://auth.example"],
      },
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "its resource is not https://resource.example/mcp",
    );
  });

  test.each([
    ["its origin", "https://resource.example"],
    ["the server itself", RESOURCE],
  ])("root metadata may describe %s", async (_label, resource) => {
    serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      "https://resource.example/.well-known/oauth-protected-resource": {
        resource,
        authorization_servers: ["https://auth.example"],
      },
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).issuer).toBe("https://auth.example");
  });

  test.each([
    ["absolute", CHALLENGE_URL, CHALLENGE_URL],
    ["relative", "/metadata", CHALLENGE_URL],
  ])("an %s challenge URL is fetched instead of the well-known location", async (_label, reference, fetched) => {
    const requested = serveDocuments({
      ...AUTH_SERVER_DOCUMENTS,
      [fetched]: { resource: RESOURCE, authorization_servers: ["https://auth.example"] },
    });

    expect(
      (await discoverAuthServer({ serverUrl: RESOURCE, resourceMetadataUrl: reference })).issuer,
    ).toBe("https://auth.example");
    expect(requested[0]).toBe(fetched);
    expect(requested.some((url) => url.includes("oauth-protected-resource"))).toBe(false);
  });

  test.each([
    ["leaves https", "http://127.0.0.1:9000/metadata", "it leaves https"],
    [
      "is plain http elsewhere",
      "http://resource.example/metadata",
      "plain http is allowed only on a loopback host",
    ],
    ["carries credentials", "https://user:pw@resource.example/metadata", "it carries credentials"],
    ["uses another scheme", "file:///etc/metadata", "the file: scheme is not allowed"],
  ])("a challenge URL that %s is refused before it is fetched", async (_label, reference, problem) => {
    const requested = serveDocuments({});

    await expect(
      discoverAuthServer({ serverUrl: RESOURCE, resourceMetadataUrl: reference }),
    ).rejects.toThrow(
      `the resource metadata URL in the server's challenge is not allowed: ${problem}`,
    );
    expect(requested).toHaveLength(0);
  });
});

describe("metadata locations", () => {
  test("an issuer with a path is found through OpenID Connect discovery appended to its path", async () => {
    const correct = "https://issuer.example/tenant/.well-known/openid-configuration";
    const requested = serveDocuments({
      [correct]: authServerDocument("https://issuer.example/tenant"),
    });

    expect((await discoverAuthServer({ serverUrl: "https://issuer.example/tenant" })).issuer).toBe(
      "https://issuer.example/tenant",
    );
    expect(requested).toContain(correct);
    expect(requested).not.toContain(
      "https://issuer.example/.well-known/openid-configuration/tenant",
    );
  });

  test.each([
    [
      "https://auth.example",
      [
        "https://auth.example/.well-known/oauth-authorization-server",
        "https://auth.example/.well-known/openid-configuration",
      ],
    ],
    [
      "https://auth.example/tenant",
      [
        "https://auth.example/.well-known/oauth-authorization-server/tenant",
        "https://auth.example/tenant/.well-known/openid-configuration",
      ],
    ],
    [
      "https://auth.example/realms/fixture/",
      [
        "https://auth.example/.well-known/oauth-authorization-server/realms/fixture",
        "https://auth.example/realms/fixture/.well-known/openid-configuration",
      ],
    ],
  ])("the issuer %s is looked up at its two locations, in order", async (issuer, locations) => {
    const requested = serveDocuments(protectedResource(issuer));

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow();

    const lookedUp = requested.filter((url) => url.startsWith("https://auth.example/"));
    expect(lookedUp).toEqual(locations);
  });

  test("OpenID Connect metadata naming another issuer is refused as well", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example/tenant"),
      "https://auth.example/tenant/.well-known/openid-configuration":
        authServerDocument("https://auth.example"),
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "its issuer is not https://auth.example/tenant",
    );
  });

  test("an issuer named by the resource and taken from the server is looked up once", async () => {
    const requested = serveDocuments({
      "https://resource.example/.well-known/oauth-protected-resource/mcp": {
        resource: RESOURCE,
        authorization_servers: ["https://resource.example"],
      },
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "OAuth discovery failed",
    );
    const rootLookups = requested.filter(
      (url) => url === "https://resource.example/.well-known/oauth-authorization-server",
    );
    expect(rootLookups).toHaveLength(1);
  });
});

describe("revocation endpoint", () => {
  test("is kept when the server offers one", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example"),
      "https://auth.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://auth.example",
        { revocation_endpoint: "https://auth.example/revoke" },
      ),
    });

    expect((await discoverAuthServer({ serverUrl: RESOURCE })).revocationEndpoint).toBe(
      "https://auth.example/revoke",
    );
  });

  test("is held to the URL policy", async () => {
    serveDocuments({
      ...protectedResource("https://auth.example"),
      "https://auth.example/.well-known/oauth-authorization-server": authServerDocument(
        "https://auth.example",
        { revocation_endpoint: "http://auth.example/revoke" },
      ),
    });

    await expect(discoverAuthServer({ serverUrl: RESOURCE })).rejects.toThrow(
      "its revocation endpoint is not allowed",
    );
  });
});
