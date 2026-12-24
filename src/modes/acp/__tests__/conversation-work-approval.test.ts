import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@/engine/session/index.ts";
import { manualApprovalNoticeClock } from "@/engine/voice/__tests__/approval-notice-clock-fixture.ts";
import {
  APPROVAL_NOTICE_COOLDOWN_MS,
  APPROVAL_NOTICE_DELAY_MS,
} from "@/engine/voice/approval-notice.ts";
import type { WorkReply } from "@/engine/voice/conversation/contract.ts";
import { WAITING_FOR_PERMISSION, withdrawSpokenTurnReminder } from "@/engine/voice/spoken-work.ts";
import {
  answer as answerPermission,
  ask as askPermission,
  clear as clearPermissions,
  peek as peekPermission,
} from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { AcpVoiceWork } from "../conversation-work.ts";

const NEVER_CANCELLED = new AbortController().signal;
const APPROVAL_SENTENCE =
  "Only the app, and no spoken word, can settle what the work waits for: an approval to run a command (bun test).";

describe("what the voice is told of a wait while a handed-over prompt runs", () => {
  let root = "";
  let work: AcpVoiceWork | null = null;
  let session: Session | null = null;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "acp-voice-approval-"));
  });

  afterEach(() => {
    work?.dispose();
    work = null;
    if (session) withdrawSpokenTurnReminder(session.id);
    session = null;
    clearPermissions();
    removeScratch(root);
  });

  /** Hands one request over and begins the prompt that carries it. */
  function runningPrompt() {
    const opened = new Session("acp-voice-approval", root);
    session = opened;
    const clock = manualApprovalNoticeClock();
    const replies: WorkReply[] = [];
    let workId = "";
    const voiceWork = new AcpVoiceWork({
      conversationId: "conversation-placeholder",
      session: opened,
      notify: (_method, params) => {
        workId = String(params.workId);
      },
      changed: () => {},
      sessionRunning: () => true,
      approvalNoticeClock: clock,
    });
    work = voiceWork;
    void voiceWork.run(
      { id: "request-placeholder", text: "Run the tests" },
      (reply) => replies.push(reply),
      NEVER_CANCELLED,
    );
    expect(voiceWork.begin(workId, opened.id, "Run the tests")).not.toBeNull();
    return {
      clock,
      work: voiceWork,
      notices: () => replies.filter((reply) => reply.kind === "progress"),
    };
  }

  function askToRunTests(): Promise<unknown> {
    return askPermission({
      toolName: "Bash",
      argsPreview: "bun test",
      input: { command: "bun test" },
      rule: null,
    });
  }

  async function allowNext(): Promise<void> {
    const pending = peekPermission();
    expect(pending).not.toBeNull();
    answerPermission(pending!.id, { decision: "allow", updates: [] });
    await Promise.resolve();
  }

  test("the call hears of an approval only once it outlasts the delay", async () => {
    const { clock, work, notices } = runningPrompt();
    const decision = askToRunTests();
    work.waitChanged(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS - 1);
    expect(notices()).toEqual([]);
    clock.advance(1);
    expect(notices()).toEqual([{ kind: "progress", text: APPROVAL_SENTENCE }]);
    await allowNext();
    await decision;
  });

  test("the call hears nothing of an approval answered inside the delay", async () => {
    const { clock, work, notices } = runningPrompt();
    const decision = askToRunTests();
    work.waitChanged(true);
    await allowNext();
    await decision;
    work.waitChanged(false);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 2);
    expect(notices()).toEqual([]);
  });

  test("the call hears at once of a wait that is not an approval", () => {
    const { work, notices } = runningPrompt();
    work.waitChanged(true);
    expect(notices()).toEqual([{ kind: "progress", text: WAITING_FOR_PERMISSION }]);
  });
});
