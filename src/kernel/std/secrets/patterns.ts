import type { SecretKind } from "./kinds.ts";

export interface SecretPattern {
  kind: SecretKind;
  /** Global regex. With a `value` group, only that group is the secret; otherwise the whole match. */
  regex: RegExp;
  /** Rejects a candidate that only looks like this kind (the match's groups are given). */
  accepts?: (value: string, groups: Record<string, string | undefined>) => boolean;
}

// Not preceded by a token character, so a prefix inside a longer word is not a match.
const START = String.raw`(?<![A-Za-z0-9_\-])`;
// Not followed by a token character, so a value is taken whole.
const END = String.raw`(?![A-Za-z0-9_\-])`;

const PLACEHOLDER_WORDS =
  /your|example|placeholder|changeme|change_me|redacted|dummy|sample|xxxx|\*\*\*|\.\.\./i;
const PLACEHOLDER_PASSWORDS = new Set(["password", "pass", "passwd", "secret", "pwd", "token"]);
// A reference to a value rather than a value: `$VAR`, `%VAR%`, `<value>`, `{{ x }}`, `[masked …]`.
const REFERENCE_OPENING = /^[$%<{[(]/;
const DOTTED_IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\(\))?$/;

const SECRET_NAME_PARTS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "credential",
  "credentials",
  "apikey",
  "secretkey",
  "accesskey",
  "privatekey",
]);
// "key" alone names too many ordinary things (a sort key, a map key); it counts beside these.
const KEY_QUALIFIERS = new Set([
  "api",
  "secret",
  "private",
  "access",
  "auth",
  "client",
  "signing",
  "encryption",
  "master",
  "license",
  "service",
  "account",
]);
const NOT_SECRET_NAME_PARTS = new Set(["public", "id", "url", "uri", "path", "file", "name"]);

function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 0);
}

function namesSecret(name: string): boolean {
  const parts = nameParts(name);
  if (parts.some((part) => NOT_SECRET_NAME_PARTS.has(part))) return false;
  if (parts.some((part) => SECRET_NAME_PARTS.has(part))) return true;
  return parts.includes("key") && parts.some((part) => KEY_QUALIFIERS.has(part));
}

function characterClasses(value: string): number {
  return [/[a-z]/, /[A-Z]/, /[0-9]/].filter((pattern) => pattern.test(value)).length;
}

/** Shannon entropy in bits per character. */
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

const MIN_NAMED_VALUE_LENGTH = 8;
const MIN_NAMED_VALUE_ENTROPY = 2.5;

function looksLikeValue(value: string): boolean {
  return (
    !REFERENCE_OPENING.test(value) &&
    !PLACEHOLDER_WORDS.test(value) &&
    !DOTTED_IDENTIFIER.test(value) &&
    !value.includes("process.env")
  );
}

function acceptsNamedValue(value: string, groups: Record<string, string | undefined>): boolean {
  return (
    namesSecret(groups.name ?? "") &&
    value.length >= MIN_NAMED_VALUE_LENGTH &&
    looksLikeValue(value) &&
    characterClasses(value) >= 2 &&
    entropy(value) >= MIN_NAMED_VALUE_ENTROPY
  );
}

function acceptsBasic(value: string): boolean {
  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return /^[\x20-\x7e]+$/.test(decoded) && colon > 0 && colon < decoded.length - 1;
}

function acceptsUrlPassword(value: string): boolean {
  return !PLACEHOLDER_PASSWORDS.has(value.toLowerCase()) && looksLikeValue(value);
}

const MIN_COMMAND_PASSWORD_LENGTH = 4;

/** A value given after an option whose name says it is a secret: `--password x`, `--api-key=x`. */
function acceptsFlagValue(value: string, groups: Record<string, string | undefined>): boolean {
  return (
    namesSecret(groups.name ?? "") &&
    value.length >= MIN_COMMAND_PASSWORD_LENGTH &&
    !value.startsWith("-") &&
    looksLikeValue(value) &&
    !PLACEHOLDER_PASSWORDS.has(value.toLowerCase())
  );
}

function acceptsCommandPassword(value: string): boolean {
  return (
    value.length >= MIN_COMMAND_PASSWORD_LENGTH &&
    !/^\d+$/.test(value) &&
    looksLikeValue(value) &&
    !PLACEHOLDER_PASSWORDS.has(value.toLowerCase())
  );
}

