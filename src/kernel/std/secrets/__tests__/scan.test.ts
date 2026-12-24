import { describe, expect, it } from "bun:test";
import { findSecrets, maskSecrets, previewSecret, secretLabel } from "../index.ts";
import type { SecretKind } from "../kinds.ts";

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();
const DIGITS = "0123456789";
const ALNUM = `${LOWER}${UPPER}${DIGITS}`;
const HEX = "0123456789abcdef";

/** Synthetic, deterministic filler: values here are assembled at run time and belong to no one. */
function synthetic(length: number, alphabet = ALNUM, seed = 7): string {
  let state = seed;
  let out = "";
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[(state >>> 16) % alphabet.length];
  }
  return out;
}

/** A prefix split in two so no source line spells a credential's real opening. */
function prefix(...parts: string[]): string {
  return parts.join("");
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

const anthropicKey = `${prefix("sk-", "ant-")}api03-${synthetic(48, ALNUM, 1)}`;
const openaiKey = `${prefix("sk-", "proj-")}${synthetic(40, ALNUM, 2)}`;
const nvidiaKey = `${prefix("nv", "api-")}${synthetic(60, ALNUM, 3)}`;
const xaiKey = `${prefix("xa", "i-")}${synthetic(48, ALNUM, 4)}`;
const googleKey = `${prefix("AI", "za")}${synthetic(35, ALNUM, 5)}`;
const googleToken = `${prefix("ya", "29.")}${synthetic(40, ALNUM, 6)}`;
const groqKey = `${prefix("gs", "k_")}${synthetic(52, ALNUM, 8)}`;
const githubToken = `${prefix("gh", "p_")}${synthetic(36, ALNUM, 9)}`;
const githubFineToken = `${prefix("github", "_pat_")}${synthetic(22, ALNUM, 10)}_${synthetic(59, ALNUM, 11)}`;
const gitlabToken = `${prefix("gl", "pat-")}${synthetic(20, ALNUM, 12)}`;
const slackToken = `${prefix("xo", "xb-")}${synthetic(11, DIGITS, 13)}-${synthetic(24, ALNUM, 14)}`;
const awsKeyId = `${prefix("AK", "IA")}${synthetic(16, `${UPPER}${DIGITS}`, 15)}`;
const awsSecret = synthetic(40, `${ALNUM}/+`, 16);
const jwt = `${prefix("ey", "J")}${synthetic(20, ALNUM, 17)}.${prefix("ey", "J")}${synthetic(30, ALNUM, 18)}.${synthetic(43, ALNUM, 19)}`;
const pemBody = synthetic(64, `${ALNUM}/+`, 20);
const pemBlock = `${prefix("-----BEGIN ", "RSA PRIVATE KEY-----")}\n${pemBody}\n${pemBody}\n${prefix("-----END ", "RSA PRIVATE KEY-----")}`;
const urlPassword = synthetic(14, ALNUM, 21);
const bearerValue = synthetic(32, ALNUM, 22);
const basicValue = base64(`deploy:${synthetic(12, ALNUM, 23)}`);
const namedValue = synthetic(24, ALNUM, 24);

interface Positive {
  name: string;
  text: string;
  kind: SecretKind;
  value: string;
}

const POSITIVES: Positive[] = [
  {
    name: "Anthropic key",
    text: `export KEY=${anthropicKey}`,
    kind: "anthropic-key",
    value: anthropicKey,
  },
  { name: "OpenAI key", text: `using ${openaiKey} now`, kind: "openai-key", value: openaiKey },
  { name: "NVIDIA key", text: `nv: ${nvidiaKey}`, kind: "nvidia-key", value: nvidiaKey },
  { name: "xAI key", text: `(${xaiKey})`, kind: "xai-key", value: xaiKey },
  { name: "Google API key", text: `k ${googleKey} `, kind: "google-api-key", value: googleKey },
  {
    name: "Google OAuth token",
    text: `tok ${googleToken}`,
    kind: "google-oauth-token",
    value: googleToken,
  },
  { name: "Groq key", text: `"${groqKey}"`, kind: "groq-key", value: groqKey },
  { name: "GitHub token", text: `push ${githubToken}`, kind: "github-token", value: githubToken },
  {
    name: "GitHub fine-grained token",
    text: githubFineToken,
    kind: "github-token",
    value: githubFineToken,
  },
  { name: "GitLab token", text: `${gitlabToken} ok`, kind: "gitlab-token", value: gitlabToken },
  { name: "Slack token", text: `slack ${slackToken}`, kind: "slack-token", value: slackToken },
  { name: "AWS access key id", text: `id ${awsKeyId}`, kind: "aws-access-key-id", value: awsKeyId },
  {
    name: "AWS secret key",
    text: `aws_secret_access_key = ${awsSecret}`,
    kind: "aws-secret-key",
    value: awsSecret,
  },
  { name: "JWT", text: `cookie=${jwt};`, kind: "jwt", value: jwt },
  { name: "PEM private key", text: `x\n${pemBlock}\ny`, kind: "private-key", value: pemBlock },
  {
    name: "URL userinfo password",
    text: `postgres://admin:${urlPassword}@db.internal:5432/app`,
    kind: "url-password",
    value: urlPassword,
  },
  {
    name: "Bearer header",
    text: `Authorization: Bearer ${bearerValue}`,
    kind: "bearer-token",
    value: bearerValue,
  },
  {
    name: "Basic header",
    text: `Authorization: Basic ${basicValue}`,
    kind: "basic-credentials",
    value: basicValue,
  },
  {
    name: "named secret, quoted",
    text: `client_secret: "${namedValue}"`,
    kind: "named-secret",
    value: namedValue,
  },
  {
    name: "named secret, env style",
    text: `DB_PASSWORD=${namedValue}`,
    kind: "named-secret",
    value: namedValue,
  },
  {
    name: "named secret, JSON",
    text: `{"apiKey": "${namedValue}"}`,
    kind: "named-secret",
    value: namedValue,
  },
  {
    name: "named secret, 40 hex with a name",
    text: `oauth_token = ${synthetic(40, HEX, 25)}`,
    kind: "named-secret",
    value: synthetic(40, HEX, 25),
  },
];

const NEGATIVES: { name: string; text: string }[] = [
  { name: "a 40-hex git sha alone", text: `commit ${synthetic(40, HEX, 30)}` },
  { name: "a UUID alone", text: "id 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b" },
  { name: "a 64-hex digest alone", text: `sha256 ${synthetic(64, HEX, 31)}` },
  { name: "a placeholder value", text: "API_KEY=your-api-key-here" },
  { name: "a template value", text: "password: ${DB_PASSWORD}" },
  { name: "an environment reference", text: "token = process.env.GITHUB_TOKEN" },
  { name: "a type annotation", text: "password: string;" },
  { name: "a short value", text: "secret = abc123" },
  { name: "a one-class value", text: 'sort_key = "created_at_descending"' },
  { name: "a token count", text: "max_tokens = 409600000" },
  { name: "a tokenizer name", text: 'tokenizer = "cl100k_base"' },
  { name: "a prose sentence", text: "the password is hunter2 for the staging box" },
  { name: "an sk- word without digits", text: "use sk-learn-compatible-estimators-here" },
  { name: "the word Bearer", text: "Authorization: Bearer token" },
  { name: "Basic with plain text", text: "Authorization: Basic realm" },
  { name: "a URL without a password", text: "https://user@example.com/path" },
  { name: "a URL with a placeholder password", text: "postgres://user:password@localhost/db" },
  { name: "a masked marker", text: "token = [masked credential: GitHub token]" },
];

describe("findSecrets", () => {
  for (const positive of POSITIVES) {
    it(`finds ${positive.name}`, () => {
      const findings = findSecrets(positive.text);
      expect(findings.map((finding) => finding.kind)).toEqual([positive.kind]);
      const [finding] = findings;
      expect(finding?.value).toBe(positive.value);
      expect(positive.text.slice(finding?.start, finding?.end)).toBe(positive.value);
    });
  }

  for (const negative of NEGATIVES) {
    it(`leaves ${negative.name}`, () => {
      expect(findSecrets(negative.text)).toEqual([]);
    });
  }

  it("finds an AWS key id and its secret as a pair", () => {
    const text = `AWS_ACCESS_KEY_ID=${awsKeyId}\nAWS_SECRET_ACCESS_KEY=${awsSecret}`;
    expect(findSecrets(text).map((finding) => finding.kind)).toEqual([
      "aws-access-key-id",
      "aws-secret-key",
    ]);
  });

  it("reports one finding where patterns overlap", () => {
    expect(findSecrets(`ANTHROPIC_API_KEY=${anthropicKey}`).map((f) => f.kind)).toEqual([
      "anthropic-key",
    ]);
  });
});

describe("maskSecrets", () => {
  it("replaces each finding's value and keeps the text around it", () => {
    const text = `a ${nvidiaKey} b ${githubToken} c`;
    const masked = maskSecrets(text, (finding) => `[${secretLabel(finding.kind)}]`);
    expect(masked).toBe("a [NVIDIA API key] b [GitHub token] c");
  });

  it("keeps a value the replacer declines", () => {
    const text = `a ${nvidiaKey} b ${githubToken} c`;
    const masked = maskSecrets(text, (finding) => (finding.kind === "github-token" ? null : "[x]"));
    expect(masked).toBe(`a [x] b ${githubToken} c`);
  });

  it("returns the same string when nothing is found", () => {
    const text = "nothing to see";
    expect(maskSecrets(text, () => "[x]")).toBe(text);
  });
});

describe("previewSecret", () => {
  it("shows the first four characters and the length", () => {
    expect(previewSecret(nvidiaKey)).toBe(`nvap… (${nvidiaKey.length} chars)`);
  });

  it("shows only the length of a short value", () => {
    expect(previewSecret("Sh0rtPass1")).toBe("(10 chars)");
  });
});
