/** Which evidence named a project's directory, strongest first. */
export const DIRECTORY_EVIDENCE = ["session-cwd", "config-key", "probe", "none"] as const;
export type DirectoryEvidence = (typeof DIRECTORY_EVIDENCE)[number];

const DIRECTORY_EVIDENCE_SET: ReadonlySet<string> = new Set(DIRECTORY_EVIDENCE);

export function isDirectoryEvidence(value: unknown): value is DirectoryEvidence {
  return typeof value === "string" && DIRECTORY_EVIDENCE_SET.has(value);
}