const NAMED_VALUE = String.raw`(?:"(?<quoted>[^"\s]+)"|'(?<single>[^'\s]+)'|(?<bare>[^\s"'\x60\\,;)}\]]+))`;

/**
 * The table every credential check in the client reads. Order breaks ties: where two
 * patterns find the same span, the earlier, more specific one names it.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: "anthropic-key", regex: new RegExp(`${START}sk-ant-[A-Za-z0-9_\\-]{16,}`, "g") },
  {
    kind: "openai-key",
    regex: new RegExp(`${START}sk-(?!ant-)[A-Za-z0-9_\\-]{20,}${END}`, "g"),
    accepts: (value) => /[0-9]/.test(value) && /[A-Za-z]/.test(value.slice(3)),
  },
  { kind: "nvidia-key", regex: new RegExp(`${START}nvapi-[A-Za-z0-9_\\-]{30,}`, "g") },
  { kind: "xai-key", regex: new RegExp(`${START}xai-[A-Za-z0-9]{30,}`, "g") },
  { kind: "google-api-key", regex: new RegExp(`${START}AIza[0-9A-Za-z_\\-]{35}${END}`, "g") },
  { kind: "google-oauth-token", regex: new RegExp(`${START}ya29\\.[0-9A-Za-z_\\-]{20,}`, "g") },
  { kind: "groq-key", regex: new RegExp(`${START}gsk_[A-Za-z0-9]{40,}`, "g") },
  {
    kind: "github-token",
    regex: new RegExp(`${START}(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{40,})`, "g"),
  },
  { kind: "gitlab-token", regex: new RegExp(`${START}glpat-[A-Za-z0-9_\\-]{20,}`, "g") },
  { kind: "slack-token", regex: new RegExp(`${START}xox[abposr]-[A-Za-z0-9\\-]{10,}`, "g") },
  {
    kind: "aws-access-key-id",
    regex: new RegExp(`${START}(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}${END}`, "g"),
  },
  {
    kind: "aws-secret-key",
    regex:
      /aws_?secret_?(?:access_?)?key["']?\s*[:=]\s*["']?(?<value>[A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
  },
  {
    kind: "jwt",
    regex: new RegExp(
      `${START}eyJ[A-Za-z0-9_\\-]{10,}\\.eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}`,
      "g",
    ),
  },
  {
    kind: "private-key",
    regex:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    kind: "url-password",
    regex: /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s:/@"'\\]+:(?<value>[^\s:/@"'\\]+)@/g,
    accepts: acceptsUrlPassword,
  },
  {
    kind: "bearer-token",
    regex: /\bBearer\s+(?<value>[A-Za-z0-9._~+/=-]{8,})/g,
    accepts: (value) => /[0-9]/.test(value) && /[A-Za-z]/.test(value),
  },
  {
    kind: "basic-credentials",
    regex: /\bBasic\s+(?<value>[A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g,
    accepts: acceptsBasic,
  },
  {
    kind: "named-secret",
    regex: new RegExp(
      `(?<![A-Za-z0-9_])(?<name>[A-Za-z_][A-Za-z0-9_.\\-]*)["']?\\s*(?::|=>|=)\\s*${NAMED_VALUE}`,
      "g",
    ),
    accepts: acceptsNamedValue,
  },
  {
    kind: "flag-secret",
    regex: new RegExp(
      `(?<![A-Za-z0-9_\\-])--?(?<name>[A-Za-z][A-Za-z0-9_\\-]*)(?:=|\\s+)${NAMED_VALUE}`,
      "g",
    ),
    accepts: acceptsFlagValue,
  },
  {
    // `curl -u user:password`, `wget --user=u --password=p` is a flag-secret.
    kind: "command-password",
    regex: /(?<![\w-])(?:-u|--user)(?:=|\s+)["']?[^\s:"']+:(?<value>[^\s"']+)/g,
    accepts: acceptsCommandPassword,
  },
  {
    // The MySQL family takes the password glued to `-p`; elsewhere `-p` is a port or a path.
    kind: "command-password",
    regex:
      /\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mariadb|mariadb-dump)\b[^\n|;&]*?\s-p(?<value>[^\s"']+)/g,
    accepts: acceptsCommandPassword,
  },
];
