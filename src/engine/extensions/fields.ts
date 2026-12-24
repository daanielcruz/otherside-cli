import { ExtInvalidInput, fieldRefusal } from "./refusal.ts";
import type { ExtField, ExtInput, ExtPairValue } from "./types.ts";

const TEXT_LIMIT = 4096;
const MULTILINE_LIMIT = 262_144;
const LIST_LIMIT = 256;
const PAIRS_LIMIT = 128;
const PAIR_KEY_LIMIT = 256;
const PAIR_VALUE_LIMIT = 8192;

function isPair(value: unknown): value is ExtPairValue {
  if (value === null || typeof value !== "object") return false;
  const pair = value as Record<string, unknown>;
  return (
    typeof pair.key === "string" &&
    pair.key.length <= PAIR_KEY_LIMIT &&
    (pair.keep === true ||
      (typeof pair.value === "string" && pair.value.length <= PAIR_VALUE_LIMIT))
  );
}

/** The submitted value of a field, refused as a malformed request when its shape is not the field's. */
function submitted(input: ExtInput | undefined, field: ExtField): unknown {
  const value = input?.[field.id];
  if (value === undefined) return undefined;
  const fits =
    field.kind === "toggle"
      ? typeof value === "boolean"
      : field.kind === "list"
        ? Array.isArray(value) &&
          value.length <= LIST_LIMIT &&
          value.every((item) => typeof item === "string" && item.length <= TEXT_LIMIT)
        : field.kind === "pairs"
          ? Array.isArray(value) && value.length <= PAIRS_LIMIT && value.every(isPair)
          : typeof value === "string" &&
            value.length <= (field.kind === "multiline" ? MULTILINE_LIMIT : TEXT_LIMIT);
  if (!fits) throw new ExtInvalidInput();
  return value;
}

/** A one-line value as typed, trimmed; undefined when left empty. */
export function textField(input: ExtInput | undefined, field: ExtField): string | undefined {
  const value = submitted(input, field) as string | undefined;
  const text = field.kind === "multiline" ? value : value?.trim();
  if (text) return text;
  if (!field.optional) throw fieldRefusal(field.id, `${field.label} cannot be empty.`);
  return undefined;
}

export function choiceField(input: ExtInput | undefined, field: ExtField): string | undefined {
  const value = textField(input, field);
  if (value === undefined || field.options?.some((option) => option.value === value)) return value;
  throw fieldRefusal(
    field.id,
    `${field.label} must be one of: ${field.options?.map((option) => option.label).join(", ")}.`,
  );
}

export function listField(input: ExtInput | undefined, field: ExtField): string[] {
  return (submitted(input, field) as string[] | undefined) ?? [];
}

/** Name and value pairs; a name may appear once. */
export function pairsField(input: ExtInput | undefined, field: ExtField): ExtPairValue[] {
  const pairs = (submitted(input, field) as ExtPairValue[] | undefined) ?? [];
  const seen = new Set<string>();
  for (const { key } of pairs) {
    if (!key.trim()) throw fieldRefusal(field.id, `${field.label}: a name cannot be empty.`);
    if (seen.has(key)) throw fieldRefusal(field.id, `${field.label}: ${key} is given twice.`);
    seen.add(key);
  }
  return pairs;
}
