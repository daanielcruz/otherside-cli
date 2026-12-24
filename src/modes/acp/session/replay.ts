import type { ProtocolClient, ProtocolVersion } from "@/modes/acp/protocol/types.ts";
import { forEachHistoryItem, isOthersideUpdate } from "./history.ts";

/**
 * Sends a saved conversation as session updates, item by item from the transcript.
 * Protocol 1 has no update for what only otherside records, so it receives the
 * standard updates alone.
 */
export async function replayConversation(options: {
  sessionId: string;
  version: ProtocolVersion;
  client: ProtocolClient;
  cwd?: string;
}): Promise<void> {
  const { sessionId, version, client, cwd } = options;
  await forEachHistoryItem({ sessionId, version, cwd, images: "inline" }, async ({ update }) => {
    if (version === 1 && isOthersideUpdate(update)) return;
    await client.notify("session/update", { sessionId, update });
  });
}
