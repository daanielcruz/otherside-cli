import { rewindConversation } from "@/engine/session/rewind.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { originalPrompt } from "@/modes/acp/turn/content.ts";
import type { OpenSession } from "./types.ts";

export async function rewindSession(
  opened: OpenSession,
  messageId: string,
): Promise<ProtocolObject> {
  const { session, agent, broker } = opened;
  const anchor = session.records.find(
    (record) =>
      record.type === "user_message" &&
      record.uuid === messageId &&
      !record.isMeta &&
      !record.modelOnly &&
      !record.isSidechain,
  );
  if (!anchor || anchor.type !== "user_message")
    throw new ProtocolError(
      -32602,
      "The messageId must identify a user message in this conversation.",
    );
  const prompt = originalPrompt(anchor);
  const outcome = await rewindConversation(
    { session, agent, broker, runtimeConfig: agent.deps.config },
    messageId,
  );
  if (!outcome.committed) throw new ProtocolError(-32603, outcome.reason);
  for (const warning of outcome.warnings) process.stderr.write(`${warning}\n`);
  return {
    messageId,
    prompt,
    ...(!outcome.injectionLogCut ? { _meta: { "otherside/injectionLogCut": false } } : {}),
  };
}
