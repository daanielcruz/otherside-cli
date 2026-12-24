import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentSpawnedAgentScope,
  getPermissionProbe,
  runWithPermissionProbe,
  withSpawnedAgentScope,
} from "@/engine/agents/agent-context.ts";
import { clear as clearInbox, registerAgent } from "@/engine/agents/inbox.ts";
import {
  commandForkBusyText,
  commandForkLaunchText,
  readCommandForkLaunch,
} from "@/engine/background/subagents/command-fork-launch.ts";
import type {
  SkillForkInvocation,
  SubagentResult,
} from "@/engine/background/subagents/dispatcher.ts";
import * as realDispatcher from "@/engine/background/subagents/dispatcher.ts";
import { isRootAgentRun } from "@/engine/background/subagents/fork/spawn-depth.ts";
import {
  type BackgroundTask,
  clear as clearTasks,
  list as listTasks,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import { registerBundledSkills } from "@/engine/corpus.ts";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import * as plugins from "@/engine/plugins/registry.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { scriptedProvider } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { TurnKind } from "@/engine/queue/runtime/turn/lifecycle.ts";
import { appendRecord, loadSessionForResume, nowIso, Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { loadSkillFromMarkdown } from "@/engine/skills/loader.ts";
import type { Skill } from "@/engine/skills/registry.ts";
import * as skills from "@/engine/skills/registry.ts";
import { FILE_NOT_READ_MESSAGE } from "@/engine/tools/builtins/read/requirement.ts";
import { SendMessage } from "@/engine/tools/builtins/sendmessage.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { saveRules } from "@/kernel/permissions/persist.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { BrokerHandle, RequestContext } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";

const runRealSkillFork = realDispatcher.dispatchSkillFork;
const dispatchSkillFork = spyOn(realDispatcher, "dispatchSkillFork").mockImplementation(
  (_args: SkillForkInvocation): Promise<SubagentResult> =>
    Promise.resolve({ output: "the fork reported this", isError: false }),
);

afterAll(() => dispatchSkillFork.mockRestore());

const { createRunSkill } = await import("@/engine/background/subagents/skill-runner.ts");

interface Submission {
  text: string;
  additionalContext: string[];
  workflowRequested?: boolean;
}

let workspace = "";
let pluginRoot = "";
let savedConfigDir: string | undefined;

function skillNamed(name: string, body: string, over: Partial<Skill> = {}): Skill {
  return {
    name,
    aliases: [],
    description: "probe",
    whenToUse: "",
    argumentHint: null,
    userInvocable: true,
    modelInvocable: false,
    context: "inline",
    body,
    builtin: false,
    source: "project",
    authorModelLock: false,
    ...over,
  };
}

function harness(route = { provider: "codex", model: "gpt-6.1-terra" }) {
  const submissions: Submission[] = [];
  const forkEvents: ForkEvent[] = [];
  const turnKinds: string[] = [];
  let entries: readonly TranscriptEntry[] = [];
  let resumes = 0;
  let ids = 0;
  const session = new Session("skill-runner-session", workspace);
  const skillAbortRef: MutableRef<AbortController | null> = { current: null };
  const sessionAllowedToolPatterns = new Set<string>();
  const broker = {
    read: () => ({
      ...route,
      effort: "high",
      fastMode: false,
      permissionMode: "default",
    }),
  } as unknown as BrokerHandle;
  const turnGuard = new TurnGuard();
  const runSkill = createRunSkill({
    session,
    broker,
    agent: {
      deps: { config: DEFAULT_CONFIG, session, broker },
      injections: {},
      sessionAllowedToolPatterns,
    } as unknown as Agent,
    setTranscript: (value) => {
      entries = typeof value === "function" ? value(entries) : value;
    },
    skillAbortRef,
    turnGuard,
    runSubmittedTurnRef: {
      current: async (text, opts) => {
        submissions.push({ text, ...opts, additionalContext: opts?.additionalContext ?? [] });
      },
    },
    requestBackgroundResumeRef: {
      current: () => {
        resumes += 1;
      },
    },
    nextTranscriptId: (prefix) => `${prefix}_${++ids}`,
    emitPushEvent: () => {},
    routeForkEvent: (event) => {
      forkEvents.push(event);
    },
    turnLifecycle: {
      beginTurn: (kind: TurnKind) => {
        turnKinds.push(`begin:${kind}`);
      },
      endTurn: (kind: TurnKind) => {
        turnKinds.push(`end:${kind}`);
      },
    },
  });
  return {
    runSkill,
    session,
    sessionAllowedToolPatterns,
    route,
    skillAbortRef,
    turnGuard,
    submissions,
    forkEvents,
    turnKinds,
    entries: () => entries,
    resumes: () => resumes,
  };
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "skill-runner-"));
  pluginRoot = join(workspace, "probe-plugin");
  mkdirSync(join(pluginRoot, "commands"), { recursive: true });
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(workspace, "config");
  skills.clear();
  plugins.clear();
  dispatchSkillFork.mockClear();
});

