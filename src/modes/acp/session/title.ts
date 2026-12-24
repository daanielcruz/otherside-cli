import { appendAiTitle, composeSessionTitle } from "@/engine/session/index.ts";
import { loadCustomSessionTitle } from "@/engine/session/title/store.ts";
import type { ProtocolClient, ProtocolObject } from "@/modes/acp/protocol/types.ts";
import type { OpenSession } from "./types.ts";

export function publishSessionTitle(
  client: ProtocolClient,
  sessionId: string,
  title: string,
): Promise<void> {
  return client.notify("session/update", {
    sessionId,
    update: { sessionUpdate: "session_info_update", title },
  });
}

/** The name the session's user gave it in any client, so the client that continues it shows it. */
export async function renamedTitleMeta(opened: OpenSession): Promise<ProtocolObject> {
  const title = await loadCustomSessionTitle(opened.session.id);
  return title === null ? {} : { "otherside/renamedTitle": title };
}

/**
 * Names a session after its first prompt, the way the terminal does, off the turn's
 * path: the title is stored as the generated title and published to the client. A
 * failed attempt leaves the next prompt to try again.
 */
export function titleSession(opened: OpenSession, text: string, client: ProtocolClient): void {
  if (opened.titleAttempted) return;
  opened.titleAttempted = true;
  const { session, broker } = opened;
  const sessionId = session.id;
  const route = broker.read();
  void composeSessionTitle(
    {
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      fastMode: route.fastMode,
      permissionMode: route.permissionMode,
      sessionId,
      cwd: session.cwd,
    },
    text,
  )
    .then(async (title) => {
      if (title === null) {
        opened.titleAttempted = false;
        return;
      }
      await appendAiTitle(session.storageCwd, sessionId, title);
      await publishSessionTitle(client, sessionId, title);
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `ACP session title: ${error instanceof Error ? error.message : "Title failed"}\n`,
      );
    });
}
