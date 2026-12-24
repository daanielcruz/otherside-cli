import { dirname } from "node:path";
import { type SessionWriteError, sessionWriteFailureOf } from "@/engine/session/write-failure.ts";
import { errorMessage } from "@/kernel/std/errno.ts";

interface LocalWriteCause {
  cause: string;
  remedy: string;
}

const WRITABLE_FOLDER = "Make that folder writable";
const FREE_SPACE = "Free some disk space";

// The file system's own codes; anything else is reported with its message.
const LOCAL_WRITE_CAUSES: Readonly<Record<string, LocalWriteCause>> = {
  EACCES: { cause: "permission denied", remedy: WRITABLE_FOLDER },
  EPERM: { cause: "operation not permitted", remedy: WRITABLE_FOLDER },
  EROFS: { cause: "the file system is read-only", remedy: WRITABLE_FOLDER },
  ENOSPC: { cause: "the disk is full", remedy: FREE_SPACE },
  EDQUOT: { cause: "the disk quota is used up", remedy: FREE_SPACE },
};

export interface SessionWriteDescription {
  /** What went wrong and what to do, naming the folder that holds the session file. */
  summary: string;
  /** The write's own error first, then the file, then a rollback that also failed. */
  detail: string;
}

/** How a failed session write reads to the user; null when the error is not one. */
export function describeSessionWriteFailure(error: unknown): SessionWriteDescription | null {
  const failure = sessionWriteFailureOf(error);
  if (!failure) return null;
  return { summary: sessionWriteSummary(failure), detail: sessionWriteDetail(failure) };
}

function sessionWriteSummary(failure: SessionWriteError): string {
  const directory = dirname(failure.path);
  const known = failure.code ? LOCAL_WRITE_CAUSES[failure.code] : undefined;
  if (known) {
    return `The session file in ${directory} could not be written: ${known.cause}. ${known.remedy}.`;
  }
  return `The session file in ${directory} could not be written: ${failure.message}. Check that folder.`;
}

function sessionWriteDetail(failure: SessionWriteError): string {
  const lines = [failure.message, `Session file: ${failure.path}`];
  if (failure.rollbackError !== undefined) {
    lines.push(`Undoing the partial write also failed: ${errorMessage(failure.rollbackError)}`);
  }
  return lines.join("\n");
}