afterEach(() => {
  skills.clear();
  plugins.clear();
  clearTasks();
  clearInbox();
  backgroundControllers._resetForTests();
  emitQueue._resetForTests();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(workspace);
});

async function editFromDream() {
  registerAllBuiltins();
  skills.register(
    skillNamed("dream", "Update notes.", { context: "fork", forkStart: "conversation" }),
  );
  const h = harness({ provider: "anthropic", model: "claude-mythos-5-2" });
  h.session.messages.push({ role: "user", content: [{ type: "text", text: "Earlier turn" }] });
  h.sessionAllowedToolPatterns.add("Edit");
  h.sessionAllowedToolPatterns.add("Read");
  const file = join(workspace, "notes.txt");
  writeFileSync(file, "before");
  const input = { file_path: file, old_string: "before", new_string: "after" };
  const fake = scriptedProvider([
    [
      { kind: "tool_call_complete", id: "edit", name: "Edit", input },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ],
    "I attempted to update notes.txt without a prior read and received the result of the edit.",
  ]);
  const previous = providers.get("anthropic");
  let response: Message[] = [];
  providers.register({
    ...previous,
    startStreamAttempt: fake.provider.startStreamAttempt,
    translateRequest: (_ctx, messages) => {
      response = messages;
      return {};
    },
  });
  try {
    dispatchSkillFork.mockImplementationOnce(runRealSkillFork);
    await h.runSkill("dream", "", "/dream");
    const fork = await dispatchSkillFork.mock.results[0]?.value;
    expect(fork).toMatchObject({ isError: false });
    const result = response
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool_result" && block.tool_use_id === "edit");
    return { result, contents: readFileSync(file, "utf8") };
  } finally {
    providers.register(previous);
  }
}

