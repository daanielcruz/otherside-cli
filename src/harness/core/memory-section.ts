import type { MemoryFile, MemoryScope } from "@/kernel/std/types/memory.ts";

export const PREAMBLE =
  "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.";

const SCOPE_DESCRIPTIONS: Record<MemoryScope, string> = {
  managed: " (organization-managed policy instructions)",
  user: " (user's private global instructions for all projects)",
  project: " (project instructions, checked into the codebase)",
  local: " (user's private project instructions, not checked in)",
  automem: " (user's auto-memory, persists across conversations)",
};

export function describeScope(scope: MemoryScope): string {
  return SCOPE_DESCRIPTIONS[scope];
}

export function renderMemoryFileEntry(
  file: Pick<MemoryFile, "path" | "scope" | "content">,
): string {
  return `Contents of ${file.path}${describeScope(file.scope)}:\n\n${file.content}`;
}

export function renderMemorySection(files: MemoryFile[]): string | null {
  if (files.length === 0) return null;
  const wrapped = files.map(renderMemoryFileEntry);
  return `# otherside\n${PREAMBLE}\n\n${wrapped.join("\n\n")}`;
}
