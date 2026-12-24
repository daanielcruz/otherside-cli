import { canonicalProviderId } from "@/kernel/std/types/provider-ids.ts";

/** The jobs whose ordered choices the `jobs` setting holds, each a list of entries. */
export const JOB_LIST_KEYS = [
  "imageParsing",
  "imageGeneration",
  "webSearch",
  "dictation",
  "voiceConversation",
] as const;

export type JobListKey = (typeof JOB_LIST_KEYS)[number];

/** The most choices one job lists, and the longest entry. */
export const MAX_JOB_CHOICES = 16;
export const MAX_JOB_ENTRY_LENGTH = 256;

/** Each job's choices as stored; a job a later build adds is kept as it was written. */
export type JobLists = Partial<Record<string, string[]>>;

function entries(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.length > 0 && entry.length <= MAX_JOB_ENTRY_LENGTH,
  );
  const choices = kept.map((entry) => {
    const prefix = entry.split(/[/:]/, 1)[0] ?? "";
    const provider = canonicalProviderId(prefix);
    return provider && provider !== prefix ? provider + entry.slice(prefix.length) : entry;
  });
  return [...new Set(choices)].slice(0, MAX_JOB_CHOICES);
}

/** The lists a settings file holds; a malformed entry is dropped and the rest of its list kept. */
export function normalizeJobLists(value: unknown): JobLists | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const lists: JobLists = {};
  for (const [job, list] of Object.entries(value)) {
    const kept = entries(list);
    if (kept !== undefined) lists[job] = kept;
  }
  return Object.keys(lists).length > 0 ? lists : undefined;
}
