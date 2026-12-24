import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { renderMcpAuth } from "@/ui/panels/mcp/auth-view.ts";
import { initialMcpAuthState } from "@/ui/panels/mcp/authentication.ts";
import { Color } from "@/ui/theme/theme.ts";

const OAUTH_URL =
  "https://auth.example.com/oauth/authorize?response_type=code&client_id=abc123def456&" +
  "redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&scope=openid%20profile%20offline&" +
  "state=9f8e7d6c5b4a3928&code_challenge=Xy1Zab2Cd3Ef4Gh5Ij6Kl7Mn8Op9Qr0St1Uv2Wx&code_challenge_method=S256";
const OSC8_SEQUENCE_RE = /\x1b]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const OSC8_CLOSE_RE = /^\x1b]8;;(?:\x07|\x1b\\)$/;
const WIDTH = 100;
const COPY_HINT = "If your browser doesn't open automatically, copy this URL manually";
const PASTE_HINT =
  "If the redirect page shows a connection error, paste the URL from your browser's address bar:";
const RETURN_HINT = "Return here after authenticating in your browser. Press Esc to go back.";

const originalColorLevel = chalk.level;
beforeAll(() => {
  chalk.level = 3;
});
afterAll(() => {
  chalk.level = originalColorLevel;
});

function plainRows(lines: string[]): string[] {
  return lines.map((line) => stripAnsi(line).trimEnd());
}

function urlRows(lines: string[]): string[] {
  const first = lines.findIndex((line) => stripAnsi(line).includes("https://"));
  const rows = lines.slice(first);
  return rows.slice(
    0,
    rows.findIndex((line) => stripAnsi(line).trim().length === 0),
  );
}

describe("MCP sign-in screen", () => {
  it("opens like every panel: the /mcp line, the accent rule, then its text two columns in", () => {
    const rows = renderMcpAuth(initialMcpAuthState("weather"), WIDTH).map((line) =>
      stripAnsi(line).trimEnd(),
    );
    expect(rows.slice(0, 5)).toEqual([
      "❯ /mcp",
      "",
      "─".repeat(WIDTH),
      "",
      "  Authenticating with weather…",
    ]);
  });

  it("names the server exactly as configured while the flow is starting", () => {
    const rows = plainRows(renderMcpAuth(initialMcpAuthState("weather"), WIDTH));
    const body = rows.join("\n");

    expect(rows).toContain("  Authenticating with weather…");
    expect(body).not.toContain("Weather");
    expect(body).toMatch(/^ {2}\S {2}A browser window will open for authentication$/m);
    expect(rows).toContain(`     ${RETURN_HINT}`);
    expect(body).not.toContain(COPY_HINT);
    expect(body).not.toContain("URL >");
  });

  it("paints the headline in the brand color", () => {
    const lines = renderMcpAuth(initialMcpAuthState("weather"), WIDTH);
    expect(lines).toContain(
      `  ${renderTextWithStyles("Authenticating with weather…", { color: Color.brand })}`,
    );
  });

  it("offers the URL to copy and a field for the redirect URL once the browser is asked to open", () => {
    const state = { ...initialMcpAuthState("weather"), url: OAUTH_URL, pasted: "http://local" };
    const rows = plainRows(renderMcpAuth(state, WIDTH, undefined, { terminalRows: 40 }));
    const body = rows.join("\n");

    expect(rows).toContain(`  ${COPY_HINT} (c to copy)`);
    expect(body).toContain(PASTE_HINT);
    expect(rows).toContain("  URL > http://local▌");
    const pasteHint = rows.findIndex((row) => row.includes(PASTE_HINT));
    expect(rows.slice(pasteHint - 2, pasteHint)).toEqual(["", ""]);
    expect(rows.at(rows.findIndex((row) => row.includes(RETURN_HINT)) - 1)).toBe("");
  });

  it("confirms a copied URL in the success color", () => {
    const state = { ...initialMcpAuthState("weather"), url: OAUTH_URL, urlCopied: true };
    const lines = renderMcpAuth(state, WIDTH, undefined, { terminalRows: 40 });

    expect(plainRows(lines)).toContain(`  ${COPY_HINT} (Copied!)`);
    expect(lines.join("\n")).toContain(renderTextWithStyles("(Copied!)", { color: Color.success }));
  });

  it("keeps the paste cursor in view when the pasted URL is wider than the panel", () => {
    const state = { ...initialMcpAuthState("weather"), url: OAUTH_URL, pasted: OAUTH_URL };
    const row = plainRows(renderMcpAuth(state, 60, undefined, { terminalRows: 40 })).find((line) =>
      line.includes("URL > "),
    );

    expect(row?.endsWith("code_challenge_method=S256▌")).toBe(true);
    expect(row?.length).toBeLessThanOrEqual(60);
  });

  it("carries no key-hint footer; the body says how to leave", () => {
    const rows = plainRows(renderMcpAuth(initialMcpAuthState("weather"), WIDTH));
    expect(rows.join("\n")).not.toMatch(/Esc (cancel|back)/);
  });

  it("links every wrapped fallback row", () => {
    const previous = process.env.FORCE_HYPERLINK;
    process.env.FORCE_HYPERLINK = "1";
    try {
      const rows = urlRows(
        renderMcpAuth({ ...initialMcpAuthState("example"), url: OAUTH_URL }, 44, undefined, {
          terminalRows: 40,
        }),
      );

      expect(rows.map((row) => stripAnsi(row).trim()).join("")).toBe(OAUTH_URL);
      for (const row of rows) {
        const sequences = row.match(OSC8_SEQUENCE_RE) ?? [];
        expect(sequences).toHaveLength(2);
        expect(sequences[0]).toContain(OAUTH_URL);
        expect(sequences[1]).toMatch(OSC8_CLOSE_RE);
      }
    } finally {
      if (previous === undefined) delete process.env.FORCE_HYPERLINK;
      else process.env.FORCE_HYPERLINK = previous;
    }
  });
});