describe("a forked command, with agents kept in the foreground", () => {
  let savedSwitch: string | undefined;
  beforeEach(() => {
    savedSwitch = process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND;
    process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
  });
  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND;
    else process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = savedSwitch;
  });

  test("typed /dream can edit an unread file when Read is allowed", async () => {
    expect((await editFromDream()).contents).toBe("after");
  });

  test("runs as a subagent and never as a turn of the main thread", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();

    await h.runSkill("dreamer", "the last week", "/dreamer the last week");

    expect(dispatchSkillFork).toHaveBeenCalledTimes(1);
    const invocation = dispatchSkillFork.mock.calls[0]?.[0];
    expect(invocation?.name).toBe("dreamer");
    expect(invocation?.args).toBe("the last week");
    // The bug this pins: a fork skill submitted as a main turn instead.
    expect(h.submissions).toEqual([]);
  });

  test("shows the typed line, and the fork's words are the session's answer", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();

    await h.runSkill("dreamer", "", "/dreamer");

    expect(h.entries().map((entry) => entry.text)).toEqual(["/dreamer"]);
    const answers = h.session.records.filter((rec) => rec.type === "assistant_message");
    expect(answers.length).toBe(1);
    expect(h.turnKinds).toEqual(["begin:skill", "end:skill"]);
  });

  test("the fork's instructions carry the typed words in place of their placeholder", async () => {
    skills.register(tidySkill());
    const h = harness();

    await h.runSkill("tidy", "keep it short", "/tidy keep it short");

    const body = dispatchSkillFork.mock.calls[0]?.[0]?.body ?? "";
    expect(body).toContain("Tidy the draft. Constraint: keep it short");
    expect(body).not.toContain("$ARGUMENTS");
  });

  test("a command that starts from the conversation hands over the conversation before its line", async () => {
    skills.register(
      skillNamed("dreamer", "Consolidate memories.", {
        context: "fork",
        forkStart: "conversation",
      }),
    );
    const h = harness();
    const earlier: Message = { role: "user", content: [{ type: "text", text: "earlier turn" }] };
    h.session.messages.push(earlier);

    await h.runSkill("dreamer", "", "/dreamer");

    const invocation = dispatchSkillFork.mock.calls[0]?.[0];
    expect(invocation?.forkStart).toBe("conversation");
    expect(invocation?.conversation).toEqual([earlier]);
  });

  test("with no arguments the fork is handed none", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();

    await h.runSkill("dreamer", "", "/dreamer");

    expect(dispatchSkillFork.mock.calls[0]?.[0]?.args).toBe("");
  });

  for (const failurePath of ["thrown", "returned"] as const) {
    test(`persists a ${failurePath} skill request failure once without losing the accepted input`, async () => {
      skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
      const h = harness();
      const failure = new RequestRetryExhaustedError(
        "fixture unavailable",
        {
          source: "stream-retry",
          errorClass: "api-retryable-exhausted",
          modal: false,
          retryable: false,
          title: "Request failed",
          summary: "fixture unavailable",
          rawDetail: "fixture unavailable",
          actions: [],
          providerContext: { provider: "codex", model: "gpt-6.1-terra", status: 503, attempt: 10 },
        },
        new Error("fixture failure"),
      );
      if (failurePath === "thrown") dispatchSkillFork.mockRejectedValueOnce(failure);
      else
        dispatchSkillFork.mockResolvedValueOnce({
          output: "fork error: fixture unavailable",
          isError: true,
          requestError: { message: failure.message, meta: failure.meta },
        });
      await h.runSkill("dreamer", "the last week", "/dreamer the last week");
      expect(h.entries().filter((entry) => entry.kind === "api_error")).toHaveLength(1);
      expect(h.session.records.filter((record) => record.type === "api_error")).toHaveLength(1);
      expect(h.session.records.find((record) => record.type === "api_error")).toMatchObject({
        status: 503,
        attempt: 10,
      });
      const resumed = await loadSessionForResume(h.session.id, workspace);
      const messages = sessionRecordsToMessages(resumed.records);
      expect(JSON.stringify(messages)).toContain("/dreamer the last week");
      expect(JSON.stringify(messages)).not.toContain("fixture unavailable");
      expect(JSON.stringify(h.session.messages)).toContain("/dreamer the last week");
      expect(JSON.stringify(h.session.messages)).not.toContain("fixture unavailable");
      expect(h.turnGuard.active).toBe(false);
      expect(h.resumes()).toBe(1);
    });
  }

  test("an interrupted fork takes back the message it was asked with", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    dispatchSkillFork.mockImplementationOnce(() => {
      h.skillAbortRef.current?.abort("user-cancel");
      return Promise.reject(new Error("aborted"));
    });

    await h.runSkill("dreamer", "", "/dreamer");

    expect(h.session.records.some((rec) => rec.type === "user_message")).toBe(false);
    expect(h.submissions).toEqual([]);
    expect(h.entries().some((entry) => entry.isError === true)).toBe(false);
  });

  test("a fork that ends without reporting completion still has its row ended", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    dispatchSkillFork.mockImplementationOnce((args) => {
      args.ctx.eventSink?.({
        kind: "fork_start",
        forkId: "dream_fork",
        name: "dreamer",
        provider: "codex",
        model: "gpt-6.1-terra",
      });
      h.skillAbortRef.current?.abort("user-cancel");
      return Promise.reject(new Error("aborted"));
    });

    await h.runSkill("dreamer", "", "/dreamer");

    expect(h.forkEvents.map((event) => event.kind)).toEqual(["fork_start", "fork_complete"]);
    // A cancel is not a failure: the row ends without being painted as an error.
    expect(h.forkEvents[1]).toMatchObject({ forkId: "dream_fork", output: "", isError: false });
  });

  test("a fork that reports its own completion is not ended twice", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    dispatchSkillFork.mockImplementationOnce((args) => {
      const base = { forkId: "dream_fork" } as const;
      args.ctx.eventSink?.({
        ...base,
        kind: "fork_start",
        name: "dreamer",
        provider: "codex",
        model: "gpt-6.1-terra",
      });
      args.ctx.eventSink?.({ ...base, kind: "fork_complete", output: "done", isError: false });
      return Promise.resolve({ output: "done", isError: false });
    });

    await h.runSkill("dreamer", "", "/dreamer");

    expect(h.forkEvents.map((event) => event.kind)).toEqual(["fork_start", "fork_complete"]);
  });

  test("an aborted fork does not revoke a subsequent user message submitted after clear", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    let rejectFork!: (err: Error) => void;
    let forkStarted!: () => void;
    const forkStartedPromise = new Promise<void>((resolve) => {
      forkStarted = resolve;
    });
    dispatchSkillFork.mockImplementationOnce(() => {
      forkStarted();
      return new Promise((_, reject) => {
        rejectFork = reject;
      });
    });

    const runPromise = h.runSkill("dreamer", "", "/dreamer");
    await forkStartedPromise;

    h.turnGuard.abort();
    h.skillAbortRef.current?.abort("user-cancel");
    h.session.records.splice(0);
    h.session.messages.splice(0);

    h.turnGuard.begin();
    await appendRecord(h.session, {
      uuid: "fresh-uuid",
      type: "user_message",
      ts: nowIso(),
      content: "fresh prompt after clear",
    });
    h.session.messages.push({
      role: "user",
      content: [{ type: "text", text: "fresh prompt after clear" }],
    });

    rejectFork(new Error("aborted"));
    await runPromise;

    expect(h.session.records.map((r) => ("content" in r ? r.content : null))).toEqual([
      "fresh prompt after clear",
    ]);
    expect(h.session.messages.length).toBe(1);
  });
});

