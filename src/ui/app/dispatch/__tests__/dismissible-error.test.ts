import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendRecord, Session, sessionPathForCwd } from "@/engine/session/index.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { classifyError, classifyProviderError } from "@/engine/transport/errors.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { unsentQueuedInputError } from "@/ui/app/dispatch/dismissible-error.ts";
import { createErrorPanels } from "@/ui/app/dispatch/error-panels.ts";
import { createErrorPanel } from "@/ui/panels/error/string-view.ts";

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dismissible-error-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

/** A read-only session file refuses the append and its rollback, as in a live run. */
async function refusedSessionWrite(): Promise<{ failure: unknown; directory: string }> {
  const session = new Session("read-only-session", "/fixture-workspace");
  await appendRecord(session, {
    type: "user_message",
    ts: "2026-01-01T00:00:00Z",
    content: "kept",
  });
  const path = sessionPathForCwd(session.storageCwd, session.id);
  chmodSync(path, 0o444);
  const failure = await appendRecord(session, {
    type: "user_message",
    ts: "2026-01-01T00:00:01Z",
    content: "refused",
  }).then(
    () => null,
    (error: unknown) => error,
  );
  return { failure, directory: dirname(path) };
}

it("opens dismissible errors with close-only actions even for recovery metadata", () => {
  let opened: { meta: ErrorMeta; onAction: (id: string) => void } | undefined;
  const panels = createErrorPanels({
    overlayStack: {
      open: (_name, props) => {
        opened = props as typeof opened;
      },
    },
  });
  panels.showDismissibleError({
    ...unsentQueuedInputError(new Error("fixture")),
    retryable: true,
    actions: [
      { id: "retry", label: "Retry" },
      { id: "compact", label: "Compact" },
      { id: "switch-model", label: "Switch model" },
    ],
  });
  expect(opened?.meta.actions).toEqual([{ id: "cancel", label: "Dismiss" }]);
  expect(opened?.meta.retryable).toBe(false);
  expect(() => opened?.onAction("cancel")).not.toThrow();
});

it("requires an explicit error-panel action handler", () => {
  expect(() =>
    createErrorPanel(() => {}, { meta: unsentQueuedInputError(new Error("fixture")) }),
  ).toThrow("onAction");
});

describe("a session file the disk refuses", () => {
  it("tells queued input it stayed queued because the session folder refused the write", async () => {
    const { failure, directory } = await refusedSessionWrite();
    const meta = unsentQueuedInputError(failure);
    expect(meta.rawDetail).toStartWith(process.platform === "win32" ? "EPERM" : "EACCES");
    const reason = process.platform === "win32" ? "operation not permitted" : "permission denied";
    expect(meta.summary).toBe(
      `It is still queued: The session file in ${directory} could not be written: ${reason}. Make that folder writable.`,
    );
  });

  it("fails the turn as a local write, never as a provider failure", async () => {
    const { failure, directory } = await refusedSessionWrite();
    const meta = classifyError({
      err: failure,
      decision: classifyProviderError(failure, { attempt: 1 }),
      provider: "zai",
      model: "glm-5.3",
      attempt: 1,
      source: "stream-retry",
    });
    expect(meta.title).toBe("Could not save the session");
    expect(meta.summary).toContain(directory);
    expect(meta.summary).not.toContain("provider");
    expect(meta.rawDetail).toStartWith(process.platform === "win32" ? "EPERM" : "EACCES");
  });
});
