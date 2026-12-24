import { existsSync } from "node:fs";
import { join } from "node:path";
import { sessionsRootForCwd } from "@/engine/session/paths.ts";
import { pathComponent } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync, mkdirSecure } from "@/kernel/std/fs/secure-fs.ts";

export const CONVERSATION_ENDED_MESSAGE =
  "Otherside ended the conversation. To continue, please start a new session.";

interface ConversationIdentity {
  id: string;
  cwd: string;
  storageCwd?: string;
  endedByModel?: boolean;
}

function markerPath(identity: ConversationIdentity): string {
  return join(
    sessionsRootForCwd(identity.storageCwd ?? identity.cwd),
    `${pathComponent(identity.id)}.ended`,
  );
}

export function conversationEnded(identity: ConversationIdentity): boolean {
  return identity.endedByModel === true || existsSync(markerPath(identity));
}

export function endConversation(identity: ConversationIdentity): void {
  identity.endedByModel = true;
  mkdirSecure(sessionsRootForCwd(identity.storageCwd ?? identity.cwd), 0o700);
  atomicWriteFileSync(markerPath(identity), "ended\n");
}