/** A fork that keeps running until the test settles it, as a real one does. */
/** A user's skill as it sits on disk: a fork that takes its words through `$ARGUMENTS`. */
function tidySkill(): Skill {
  return loadSkillFromMarkdown(
    "tidy",
    "---\ndescription: Tidy the text\ncontext: fork\n---\nTidy the draft. Constraint: $ARGUMENTS\n",
    false,
    "user",
  );
}

function holdFork() {
  let settle: (result: SubagentResult) => void = () => {};
  let fail: (error: Error) => void = () => {};
  let invocation: SkillForkInvocation | undefined;
  dispatchSkillFork.mockImplementationOnce((args) => {
    invocation = args;
    return new Promise<SubagentResult>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
  });
  return {
    settle: (result: SubagentResult) => settle(result),
    fail: (error: Error) => fail(error),
    invocation: (): SkillForkInvocation => {
      if (invocation === undefined) throw new Error("the fork never started");
      return invocation;
    },
  };
}

function commandTask(commandName: string): BackgroundTask | undefined {
  return listTasks().find((task) => task.commandName === commandName);
}

function taskNotifications(): string[] {
  return emitQueue
    .peek()
    .flatMap((item) => (item.payload.kind === "task_notification_xml" ? [item.payload.text] : []));
}

const settleLaunch = (): Promise<void> => Bun.sleep(0);

