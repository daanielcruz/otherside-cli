import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

interface ScriptedCall {
  id: string;
  name: string;
  input: unknown;
}

/** Each scripted investigation: the tool calls of every model reply, then a text answer. */
const SCRIPTS: Record<string, (argument: string) => ScriptedCall[][]> = {
  "investigate-read": () => [
    [
      { id: "list", name: "ListFiles", input: {} },
      {
        id: "stat",
        name: "GitHistory",
        input: { operation: "diff", range: "base...HEAD", stat: true },
      },
    ],
    [
      { id: "log", name: "GitHistory", input: { operation: "log", range: "base..HEAD" } },
      { id: "read", name: "ReadFile", input: { path: "notes.txt" } },
      { id: "search", name: "SearchFiles", input: { pattern: "changed" } },
    ],
  ],
  "investigate-refused": () => [
    [
      { id: "shell", name: "Bash", input: { command: "touch escaped" } },
      { id: "write", name: "Write", input: { file_path: "escaped", content: "x" } },
      { id: "escape", name: "ReadFile", input: { path: "../outside.txt" } },
      { id: "malformed", name: "GitHistory", input: { operation: "push" } },
    ],
  ],
  "investigate-budget": () => [[wideSearch("first")], [wideSearch("second")]],
  "investigate-greedy": () => [
    [wideSearch("first")],
    [wideSearch("second")],
    [wideSearch("third")],
  ],
  "investigate-stuck": (revision) => [
    [{ id: "stuck", name: "GitHistory", input: { operation: "commit", revision } }],
  ],
};

// Every matching line of a wide file: about a hundred thousand tokens of result.
function wideSearch(id: string): ScriptedCall {
  return { id, name: "SearchFiles", input: { pattern: "needle", maxResults: 1000 } };
}

export async function* investigationStream(
  prompt: string,
  blocks: readonly ContentBlock[],
): AsyncGenerator<ProviderEvent> {
  const results = new Map(
    blocks.flatMap((block) =>
      block.type === "tool_result"
        ? [[block.tool_use_id, { content: block.content, isError: block.is_error === true }]]
        : [],
    ),
  );
  const [name = "", argument = ""] = prompt.split(" ");
  const turns =
    name === "investigate-forever"
      ? [[{ id: `forever-${results.size}`, name: "ListFiles", input: {} }]]
      : (SCRIPTS[name]?.(argument) ?? []);
  const pending = turns.find((calls) => calls.some((call) => !results.has(call.id)));
  if (pending) {
    for (const call of pending) yield { kind: "tool_call_complete", ...call };
    yield { kind: "message_stop", stop_reason: "tool_calls" };
    return;
  }
  yield { kind: "text_delta", text: JSON.stringify(Object.fromEntries(results)) };
  yield { kind: "message_stop", stop_reason: "end_turn" };
}
