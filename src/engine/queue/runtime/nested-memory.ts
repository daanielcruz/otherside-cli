import { relative } from "node:path";
import {
  type AttachmentRecord,
  appendRecord,
  type InstructionsLoadedAttachment,
  nowIso,
} from "@/engine/session/index.ts";
import { MAIN_SCOPE, readSetContains } from "@/engine/tools/builtins/read/state.ts";
import {
  nestedInstructionsPath,
  nestedInstructionsReminder,
} from "@/harness/reminders/nested-instructions.ts";
import type { InstructionsLoadedCtx } from "@/kernel/hooks/events.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message, ToolCall } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { loadNestedMemoryForPath } from "@/kernel/storage/memory/nested.ts";
import type { MemoryFile, MemoryScope } from "@/kernel/storage/memory/types.ts";
import type { AgentDeps } from "./turn/types.ts";

const HOOK_MEMORY_TYPES: Partial<Record<MemoryScope, InstructionsLoadedCtx["memoryType"]>> = {
  managed: "Managed",
  user: "User",
  project: "Project",
  local: "Local",
};

/** The `instructionsLoaded` memory type of a file's scope; auto-memory is not an instruction file. */
export function hookMemoryType(scope: MemoryScope): InstructionsLoadedCtx["memoryType"] | null {
  return HOOK_MEMORY_TYPES[scope] ?? null;
}

function nestedLoadReason(file: MemoryFile): InstructionsLoadedCtx["loadReason"] {
  if (file.globs !== undefined) return "path_glob_match";
  if (file.parent !== undefined) return "include";
  return "nested_traversal";
}

export function readInstructionsLoaded(attachment: unknown): InstructionsLoadedAttachment | null {
  if (!isRecord(attachment) || attachment.type !== "instructions_loaded") return null;
  const { path, displayPath, content } = attachment;
  if (typeof path !== "string" || typeof displayPath !== "string") return null;
  return {
    type: "instructions_loaded",
    path,
    displayPath,
    ...(typeof content === "string" ? { content } : {}),
  };
}

/** The instruction files already in the conversation, carried by their reminders. */
function filesInConversation(messages: readonly Message[]): Set<string> {
  const paths = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of message.content) {
      if (block.type !== "text") continue;
      const path = nestedInstructionsPath(block.text);
      if (path !== null) paths.add(path);
    }
  }
  return paths;
}

/** The Reads of a batch that came back without an error, in call order. */
function successfulReads(toolCalls: readonly ToolCall[], resultBlocks: readonly ContentBlock[]) {
  return toolCalls.flatMap((call) => {
    if (call.name !== "Read") return [];
    const filePath = (call.input as { file_path?: unknown } | undefined)?.file_path;
    if (typeof filePath !== "string" || filePath.length === 0) return [];
    const result = resultBlocks.find(
      (block) => block.type === "tool_result" && block.tool_use_id === call.id,
    );
    return result?.type === "tool_result" && result.is_error !== true ? [filePath] : [];
  });
}

function fireLoadedHook(deps: AgentDeps, file: MemoryFile, triggerFilePath: string): void {
  const memoryType = hookMemoryType(file.scope);
  if (memoryType === null) return;
  const cwd = deps.session.cwd;
  queueMicrotask(() => {
    void fireConfiguredHooks(deps.config, "instructionsLoaded", {
      kind: "instructionsLoaded",
      ctx: {
        filePath: file.path,
        memoryType,
        loadReason: nestedLoadReason(file),
        triggerFilePath,
        ...(file.globs !== undefined ? { globs: file.globs } : {}),
        ...(file.parent !== undefined ? { parentFilePath: file.parent } : {}),
        sessionId: deps.session.id,
        cwd,
      },
    }).catch(() => {});
  });
}

/**
 * The instruction files the batch's successful Reads pulled in, delivered
 * after the batch's results as one reminder each. A file already in the
 * conversation, or one the agent read itself, is not added again; each one
 * delivered is recorded so it reaches the model and shows its line again on
 * resume.
 */
export function* deliverNestedInstructions(
  deps: AgentDeps,
  toolCalls: readonly ToolCall[],
  resultBlocks: ContentBlock[],
): Generator<AgentEvent> {
  const cwd = deps.session.cwd;
  const delivered = filesInConversation(deps.session.messages);
  for (const triggerFilePath of successfulReads(toolCalls, resultBlocks)) {
    for (const file of loadNestedMemoryForPath(triggerFilePath, cwd)) {
      if (delivered.has(file.path) || readSetContains(MAIN_SCOPE, file.path)) continue;
      delivered.add(file.path);
      resultBlocks.push({
        type: "text",
        text: nestedInstructionsReminder(file.path, file.content),
      });
      const displayPath = relative(cwd, file.path);
      const record: AttachmentRecord = {
        type: "attachment",
        ts: nowIso(),
        attachment: {
          type: "instructions_loaded",
          path: file.path,
          displayPath,
          content: file.content,
        },
      };
      appendRecord(deps.session, record).catch(() => {});
      fireLoadedHook(deps, file, triggerFilePath);
      yield { kind: "instructions_loaded", displayPath };
    }
  }
}