describe("a forked command runs as a background agent named after it", () => {
  test("typed /dream can edit an unread file in the detached fork", async () => {
    expect((await editFromDream()).contents).toBe("after");
    expect(commandTask("dream")?.status).toBe("completed");
  });

  for (const ruleBehavior of ["ask", "deny"] as const) {
    test(`typed /dream honors Read ${ruleBehavior} despite a permissive caller`, async () => {
      const ruleValue = { toolName: "Read", ruleContent: "./notes.txt" };
      await saveRules([{ source: "localSettings", ruleBehavior, ruleValue }], workspace);
      const callerProbe = async () => true;
      await runWithPermissionProbe(callerProbe, async () => {
        const { contents, result } = await editFromDream();
        expect(getPermissionProbe()).toBe(callerProbe);
        expect(result).toMatchObject({
          is_error: true,
          content: expect.stringContaining(FILE_NOT_READ_MESSAGE),
        });
        expect(contents).toBe("before");
      });
    });
  }

  test("a user's forked command starts at the root even when a child delivered the callback", async () => {
    skills.register(skillNamed("dream", "Summarize fixture notes.", { context: "fork" }));
    const h = harness();
    let launchedFromRoot = false;
    dispatchSkillFork.mockImplementationOnce(async ({ ctx }) => {
      launchedFromRoot = isRootAgentRun(ctx);
      return { output: "fixture", isError: !launchedFromRoot };
    });
    await withSpawnedAgentScope(
      {
        agentId: "worker",
        depth: 1,
        parentSessionId: h.session.id,
        agentType: "subagent",
        subagentName: "worker",
      },
      async () => {
        await h.runSkill("dream", "", "/dream");
        expect(currentSpawnedAgentScope()?.agentId).toBe("worker");
      },
    );
    expect(launchedFromRoot).toBe(true);
  });

  test("hands the prompt back at once, without opening a turn of the main thread", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();

    await h.runSkill("dreamer", "", "/dreamer");

    expect(fork.invocation().name).toBe("dreamer");
    expect(h.turnKinds).toEqual([]);
    expect(h.turnGuard.active).toBe(false);
    expect(h.skillAbortRef.current).toBeNull();
    expect(h.submissions).toEqual([]);
    // The next message the user sends is free to become a turn of its own.
    expect(h.turnGuard.begin()).not.toBeNull();
  });

  test("shows up labelled with the command's name, stoppable, with its id on the launch line", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();

    await h.runSkill("dreamer", "the last week", "/dreamer the last week");

    const task = commandTask("dreamer");
    expect(task).toMatchObject({
      kind: "agent",
      agentName: "dreamer",
      agentId: "dreamer",
      description: "/dreamer the last week",
      status: "running",
      isBackgrounded: true,
      lifecycleMode: "detached",
    });
    expect(fork.invocation().forkId).toBe(task?.id);
    expect(backgroundControllers.get(task?.parentToolCallId ?? "")?.taskId).toBe(task?.id);
    expect(h.entries().map((entry) => [entry.kind, entry.text])).toEqual([
      ["user", "/dreamer the last week"],
      ["command_output", commandForkLaunchText({ agentId: task?.id ?? "", name: "dreamer" })],
    ]);
    expect(h.entries().at(-1)?.text).toStartWith(
      `forked into a background agent · dreamer (${task?.id})`,
    );
  });

  test("tells the conversation where the work went, so the model does not take it up", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    holdFork();

    await h.runSkill("dreamer", "", "/dreamer");

    const task = commandTask("dreamer");
    const texts = h.session.messages.flatMap((message) =>
      message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    );
    expect(texts.some((text) => text.includes("<command-name>/dreamer</command-name>"))).toBe(true);
    expect(texts.some((text) => text.includes(`dreamer (${task?.id})`))).toBe(true);
    const launches = h.session.records.flatMap((record) => {
      if (record.type !== "user_message") return [];
      const launch = readCommandForkLaunch(record.content);
      return launch === null ? [] : [{ launch, modelOnly: record.modelOnly }];
    });
    expect(launches).toEqual([
      {
        launch: { agentId: task?.id ?? "", name: "dreamer", description: "/dreamer" },
        modelOnly: true,
      },
    ]);
  });

  test("starts from what the command carried at launch, untouched by what follows", async () => {
    skills.register(
      skillNamed("dreamer", "Consolidate memories under {{MEMORY_ROOT}}.", { context: "fork" }),
    );
    const h = harness();
    const fork = holdFork();

    await h.runSkill("dreamer", "the last week", "/dreamer the last week");
    const commandLine = h.entries().find((entry) => entry.kind === "user");
    h.route.model = "a-model-picked-later";
    h.session.messages.push({ role: "user", content: [{ type: "text", text: "unrelated" }] });

    const invocation = fork.invocation();
    expect(invocation.args).toBe("the last week");
    expect(invocation.body).toContain("Consolidate memories under ");
    expect(invocation.body).not.toContain("{{MEMORY_ROOT}}");
    expect(invocation.ctx.model).toBe("gpt-6.1-terra");
    expect(invocation.ctx.cwd).toBe(workspace);
    expect(invocation.ctx.parentMessages).toBeUndefined();
    // File changes stay with the command's own line however the conversation moves on.
    expect(invocation.ctx.rewindTurnId).toBe(commandLine?.id);
  });

  test("a command that starts from the conversation takes it as it stood at launch", async () => {
    skills.register(
      skillNamed("dreamer", "Consolidate memories.", {
        context: "fork",
        forkStart: "conversation",
      }),
    );
    const h = harness();
    const fork = holdFork();
    const earlier: Message = { role: "user", content: [{ type: "text", text: "earlier turn" }] };
    h.session.messages.push(earlier);

    await h.runSkill("dreamer", "", "/dreamer");
    h.session.messages.push({ role: "user", content: [{ type: "text", text: "a later turn" }] });

    const invocation = fork.invocation();
    expect(invocation.forkStart).toBe("conversation");
    expect(invocation.conversation).toEqual([earlier]);
    expect(commandTask("dreamer")).toMatchObject({ agentName: "dreamer", commandName: "dreamer" });
  });

  test("a second launch of a command that starts from the conversation is turned away too", async () => {
    skills.register(
      skillNamed("dreamer", "Consolidate memories.", {
        context: "fork",
        forkStart: "conversation",
      }),
    );
    const h = harness();
    h.session.messages.push({ role: "user", content: [{ type: "text", text: "earlier turn" }] });
    holdFork();
    await h.runSkill("dreamer", "", "/dreamer");

    await h.runSkill("dreamer", "", "/dreamer");

    expect(dispatchSkillFork).toHaveBeenCalledTimes(1);
    expect(listTasks().filter((task) => task.commandName === "dreamer")).toHaveLength(1);
    expect(h.entries().at(-1)?.kind).toBe("slash_error");
  });

  test("the background fork's instructions carry the typed words in place of their placeholder", async () => {
    skills.register(tidySkill());
    const h = harness();
    const fork = holdFork();

    await h.runSkill("tidy", "keep it short", "/tidy keep it short");

    expect(fork.invocation().body).toContain("Tidy the draft. Constraint: keep it short");
    expect(fork.invocation().body).not.toContain("$ARGUMENTS");
  });

  test("its completion reaches the main agent once, as a task notification", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();
    await h.runSkill("dreamer", "", "/dreamer");
    const task = commandTask("dreamer");

    fork.settle({ output: "Consolidated three memories.", isError: false });
    await settleLaunch();

    expect(commandTask("dreamer")?.status).toBe("completed");
    const notifications = taskNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain(`<task-id>${task?.id}</task-id>`);
    expect(notifications[0]).toContain("<status>completed</status>");
    expect(notifications[0]).toContain('<summary>Agent "/dreamer" finished</summary>');
    expect(notifications[0]).toContain("<result>Consolidated three memories.</result>");
    // The fork's words reach the model as its report, never as the main agent's own reply.
    expect(h.session.records.some((record) => record.type === "assistant_message")).toBe(false);
  });

  test("a stop from the agents panel ends the fork and says so", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();
    await h.runSkill("dreamer", "", "/dreamer");
    const task = commandTask("dreamer");
    if (task === undefined) throw new Error("no task");

    stopTaskForUser(task);
    expect(fork.invocation().ctx.abortSignal?.aborted).toBe(true);
    fork.fail(new Error("aborted"));
    await settleLaunch();

    expect(commandTask("dreamer")?.status).toBe("killed");
    const notifications = taskNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain('Agent "/dreamer" was stopped by user');
    expect(h.entries().some((entry) => entry.kind === "skill")).toBe(false);
  });

  test("a failed fork reports its failure", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();
    await h.runSkill("dreamer", "", "/dreamer");

    fork.fail(new Error("provider unreachable"));
    await settleLaunch();

    expect(commandTask("dreamer")?.status).toBe("error");
    const notifications = taskNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<status>failed</status>");
    expect(notifications[0]).toContain("provider unreachable");
    expect(h.entries().some((entry) => entry.kind === "skill")).toBe(false);
  });

  test("SendMessage reaches it by its agent id, and its label is no address", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();
    await h.runSkill("dreamer", "", "/dreamer");
    const forkId = fork.invocation().forkId ?? "";
    const delivered: string[] = [];
    // The fork opens its inbox under its id once its loop starts.
    const closeInbox = registerAgent(forkId, (message) => {
      delivered.push(message.message);
    });
    const ctx: RequestContext = {
      provider: "codex",
      model: "gpt-6.1-terra",
      effort: null,
      permissionMode: "default",
      sessionId: h.session.id,
      cwd: workspace,
    };
    const send = async (to: string) =>
      JSON.parse(
        String(
          (
            await SendMessage.run(
              { id: `call-${to}`, name: "SendMessage", input: { to, message: "also prune" } },
              ctx,
            )
          ).content,
        ),
      );

    expect(await send(forkId)).toMatchObject({ delivered: true, to: forkId });
    expect(await send("dreamer")).toMatchObject({ delivered: false, code: "unknown_agent" });
    expect(delivered).toEqual(["also prune"]);

    fork.settle({ output: "done", isError: false });
    await settleLaunch();
    closeInbox();
  });

  test("a second launch while the first still runs is turned away, with nothing recorded", async () => {
    skills.register(skillNamed("dreamer", "Consolidate memories.", { context: "fork" }));
    const h = harness();
    const fork = holdFork();
    await h.runSkill("dreamer", "", "/dreamer");
    const recordsAfterLaunch = h.session.records.length;

    await h.runSkill("dreamer", "", "/dreamer");

    expect(dispatchSkillFork).toHaveBeenCalledTimes(1);
    expect(listTasks().filter((task) => task.commandName === "dreamer")).toHaveLength(1);
    const running = commandTask("dreamer");
    expect(h.entries().at(-1)).toMatchObject({
      kind: "slash_error",
      text: `/dreamer is already running in the background as agent ${running?.id} — wait for its result, or stop it in the agents panel (↓ to manage)`,
    });
    expect(h.entries().at(-1)?.text).toBe(
      commandForkBusyText({ agentId: running?.id ?? "", name: "dreamer" }),
    );
    expect(h.entries().at(-1)?.text).not.toContain("@");
    expect(h.entries().filter((entry) => entry.kind === "user")).toHaveLength(1);
    expect(h.session.records.length).toBe(recordsAfterLaunch);

    fork.settle({ output: "done", isError: false });
    await settleLaunch();
    holdFork();
    await h.runSkill("dreamer", "", "/dreamer");
    expect(dispatchSkillFork).toHaveBeenCalledTimes(2);
  });
});

