export const MEMORY_SCOPES = ["managed", "user", "project", "local", "automem"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

const MEMORY_SCOPE_SET: ReadonlySet<string> = new Set(MEMORY_SCOPES);

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === "string" && MEMORY_SCOPE_SET.has(value);
}

export interface MemoryFile {
  path: string;
  content: string;
  scope: MemoryScope;
  /** The instruction file whose `@` import pulled this one in. */
  parent?: string;
  /** Path globs a conditional rule applies to; absent for unconditional files. */
  globs?: string[];
}
