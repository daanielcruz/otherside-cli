import { patchSessionRow, sessionModelFields } from "@/backend/app/session/sync/session-api.ts";
import {
  getActiveSyncSessionId,
  registerRemoteSession,
} from "@/backend/app/session/sync/session-status.ts";
import { decodeUserId, loadFreshAuth } from "@/backend/shared/auth.ts";
import type { Device } from "@/backend/shared/device.ts";
import {
  bindSessionOwner,
  isHttpError,
  type RemoteSessionEnd,
  remoteSessionEnd,
} from "@/backend/shared/session-crypto.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";

export type HeartbeatResult =
  | { kind: "ok"; companionOnline: boolean | null }
  | { kind: "reregistered" }
  | { kind: "ended"; end: RemoteSessionEnd }
  | { kind: "skipped" }
  | { kind: "error" };

async function readErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { code?: string; error_code?: string };
    return body.code ?? body.error_code;
  } catch {
    return undefined;
  }
}

export async function sendHeartbeat(
  device: Device,
  session: Session,
  broker: Broker,
  opts?: { sessionId?: string; isLive?: () => boolean; signal?: AbortSignal },
): Promise<HeartbeatResult> {
  const sessionId = opts?.sessionId ?? getActiveSyncSessionId();
  if (!sessionId) return { kind: "skipped" };
  const isLive = (): boolean => session.id === sessionId && (opts?.isLive ? opts.isLive() : true);
  if (!isLive()) return { kind: "skipped" };
  const auth = await loadFreshAuth();
  if (!isLive()) return { kind: "skipped" };
  if (!auth || !bindSessionOwner(sessionId, decodeUserId(auth.accessToken))) {
    return { kind: "skipped" };
  }
  try {
    const res = await patchSessionRow(
      sessionId,
      auth.accessToken,
      { ...sessionModelFields(broker) },
      opts?.signal,
    );
    if (!isLive()) return { kind: "skipped" };
    if (res.status === 404) {
      try {
        await registerRemoteSession(
          device,
          session,
          broker,
          auth.accessToken,
          sessionId,
          opts?.signal,
        );
        return { kind: "reregistered" };
      } catch (err) {
        if (!isLive()) return { kind: "skipped" };
        const end = isHttpError(err) ? remoteSessionEnd(err.errorCode) : null;
        if (end) return { kind: "ended", end };
        return { kind: "error" };
      }
    }
    if (res.status === 410) {
      const end = remoteSessionEnd(await readErrorCode(res));
      if (end) return { kind: "ended", end };
      return { kind: "error" };
    }
    if (!res.ok) return { kind: "error" };
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const companionOnline =
      typeof body?.companion_online === "boolean" ? body.companion_online : null;
    return { kind: "ok", companionOnline };
  } catch {
    return { kind: "error" };
  }
}
