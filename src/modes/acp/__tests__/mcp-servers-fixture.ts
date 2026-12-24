import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

function tool(id: string, name: string, input: unknown): ProviderEvent {
  return { kind: "tool_call_complete", id, name, input };
}

function resultOf(blocks: ContentBlock[], id: string): string | undefined {
  const block = blocks.findLast((item) => item.type === "tool_result" && item.tool_use_id === id);
  if (block?.type !== "tool_result") return undefined;
  return typeof block.content === "string" ? block.content : JSON.stringify(block.content);
}

/** The JSON report a `servers` agent ended with, found inside the text that carries it. */
function childReport(text: string): string | null {
  const start = text.indexOf('{"servers-');
  if (start < 0) return null;
  for (let end = text.indexOf("}", start); end >= 0; end = text.indexOf("}", end + 1)) {
    try {
      JSON.parse(text.slice(start, end + 1));
      return text.slice(start, end + 1);
    } catch {}
  }
  return null;
}

/**
 * `servers <tool>...`: searches for `ping` by keyword, selects the named tools, calls each
 * one, then answers with what every step returned. `servers-agent <tool>...` has an
 * agent do the same and answers with the report it ends with.
 */
export async function* serversStream(input: {
  prompt: string;
  blocks: ContentBlock[];
}): AsyncGenerator<ProviderEvent> {
  const { prompt, blocks } = input;
  const [command = "", ...names] = prompt.split(/\s+/);
  const stop: ProviderEvent = { kind: "message_stop", stop_reason: "tool_calls" };
  if (command === "servers-agent") {
    if (resultOf(blocks, "servers-agent") === undefined) {
      yield tool("servers-agent", "Agent", {
        subagent_type: "general-purpose",
        description: "Server tools",
        prompt: `servers ${names.join(" ")}`,
      });
      yield stop;
      return;
    }
    // The agent runs detached; its report arrives in the notification that ends its run.
    const report = blocks
      .flatMap((block) => (block.type === "text" ? [childReport(block.text)] : []))
      .findLast((found) => found !== null);
    if (report) yield { kind: "text_delta", text: report };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  const steps: [string, string, unknown][] = [
    ["servers-search", "ToolSearch", { query: "ping", max_results: 10 }],
    ["servers-select", "ToolSearch", { query: `select:${names.join(",")}`, max_results: 10 }],
    ...names.map((name): [string, string, unknown] => [`servers-call-${name}`, name, {}]),
  ];
  const next = steps.find(([id]) => resultOf(blocks, id) === undefined);
  if (next) {
    yield tool(...next);
    yield stop;
    return;
  }
  const report = Object.fromEntries(steps.map(([id]) => [id, resultOf(blocks, id)]));
  yield { kind: "text_delta", text: JSON.stringify(report) };
  yield { kind: "message_stop", stop_reason: "end_turn" };
}
