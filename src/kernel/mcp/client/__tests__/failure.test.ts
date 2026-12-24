import { describe, expect, test } from "bun:test";
import { describeConnectionFailure } from "@/kernel/mcp/client/failure.ts";
import {
  McpConnectionClosedError,
  McpHttpError,
  type McpServerConfig,
} from "@/kernel/mcp/protocol/types.ts";

const SERVER: McpServerConfig = {
  type: "http",
  url: "https://mcp.example.test/mcp/sk-live-PATHSECRET/sse?api_key=QUERYSECRET&team=harborcrew",
  headers: { Authorization: "Bearer HEADERSECRET" },
};

function messageOf(error: unknown, config: McpServerConfig = SERVER): string {
  return describeConnectionFailure("harbor", error, config).message ?? "";
}

describe("a failed connection's text, as the model reads it", () => {
  test("a secret in the configured address path never survives a server's echo", () => {
    const text = messageOf(
      new McpHttpError(
        "MCP http `harbor` initialize → HTTP 404: Cannot POST /mcp/sk-live-PATHSECRET/sse",
        404,
      ),
    );
    expect(text).not.toContain("PATHSECRET");
    expect(text).toContain("Cannot POST");
  });

  test("an echoed address keeps none of its path secret, query or header values", () => {
    const text = messageOf(
      new Error(
        "fetch failed for https://mcp.example.test/mcp/sk-live-PATHSECRET/sse?api_key=QUERYSECRET&team=harborcrew with Bearer HEADERSECRET",
      ),
    );
    for (const secret of ["PATHSECRET", "QUERYSECRET", "harborcrew", "HEADERSECRET"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a percent-encoded path secret is caught in its decoded form too", () => {
    const encoded: McpServerConfig = {
      type: "http",
      url: "https://mcp.example.test/mcp/tok%3Asecret-value/sse",
    };
    expect(messageOf(new Error("Cannot POST /mcp/tok:secret-value/sse"), encoded)).not.toContain(
      "secret-value",
    );
  });

  test("words every address uses stay readable on their own", () => {
    const text = messageOf(new Error("mcp sse stream closed"), {
      type: "http",
      url: "https://mcp.example.test/mcp/sse",
    });
    expect(text).toBe("mcp sse stream closed");
  });

  test("an address made only of common segments leaves the /mcp command readable", () => {
    const text = messageOf(new Error("HTTP 401 (invalid_token) — run `/mcp` to authorize"), {
      type: "http",
      url: "https://resource.example/mcp",
    });
    expect(text).toContain("run `/mcp` to authorize");
  });

  test("address words and query names do not erase prose or tool names", () => {
    const config: McpServerConfig = {
      type: "http",
      url: "https://x.example.test/tools/status?error=timeout",
    };
    const prose = "mcp__tools__status reports tools/status error timeout";
    expect(messageOf(new Error(prose), config)).toBe(prose);
    const echoed = messageOf(new Error(`${prose}; ?error=timeout`), config);
    expect(echoed).toContain(prose);
    expect(echoed).toContain("?error=[REDACTED]");
  });

  test.each([
    "AbCdEfGhIjKlMnOpQrStUv",
    "abc",
  ])("a letters-only header value echoed without its header name is private (%s)", (secret) => {
    const config: McpServerConfig = {
      type: "http",
      url: "https://mcp.example.test/mcp",
      headers: { "X-Api-Key": secret },
    };
    expect(messageOf(new Error(`Rejected ${secret}`), config)).toBe("Rejected [REDACTED]");
  });

  test.each([
    "AbCdEfGhIjKlMnOpQrStUv",
    "abc",
  ])("a letters-only URL password echoed without an address is private (%s)", (secret) => {
    const config: McpServerConfig = {
      type: "http",
      url: `https://fixture:${secret}@mcp.example.test/mcp`,
    };
    expect(messageOf(new Error(`Rejected ${secret}`), config)).toBe("Rejected [REDACTED]");
  });

  test("one- and two-character credentials are masked in context without erasing prose", () => {
    const config: McpServerConfig = {
      type: "http",
      url: "https://u:p@mcp.example.test/mcp",
      headers: { "X-Api-Key": "ab" },
    };
    expect(messageOf(new Error("u p ab"), config)).toBe("u p ab");
    expect(messageOf(new Error("X-Api-Key: ab"), config)).toBe("X-Api-Key: [REDACTED]");
    expect(messageOf(new Error("u:p@mcp.example.test"), config)).not.toContain("u:p");
  });

  test("ordinary diagnostic pairs survive while query fragments and sensitive pairs are masked", () => {
    const diagnostic = "status=503 error=invalid_request error=timeout";
    const text = messageOf(
      new Error(`${diagnostic}; ?a=fictional&error=timeout&status=503; token=fixture-token`),
    );
    expect(text).toContain(diagnostic);
    expect(text).toContain("?a=[REDACTED]&error=[REDACTED]&status=[REDACTED]");
    expect(text).toContain("token=[REDACTED]");
    expect(text).not.toContain("fictional");
    expect(text).not.toContain("fixture-token");
  });

  test.each([
    "sk-host-fictional",
    "q7n4v9c2b8m5x3z6k1r0d4f7",
  ])("credential-like hostname labels are masked in URLs and DNS errors (%s)", (label) => {
    const hostname = `${label}.mcp.example.test`;
    const config: McpServerConfig = { type: "http", url: `https://${hostname}/` };
    for (const echo of [config.url, `getaddrinfo ENOTFOUND ${hostname}`]) {
      const text = messageOf(new Error(echo), config);
      expect(text).not.toContain(label);
      expect(text).toContain("mcp.example.test");
    }
  });

  test("ordinary DNS labels remain readable in URLs and DNS errors", () => {
    const hostname = "production-gateway.mcp.example.test";
    const config: McpServerConfig = { type: "http", url: `https://${hostname}/` };
    expect(messageOf(new Error(`getaddrinfo ENOTFOUND ${hostname}`), config)).toBe(
      `getaddrinfo ENOTFOUND ${hostname}`,
    );
    expect(messageOf(new Error(config.url), config)).toContain(hostname);
  });

  test("fragment and short userinfo echoes are masked only in address contexts", () => {
    const config: McpServerConfig = {
      type: "http",
      url: "https://u:p@mcp.example.test/mcp#fragment",
    };
    const text = messageOf(new Error(`${config.url} #fragment u:p@mcp.example.test`), config);
    expect(text).not.toContain("fragment");
    expect(text).not.toContain("u:p");
    expect(text).toContain("mcp.example.test");
    expect(messageOf(new Error("u p fragment"), config)).toBe("u p fragment");
  });

  test("credential-shaped fragment echoes and decoded credential fields stay private", () => {
    expect(
      messageOf(new Error("invalid fragment sk-fragment-FICTIONAL"), {
        type: "http",
        url: "https://mcp.example.test/mcp#sk-fragment-FICTIONAL",
      }),
    ).not.toContain("sk-fragment-FICTIONAL");
    const config: McpServerConfig = {
      type: "http",
      url: "https://fictional%40user:pass%3Aword@mcp.example.test/mcp/path%2FSECRET",
    };
    const text = messageOf(new Error("fictional@user pass:word path/SECRET path%2FSECRET"), config);
    for (const secret of ["fictional@user", "pass:word", "SECRET"])
      expect(text).not.toContain(secret);
  });

  test.each(["ECONNREFUSED", "ECONNRESET"])("an existing %s prefix is not duplicated", (code) => {
    const message = `${code}: fixture socket failure`;
    expect(
      describeConnectionFailure("harbor", Object.assign(new Error(message), { code })),
    ).toEqual({
      code,
      message,
    });
  });

  test("a cut never splits a character in two", () => {
    const text = messageOf(new Error(`${"x".repeat(499)}\u{1F600}tail`));
    expect(text.isWellFormed()).toBe(true);
    expect(text).toBe(`${"x".repeat(499)}…`);
  });

  test("a lone surrogate the server sent is dropped", () => {
    const text = messageOf(new Error("broken \uD83D here"));
    expect(text.isWellFormed()).toBe(true);
    expect(text).toBe("broken here");
  });
});

describe("a failed connection, in the words the user reads", () => {
  test("a local server that ends before it answers reads as a closed connection", () => {
    expect(
      describeConnectionFailure(
        "quarry",
        new McpConnectionClosedError("MCP server closed while waiting for `initialize`"),
        { type: "stdio", command: "quarry-server", args: [] },
      ),
    ).toEqual({ code: "CONNECTION_CLOSED", message: "Connection closed" });
  });

  test("a refused connection reads under the system code, with the code before its text", () => {
    const refused = Object.assign(
      new Error("Unable to connect. Is the computer able to access the url?"),
      { code: "ConnectionRefused" },
    );
    expect(
      describeConnectionFailure("harbor", refused, {
        type: "http",
        url: "http://127.0.0.1:18736/mcp",
      }),
    ).toEqual({
      code: "ECONNREFUSED",
      message: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
    });
  });
});
