import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandHookEntry } from "@/kernel/std/types/hook-entry.ts";

export const FIXTURE_CONTEXT = "fixture project context";
export const FIXTURE_REFUSAL = "fixture secret refused";
/** The wrapper the context reaches the model in, after its prompt. */
export const CONTEXT_FRAME = `UserPromptSubmit hook additional context: ${FIXTURE_CONTEXT}`;

/** Hook bodies; each runs after the script has recorded the input it was given. */
export const HOOK_BODY = {
  exitBlock: `console.error(${JSON.stringify(FIXTURE_REFUSAL)}); process.exit(2);`,
  decisionBlock: `console.log(JSON.stringify({ decision: "block", reason: ${JSON.stringify(FIXTURE_REFUSAL)} }));`,
  context: `console.log(JSON.stringify({ additionalContext: ${JSON.stringify(FIXTURE_CONTEXT)} }));`,
  nestedContext: `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ${JSON.stringify(FIXTURE_CONTEXT)} } }));`,
  nonBlockingFailure: 'console.error("fixture warning detail"); process.exit(1);',
  /** Blocks a prompt that mentions a secret and adds context to any other. */
  secretGate: `if (input.prompt.includes("secret")) { console.error(${JSON.stringify(FIXTURE_REFUSAL)}); process.exit(2); }
console.log(JSON.stringify({ additionalContext: ${JSON.stringify(FIXTURE_CONTEXT)} }));`,
} as const;

/** Writes a UserPromptSubmit hook script under `root` and returns its config entry. */
export function writePromptHook(root: string, body: string, timeoutSeconds = 5): CommandHookEntry {
  const path = join(root, "prompt-hook.ts");
  writeFileSync(
    path,
    `import { appendFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(${JSON.stringify(hookInputsPath(root))}, JSON.stringify(input) + "\\n");
${body}`,
  );
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "*",
    command: `${quote(process.execPath)} ${quote(path)}`,
    timeout: timeoutSeconds,
  };
}

/** Every input the hook script was given, in order. */
export function hookInputs(root: string): unknown[] {
  const path = hookInputsPath(root);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function hookInputsPath(root: string): string {
  return join(root, "hook-inputs.jsonl");
}

/** How many times `text` occurs in `haystack`. */
export function occurrences(haystack: string, text: string): number {
  return haystack.split(text).length - 1;
}
