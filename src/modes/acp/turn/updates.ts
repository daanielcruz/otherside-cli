import { isAbsolute, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import { get as getTool } from "@/engine/tools/registry.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type {
  ProtocolClient,
  ProtocolObject,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";

interface ToolPresentation {
  kind: string;
  pathKey?: string;
  lineKey?: string;
  resolveRelative?: boolean;
}

const TOOL_PRESENTATIONS = new Map<string, ToolPresentation>([
  ["Read", { kind: "read", pathKey: "file_path", lineKey: "offset" }],
  ["NotebookRead", { kind: "read", pathKey: "notebook_path" }],
  ["AnalyzeAudio", { kind: "read", pathKey: "file_path" }],
  ["GetGoal", { kind: "read" }],
  ["ListAgents", { kind: "read" }],
  ["CronList", { kind: "read" }],
  ["Edit", { kind: "edit", pathKey: "file_path" }],
  ["Write", { kind: "edit", pathKey: "file_path" }],
  ["MultiEdit", { kind: "edit", pathKey: "file_path" }],
  ["NotebookEdit", { kind: "edit", pathKey: "notebook_path" }],
  ["GenerateImage", { kind: "edit" }],
  ["Bash", { kind: "execute" }],
  ["ComputerUse", { kind: "execute" }],
  ["Monitor", { kind: "execute" }],
  ["TaskStop", { kind: "execute" }],
  ["Grep", { kind: "search" }],
  ["Glob", { kind: "search" }],
  ["ToolSearch", { kind: "search" }],
  ["LSP", { kind: "search", pathKey: "filePath", lineKey: "line", resolveRelative: true }],
  ["WebFetch", { kind: "fetch" }],
  ["WebSearch", { kind: "fetch" }],
  ["PauseGoal", { kind: "think" }],
  ["CronDelete", { kind: "delete" }],
]);

export function toolCallInfo(name: string, input: unknown, cwd?: string): ProtocolObject {
  const presentation = TOOL_PRESENTATIONS.get(getTool(name)?.schema.name ?? name);
  const info: ProtocolObject = { kind: presentation?.kind ?? "other" };
  if (!presentation?.pathKey || !isRecord(input)) return info;
  let path = input[presentation.pathKey];
  if (typeof path !== "string" || !path) return info;
  if (!isAbsolute(path)) {
    if (!presentation.resolveRelative || !cwd) return info;
    path = resolve(cwd, path);
  }
  const line = presentation.lineKey ? input[presentation.lineKey] : undefined;
  info.locations = [
    {
      path,
      ...(typeof line === "number" && Number.isInteger(line) && line > 0 ? { line } : {}),
    },
  ];
  return info;
}

export function toolContent(
  text: string,
  meta: ToolResultMeta | undefined,
  version: ProtocolVersion,
): ProtocolObject[] {
  const content: ProtocolObject[] = [{ type: "content", content: { type: "text", text } }];
  // A command's in-place edits carry no text snapshot, which a v1 diff requires.
  if (meta?.kind === "bash" && meta.edited_paths && version === 2)
    return [
      ...content,
      {
        type: "diff",
        changes: meta.edited_paths.map((path) => ({ operation: "modify", path, fileType: "text" })),
      },
    ];
  if (meta?.kind !== "file_edit") return content;
  if (version === 1)
    return [
      ...content,
      { type: "diff", path: meta.path, oldText: meta.oldText, newText: meta.newText },
    ];
  const file = meta.path.replace(/^[/\\]+/, "");
  const oldPath = meta.oldText === null ? "/dev/null" : `a/${file}`;
  const newPath = `b/${file}`;
  const patch = createTwoFilesPatch(oldPath, newPath, meta.oldText ?? "", meta.newText, "", "");
  return [
    ...content,
    {
      type: "diff",
      changes: [
        { operation: meta.oldText === null ? "add" : "modify", path: meta.path, fileType: "text" },
      ],
      patch: {
        format: "git_patch",
        text: `diff --git ${JSON.stringify(`a/${file}`)} ${JSON.stringify(newPath)}\n${patch}`,
      },
    },
  ];
}

export class TurnUpdates {
  private messageId = crypto.randomUUID();
  readonly tools = new Map<string, { name: string; input: unknown; status: string }>();

  constructor(
    readonly sessionId: string,
    readonly version: ProtocolVersion,
    private readonly client: ProtocolClient,
    private readonly cwd?: string,
  ) {}

  /** Whether a dispatched tool call is still running. */
  get toolsRunning(): boolean {
    return [...this.tools.values()].some((tool) => tool.status === "in_progress");
  }

  send(update: ProtocolObject): Promise<void> {
    return this.client.notify("session/update", { sessionId: this.sessionId, update });
  }

  chunk(
    kind: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk",
    text: string,
    messageId: string = this.messageId,
  ): Promise<void> {
    return this.send({
      sessionUpdate: kind,
      content: { type: "text", text },
      ...(this.version === 2 ? { messageId } : {}),
    });
  }

  async tool(id: string, update: ProtocolObject): Promise<void> {
    const existing = this.tools.get(id);
    const sessionUpdate = this.version === 1 && !existing ? "tool_call" : "tool_call_update";
    const tool = {
      name: typeof update.title === "string" ? update.title : (existing?.name ?? "Tool"),
      input: update.rawInput ?? existing?.input,
      status: typeof update.status === "string" ? update.status : (existing?.status ?? "pending"),
    };
    this.tools.set(id, tool);
    await this.send({
      sessionUpdate,
      toolCallId: id,
      ...toolCallInfo(tool.name, tool.input, this.cwd),
      ...update,
    });
  }

  async event(event: AgentEvent): Promise<void> {
    switch (event.kind) {
      case "message_start":
        this.messageId = crypto.randomUUID();
        return;
      case "text_delta":
        return this.chunk("agent_message_chunk", event.text);
      case "thinking_delta":
        return this.chunk("agent_thought_chunk", event.text);
      case "tool_call_start":
        return this.tool(event.id, {
          title: event.name,
          status: "pending",
          ...(event.input !== undefined ? { rawInput: event.input } : {}),
        });
      case "tool_call_complete":
        return this.tool(event.id, {
          title: event.name,
          status: "pending",
          rawInput: event.input,
        });
      case "tool_dispatch_start":
        return this.tool(event.id, {
          title: event.name,
          status: "in_progress",
          rawInput: event.input,
        });
      // A call that never ran because the user declined another of the response
      // fails with the decline, the result the model read for it.
      case "tool_dispatch_skipped":
        return this.tool(event.id, {
          title: event.name,
          rawInput: event.input,
          status: "failed",
          rawOutput: event.content,
          content: toolContent(event.content, undefined, this.version),
        });
      case "tool_dispatch_complete":
        return this.tool(event.id, {
          status: event.isError ? "failed" : "completed",
          rawOutput: event.content,
          content: toolContent(event.displayContent ?? event.content, event.meta, this.version),
        });
      // The call ends with its background receipt; the work it started reports through activity.
      case "tool_dispatch_backgrounded":
        return this.tool(event.id, {
          status: "completed",
          rawOutput: event.content,
          content: toolContent(event.content, undefined, this.version),
        });
      case "tool_dispatch_progress":
        if (event.progress.kind === "text")
          return this.tool(event.id, {
            content: [{ type: "content", content: { type: "text", text: event.progress.text } }],
          });
        return;
      case "turn_notice":
        return this.chunk("agent_message_chunk", event.text, crypto.randomUUID());
      default:
        return;
    }
  }

  async finishTools(cancelled: boolean): Promise<void> {
    for (const [id, tool] of this.tools) {
      if (tool.status === "completed" || tool.status === "failed") continue;
      await this.tool(id, { status: cancelled && this.version === 2 ? "cancelled" : "failed" });
    }
  }
}

export function stopReason(reason: string): string {
  if (["end_turn", "stop", "stop_sequence", "end_conversation"].includes(reason)) return "end_turn";
  if (["max_tokens", "max_output_tokens", "length"].includes(reason)) return "max_tokens";
  if (reason === "max_turns") return "max_turn_requests";
  if (["refusal", "content_filter"].includes(reason)) return "refusal";
  if (["cancelled", "user-cancel", "interrupted"].includes(reason)) return "cancelled";
  return "end_turn";
}
