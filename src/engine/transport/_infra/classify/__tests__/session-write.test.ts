import { describe, expect, it } from "bun:test";
import { SessionWriteError } from "@/engine/session/write-failure.ts";
import { classifyError, classifyProviderError } from "@/engine/transport/errors.ts";

const SESSION_FILE = "/fixture-home/projects/-fixture-workspace/session.jsonl";

function errnoError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function turnErrorMeta(err: unknown) {
  return classifyError({
    err,
    decision: classifyProviderError(err, { attempt: 1 }),
    provider: "zai",
    model: "glm-5.3",
    attempt: 1,
    source: "stream-retry",
  });
}

describe("session write failure classification", () => {
  it("reports a refused session file as a local problem naming its folder", () => {
    const meta = turnErrorMeta(
      new SessionWriteError({
        path: SESSION_FILE,
        cause: errnoError("EACCES", `EACCES: permission denied, open '${SESSION_FILE}'`),
        rollbackError: errnoError("EACCES", `EACCES: permission denied, open '${SESSION_FILE}'`),
      }),
    );
    expect(meta.title).toBe("Could not save the session");
    expect(meta.summary).toBe(
      "The session file in /fixture-home/projects/-fixture-workspace could not be written: permission denied. Make that folder writable.",
    );
    expect(meta.providerContext).toBeUndefined();
    expect(meta.rawDetail).toBe(
      [
        `EACCES: permission denied, open '${SESSION_FILE}'`,
        `Session file: ${SESSION_FILE}`,
        `Undoing the partial write also failed: EACCES: permission denied, open '${SESSION_FILE}'`,
      ].join("\n"),
    );
    expect(meta.actions.map((action) => action.id)).toEqual(["retry", "cancel"]);
  });

  it("tells a full disk to free space", () => {
    const meta = turnErrorMeta(
      new SessionWriteError({
        path: SESSION_FILE,
        cause: errnoError("ENOSPC", "ENOSPC: no space left on device, write"),
      }),
    );
    expect(meta.summary).toBe(
      "The session file in /fixture-home/projects/-fixture-workspace could not be written: the disk is full. Free some disk space.",
    );
    expect(meta.rawDetail).not.toContain("Undoing");
  });

  it("finds the session write failure behind a wrapping error", () => {
    const failure = new SessionWriteError({
      path: SESSION_FILE,
      cause: errnoError("EIO", "EIO: i/o error, write"),
    });
    const meta = turnErrorMeta(new Error("turn failed", { cause: failure }));
    expect(meta.title).toBe("Could not save the session");
    expect(meta.summary).toBe(
      "The session file in /fixture-home/projects/-fixture-workspace could not be written: EIO: i/o error, write. Check that folder.",
    );
  });
});