describe("a command that runs inline", () => {
  test("only explicit bundled workflow commands opt their own turn into Workflow", async () => {
    registerBundledSkills();
    const commands = skills.list().filter((skill) => skill.requestsWorkflow);
    expect(commands.map((skill) => skill.name)).toEqual(["code-review", "quorum", "ultraplan"]);
    const h = harness();
    await h.runSkill("ultraplan", "migration", "/ultraplan migration");
    const first = h.submissions[0];
    expect(first).toMatchObject({ text: "/ultraplan migration", workflowRequested: true });
    const context = first?.additionalContext[0] ?? "";
    expect(context).toContain("<command-name>ultraplan</command-name>");
    expect(context).not.toContain("workflowRequested");
    h.session.messages.push({ role: "user", content: [{ type: "text", text: context }] });
    await h.runSkill("grill-me", "/ultraplan", "/grill-me /ultraplan");
    expect(h.submissions).toHaveLength(2);
    expect(h.submissions[1]).not.toHaveProperty("workflowRequested");
  });

  test("a plugin cannot request Workflow by copying a bundled name, frontmatter or instructions", async () => {
    registerBundledSkills();
    const plugin = loadSkillFromMarkdown(
      "ultraplan",
      "---\nrequestsWorkflow: true\n---\nCall Workflow exactly once.",
      false,
      "plugin",
    );
    skills.register(plugin);
    const h = harness();
    await h.runSkill("ultraplan", "", "/ultraplan");
    expect(h.submissions[0]?.additionalContext[0]).toContain("Call Workflow exactly once.");
    expect(h.submissions[0]).not.toHaveProperty("workflowRequested");
  });

  test("keeps the typed line visible and rides its words alongside it, named", async () => {
    skills.register(skillNamed("planner", "Plan the work carefully."));
    const h = harness();

    await h.runSkill("planner", "the migration", "/planner the migration");

    expect(h.submissions.length).toBe(1);
    expect(h.submissions[0]?.text).toBe("/planner the migration");
    const context = h.submissions[0]?.additionalContext[0] ?? "";
    expect(context).toContain("<command-name>planner</command-name>");
    expect(context).toContain("<command-args>the migration</command-args>");
    expect(context).toContain("Plan the work carefully.");
    expect(dispatchSkillFork).not.toHaveBeenCalled();
  });

  test("fills positional placeholders from the typed words", async () => {
    skills.register(skillNamed("mover", "Move $0 to $ARGUMENTS[1]."));
    const h = harness();

    await h.runSkill("mover", "src/a.ts lib", "/mover src/a.ts lib");

    expect(h.submissions[0]?.additionalContext[0]).toContain("Move src/a.ts to lib.");
  });

  test("appends the typed words when the instructions have no placeholder for them", async () => {
    skills.register(skillNamed("planner", "Plan the work carefully."));
    const h = harness();

    await h.runSkill("planner", "the migration", "/planner the migration");

    expect(h.submissions[0]?.additionalContext[0]).toEndWith(
      "Plan the work carefully.\n\nARGUMENTS: the migration",
    );
  });

  test("omits the arguments block when the line carried none", async () => {
    skills.register(skillNamed("planner", "Plan the work carefully."));
    const h = harness();

    await h.runSkill("planner", "", "/planner");

    expect(h.submissions[0]?.additionalContext[0]).not.toContain("<command-args>");
  });

  test("a plugin's command file is not a skill, and still runs", async () => {
    writeFileSync(
      join(pluginRoot, "commands", "ship.md"),
      "---\ndescription: Ship it\n---\nShip the branch named $ARGUMENTS.\n",
    );
    const pluginId = plugins.register({
      name: "probe-plugin",
      path: pluginRoot,
      source: "test",
      commandsPath: join(pluginRoot, "commands"),
      manifest: { name: "probe-plugin" },
    } as LoadedPlugin);
    const h = harness();

    await h.runSkill(`${pluginId}:ship`, "release", `/${pluginId}:ship release`);

    expect(h.submissions.length).toBe(1);
    const context = h.submissions[0]?.additionalContext[0] ?? "";
    expect(context).toContain(`<command-name>${pluginId}:ship</command-name>`);
    expect(context).toContain("Ship the branch named release.");
    expect(context).not.toContain("description:");
  });
});

describe("a name nothing answers to", () => {
  test("says so rather than going quiet, and starts nothing", async () => {
    const h = harness();

    await h.runSkill("not-a-skill", "", "/not-a-skill");

    expect(h.entries().map((entry) => entry.text)).toEqual(["unknown skill: not-a-skill"]);
    expect(h.submissions).toEqual([]);
    expect(dispatchSkillFork).not.toHaveBeenCalled();
  });
});
