import type { SecretKind } from "./kinds.ts";
import { SECRET_PATTERNS, type SecretPattern } from "./patterns.ts";

/** One credential found in a text: what it is and where its value sits. */
export interface SecretFinding {
  kind: SecretKind;
  value: string;
  start: number;
  end: number;
}

const VALUE_GROUPS = ["value", "quoted", "single", "bare"] as const;

function candidateOf(match: RegExpMatchArray, pattern: SecretPattern): SecretFinding | null {
  const groups = match.groups ?? {};
  const group = VALUE_GROUPS.find((name) => groups[name] !== undefined);
  const value = group === undefined ? match[0] : (groups[group] ?? "");
  const offset = group === undefined ? 0 : match[0].lastIndexOf(value);
  if (value.length === 0 || offset < 0) return null;
  if (pattern.accepts && !pattern.accepts(value, groups)) return null;
  const start = (match.index ?? 0) + offset;
  return { kind: pattern.kind, value, start, end: start + value.length };
}

function overlaps(a: SecretFinding, b: SecretFinding): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Every credential the table recognizes in `text`, in reading order. Where
 * candidates overlap, the earliest wins, then the longest, then the table's order.
 * Pattern detection is not complete: free-form secrets go unrecognized.
 */
export function findSecrets(text: string): SecretFinding[] {
  const candidates: { finding: SecretFinding; rank: number }[] = [];
  SECRET_PATTERNS.forEach((pattern, rank) => {
    for (const match of text.matchAll(pattern.regex)) {
      const finding = candidateOf(match, pattern);
      if (finding) candidates.push({ finding, rank });
    }
  });
  candidates.sort(
    (a, b) =>
      a.finding.start - b.finding.start ||
      b.finding.end - b.finding.start - (a.finding.end - a.finding.start) ||
      a.rank - b.rank,
  );
  const kept: SecretFinding[] = [];
  for (const { finding } of candidates) {
    if (!kept.some((existing) => overlaps(existing, finding))) kept.push(finding);
  }
  return kept;
}

/**
 * `text` with each finding's value replaced by what `replace` returns; a null
 * keeps that value. The same string comes back when nothing changed.
 */
export function maskSecrets(
  text: string,
  replace: (finding: SecretFinding) => string | null,
): string {
  const findings = findSecrets(text);
  if (findings.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const finding of findings) {
    const replacement = replace(finding);
    if (replacement === null) continue;
    out += text.slice(cursor, finding.start) + replacement;
    cursor = finding.end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const PREVIEW_PREFIX = 4;
const MIN_PREVIEWED_LENGTH = 16;

/** A value as a person may see it: its first four characters and its length, never the rest. */
export function previewSecret(value: string): string {
  const length = `(${value.length} chars)`;
  if (value.length < MIN_PREVIEWED_LENGTH) return length;
  return `${value.slice(0, PREVIEW_PREFIX)}… ${length}`;
}
