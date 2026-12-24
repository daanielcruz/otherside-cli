import type { Session } from "@/engine/session/index.ts";
import {
  RightNoticeKey,
  removePersistent,
  upsertPersistent,
} from "@/store/app-store/right-region-notices.ts";

const WRITE_ERROR_LABELS: Readonly<Record<string, string>> = {
  ENOSPC: "disk full",
  EROFS: "read-only filesystem",
  EDQUOT: "disk quota exceeded",
  ENAMETOOLONG: "path too long",
  EACCES: "permission denied",
  EPERM: "permission denied",
};

/** Pins a warning while the session file refuses writes, and clears it once a write lands. */
export function startTranscriptWriterSubscriber(session: Session): () => void {
  const publish = (): void => {
    const state = session.transcriptWriterHealth.getState();
    if (state === null) {
      removePersistent(RightNoticeKey.transcriptWriter);
      return;
    }
    const label = WRITE_ERROR_LABELS[state.code];
    upsertPersistent({
      key: RightNoticeKey.transcriptWriter,
      text: `Transcript writes are failing (${label ? `${label} — ${state.code}` : state.code})`,
      dimSuffix: " · recent messages may not be saved for resume",
      priority: "high",
    });
  };
  publish();
  const unsubscribe = session.transcriptWriterHealth.subscribe(publish);
  return () => {
    unsubscribe();
    removePersistent(RightNoticeKey.transcriptWriter);
  };
}
