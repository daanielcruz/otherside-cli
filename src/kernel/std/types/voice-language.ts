const LANGUAGE_TAG = /^(?=.{2,16}$)[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const LANGUAGE_TAG_MAX_LENGTH = 16;

/**
 * The BCP-47 tag a call is spoken in, in canonical case ("PT-BR" becomes "pt-BR"), or
 * undefined when the value is not a tag: a language written as a name is never guessed.
 */
export function spokenLanguageTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const written = value.trim();
  if (!LANGUAGE_TAG.test(written)) return undefined;
  const tag = canonicalTag(written);
  return tag !== undefined && tag.length <= LANGUAGE_TAG_MAX_LENGTH ? tag : undefined;
}

function canonicalTag(written: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(written)[0];
  } catch {
    return undefined;
  }
}

/** The tag's language without its region or script: "pt" for "pt-BR". */
export function primaryLanguage(tag: string): string {
  return tag.split("-")[0] ?? tag;
}
