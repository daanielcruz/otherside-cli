import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ULTRACODE_ENTER_FULL } from "@/engine/queue/runtime/markers.ts";
import { openTurnPrompt } from "@/engine/queue/runtime/turn/turn-opening.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { Session } from "@/engine/session/record/state.ts";
import { revokeLastUnansweredUserMessage } from "@/engine/session/revoke.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const SUBMISSION = "submission-under-test";
const INBOX = "[inbox from worker-1]\nbuild finished";

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "turn-opening-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

async function openSubmittedTurn(options: {
  prompt: string;
  injections: string[];
  config?: Partial<UserConfig>;
  ultracode?: boolean;
}): Promise<Session> {
  const session = new Session("turn-opening-session", root);
  await appendRecord(session, {
    type: "user_message",
    ts: "2026-01-01T00:00:00.000Z",
    content: options.prompt,
    submissionId: SUBMISSION,
  });
  session.pendingUserSubmissionId = SUBMISSION;
  const injections = makeQueue();
  for (const text of options.injections) injections.push(text);
  const host = {
    currentTurnId: null,
    injections,
    deps: {
      session,
      config: { memoryRecall: false, ...options.config } as UserConfig,
      broker: {
        read: () => ({ provider: "codex", model: "<model>", ultracode: options.ultracode }),
      },
    },
  } as unknown as TurnLoopHost;
  openTurnPrompt({
    host,
    userInput: options.prompt,
    directive: undefined,
    turnStartPushedMessages: false,
    abortSignal: new AbortController().signal,
  });
  return session;
}

function texts(session: Session): string[] {
  return session.messages.flatMap((message) =>
    message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  );
}

describe("turn opening and submission revocation", () => {
  it("keeps the injections it delivered when the submission is revoked", async () => {
    const session = await openSubmittedTurn({ prompt: "fix it", injections: [INBOX] });
    expect(session.messages.map((message) => message.id)).toEqual([undefined, SUBMISSION]);

    expect(revokeLastUnansweredUserMessage(session, SUBMISSION)).toBe(true);

    expect(texts(session)).toEqual([INBOX]);
  });

  it("revokes reminders that restate the prompt and keeps those reporting a recorded change", async () => {
    const session = await openSubmittedTurn({
      prompt: "fix it",
      injections: [],
      config: { outputStyle: "Proactive", enableWorkflows: true },
      ultracode: true,
    });
    const opened = texts(session);
    expect(opened.some((text) => text.includes(ULTRACODE_ENTER_FULL))).toBe(true);
    expect(opened.some((text) => text.includes("Proactive output style is active"))).toBe(true);

    revokeLastUnansweredUserMessage(session, SUBMISSION);

    expect(texts(session)).toEqual([
      `<system-reminder>\n${ULTRACODE_ENTER_FULL}\n</system-reminder>`,
    ]);
  });
});
