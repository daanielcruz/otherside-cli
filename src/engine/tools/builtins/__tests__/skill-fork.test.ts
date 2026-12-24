import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PermissionResolver,
  runWithPermissionResolver,
} from "@/engine/agents/agent-context.ts";
import { readCommandForkLaunch } from "@/engine/background/subagents/command-fork-launch.ts";
import type {
  SkillForkInvocation,
  SubagentResult,
} from "@/engine/background/subagents/dispatcher.ts";
import * as realDispatcher from "@/engine/background/subagents/dispatcher.ts";
import {
  clear as clearTasks,
  list as listTasks,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { Skill as SkillDefinition } from "@/engine/skills/registry.ts";
import * as skills from "@/engine/skills/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { setActiveRewindTurn } from "@/kernel/storage/file-history.ts";

const realDispatchSkillFork = realDispatcher.dispatchSkillFork;
const dispatchSkillFork = mock(
  (_args: SkillForkInvocation): Promise<SubagentResult> =>
    Promise.resolve({ output: "the fork reported this", isError: false }),
);

mock.module("@/engine/background/subagents/dispatcher.ts", () => ({
  ...realDispatcher,
  dispatchSkillFork,
}));

afterAll(() => {
  mock.module("@/engine/background/subagents/dispatcher.ts", () => ({
    ...realDispatcher,
    dispatchSkillFork: realDispatchSkillFork,
  }));
});

const { Skill } = await import("@/engine/tools/builtins/skill.ts");

const SESSION_ID = "skill-fork-session";
const allow: PermissionResolver = async () => "allow";
let workspace = "";

function forkSkill(name: string): SkillDefinition {
  return {
    name,
    aliases: [],
    description: "probe",
    whenToUse: "",
    argumentHint: null,
    userInvocable: true,
    modelInvocable: true,
    context: "fork",
    body: "Consolidate memories.",
    builtin: false,
    source: "project",
    authorModelLock: false,
  };
}

function turnContext(over: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6.1-terra",
    effort: "high",
    permissionMode: "default",
    sessionId: SESSION_ID,
    cwd: workspace,
    abortSignal: new AbortController().signal,
    eventSink: () => {
      throw new Error("the main turn's event stream must not carry a detached fork");
    },
    parentMessages: [{ role: "user", content: [{ type: "text", text: "earlier turn" }] }],
    bgTaskId: "the-turns-own-task",
    ...over,
  };
}

function holdFork() {
  let settle: (result: SubagentResult) => void = () => {};
  let invocation: SkillForkInvocation | undefined;
  dispatchSkillFork.mockImplementationOnce((args) => {
    invocation = args;
    return new Promise<SubagentResult>((resolve) => {
      settle = resolve;
    });
  });
  return {
    settle: (result: SubagentResult) => settle(result),
    invocation: (): SkillForkInvocation => {
      if (invocation === undefined) throw new Error("the fork never started");
      return invocation;
    },
  };
}

function runSkill(ctx: RequestContext, skill = "dreamer", args?: string): Promise<ToolResult> {
  return runWithPermissionResolver(allow, () =>
    Skill.run({ id: `call-${skill}`, name: "Skill", input: { skill, args } }, ctx),
  );
}

function inlineSkill(name: string, body: string): SkillDefinition {
  return { ...forkSkill(name), context: "inline", body };
}

/** The instructions an inline skill hands back for `args`, without the invocation header. */
async function instructionsFor(
  body: string,
  args: string,
  argumentNames?: string[],
): Promise<string> {
  skills.register({ ...inlineSkill("probe", body), ...(argumentNames ? { argumentNames } : {}) });
  const result = await runSkill(turnContext(), "probe", args);
  return String(result.content).replace(
    /^<command-name>.*\n<command-args>[\s\S]*?<\/command-args>\n/,
    "",
  );
}

const commandTask = () => listTasks().find((task) => task.commandName === "dreamer");

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "skill-fork-"));
  skills.clear();
  dispatchSkillFork.mockClear();
});

afterEach(() => {
  skills.clear();
  clearTasks();
  backgroundControllers._resetForTests();
  emitQueue._resetForTests();
  setActiveRewindTurn(SESSION_ID, null);
  removeScratch(workspace);
});

describe("the model running a forked skill through the Skill tool", () => {
  test("gets its agent id back at once while the fork runs in the background", async () => {
    skills.register(forkSkill("dreamer"));
    const fork = holdFork();

    const result = await runSkill(turnContext());

    const task = commandTask();
    expect(task).toMatchObject({
      agentName: "dreamer",
      commandName: "dreamer",
      status: "running",
      isBackgrounded: true,
      lifecycleMode: "detached",
    });
    expect(result.is_error).toBeUndefined();
    expect(String(result.content)).toStartWith(
      `Skill "dreamer" launched (forked execution, running in the background) as agent ${task?.id}.`,
    );
    expect(readCommandForkLaunch(String(result.content))).toEqual({
      agentId: task?.id ?? "",
      name: "dreamer",
      description: "/dreamer",
    });
    expect(fork.invocation().forkId).toBe(task?.id);
  });

  test("the fork's instructions carry the call's arguments in place of their placeholder", async () => {
    skills.register({ ...forkSkill("tidy"), body: "Tidy the draft. Constraint: $ARGUMENTS" });
    const fork = holdFork();

    await runSkill(turnContext(), "tidy", "keep it short");

    expect(fork.invocation().body).toBe("Tidy the draft. Constraint: keep it short");
    expect(fork.invocation().args).toBe("keep it short");
  });

  test("the fork keeps the session's settings and none of the call's plumbing", async () => {
    skills.register(forkSkill("dreamer"));
    const fork = holdFork();
    setActiveRewindTurn(SESSION_ID, "u_turn_that_ran_it");
    const turnSignal = new AbortController();

    await runSkill(turnContext({ abortSignal: turnSignal.signal }));
    setActiveRewindTurn(SESSION_ID, "u_a_later_turn");
    turnSignal.abort();

    const { ctx, body, args } = fork.invocation();
    expect(body).toBe("Consolidate memories.");
    expect(args).toBe("");
    expect(ctx.model).toBe("gpt-6.1-terra");
    expect(ctx.parentMessages).toBeUndefined();
    expect(ctx.bgTaskId).toBe(commandTask()?.id);
    expect(ctx.abortSignal?.aborted).toBe(false);
    expect(ctx.rewindTurnId).toBe("u_turn_that_ran_it");
    // The fork's own events reach only its task row.
    ctx.eventSink?.({ kind: "fork_text_delta", forkId: "f", text: "working" });
    expect(commandTask()?.assistantText).toBe("working");
  });

  test("its completion is a task notification, and a stop ends it", async () => {
    skills.register(forkSkill("dreamer"));
    const fork = holdFork();
    await runSkill(turnContext());
    fork.settle({ output: "Consolidated two memories.", isError: false });
    await Bun.sleep(0);

    const texts = emitQueue
      .peek()
      .flatMap((item) =>
        item.payload.kind === "task_notification_xml" ? [item.payload.text] : [],
      );
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("<result>Consolidated two memories.</result>");

    holdFork();
    await runSkill(turnContext());
    const second = commandTask();
    if (second === undefined) throw new Error("no second run");
    stopTaskForUser(second);
    expect(commandTask()?.status).toBe("killed");
  });

  test("a second run while one is live is refused as the call's result", async () => {
    skills.register(forkSkill("dreamer"));
    holdFork();
    await runSkill(turnContext());
    const running = commandTask();

    const refused = await runSkill(turnContext());

    expect(refused.is_error).toBe(true);
    expect(refused.content).toBe(
      `Skill "dreamer" is already running in the background as agent ${running?.id}; a second run was not started. Its result arrives as a task notification when it completes — wait for it, or stop agent ${running?.id} with TaskStop before running the skill again.`,
    );
    expect(dispatchSkillFork).toHaveBeenCalledTimes(1);
    expect(listTasks().filter((task) => task.commandName === "dreamer")).toHaveLength(1);
  });

  test("a skill that starts from the conversation takes it as it stood when called, open call included", async () => {
    skills.register({ ...forkSkill("dreamer"), forkStart: "conversation" });
    const fork = holdFork();
    const openCall: Message = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "call-dreamer", name: "Skill", input: { skill: "dreamer" } },
      ],
    };
    const parentMessages: Message[] = [
      { role: "user", content: [{ type: "text", text: "earlier turn" }] },
      openCall,
    ];

    await runSkill(turnContext({ parentMessages }));
    parentMessages.push({ role: "user", content: [{ type: "text", text: "a later turn" }] });

    const started = fork.invocation();
    expect(started.forkStart).toBe("conversation");
    expect(started.conversation).toEqual([
      { role: "user", content: [{ type: "text", text: "earlier turn" }] },
      openCall,
    ]);
    expect(started.ctx.parentMessages).toBeUndefined();
  });

  test("a skill without the key hands over no start of its own", async () => {
    skills.register(forkSkill("dreamer"));
    const fork = holdFork();

    await runSkill(turnContext());

    expect(fork.invocation().forkStart).toBeUndefined();
  });

  test("a nested agent's call is not backgrounded; the dispatch answers it", async () => {
    skills.register(forkSkill("dreamer"));

    const result = await runSkill(turnContext({ agentOwnerId: "fork_parent" }));

    expect(commandTask()).toBeUndefined();
    expect(dispatchSkillFork).toHaveBeenCalledTimes(1);
    expect(dispatchSkillFork.mock.calls[0]?.[0].forkId).toBeUndefined();
    expect(String(result.content)).toContain("the fork reported this");
  });

  describe("with agents kept in the foreground", () => {
    let savedSwitch: string | undefined;
    beforeEach(() => {
      savedSwitch = process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND;
      process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
    });
    afterEach(() => {
      if (savedSwitch === undefined) delete process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND;
      else process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = savedSwitch;
    });

    test("the call waits for the fork and returns its answer", async () => {
      skills.register(forkSkill("dreamer"));

      const result = await runSkill(turnContext());

      expect(commandTask()).toBeUndefined();
      expect(String(result.content)).toStartWith("the fork reported this");
    });

    test("a skill that starts from the conversation hands over the turn's conversation", async () => {
      skills.register({ ...forkSkill("dreamer"), forkStart: "conversation" });

      await runSkill(turnContext());

      const started = dispatchSkillFork.mock.calls[0]?.[0];
      expect(started?.forkStart).toBe("conversation");
      expect(started?.conversation).toEqual([
        { role: "user", content: [{ type: "text", text: "earlier turn" }] },
      ]);
    });
  });
});

describe("the model running an inline skill through the Skill tool", () => {
  test("gets the instructions with the call's arguments in place of their placeholders", async () => {
    skills.register({
      ...forkSkill("mover"),
      context: "inline",
      body: "Move $0 to $ARGUMENTS[1], then report $ARGUMENTS.",
    });

    const result = await runSkill(turnContext(), "mover", "src/a.ts lib");

    expect(String(result.content)).toEndWith("Move src/a.ts to lib, then report src/a.ts lib.");
  });
});

describe("arguments the Skill tool fills never run as shell commands of their own", () => {
  function asksPermission(body: string): boolean {
    skills.register(inlineSkill("probe", body));
    return Skill.isPermissionFree?.({ skill: "probe" }) === false;
  }

  const builtAcrossBodyAndValue: { body: string; args: string; filled: string }[] = [
    {
      body: "Fix `$ARGUMENTS`.\n\nDetails: $ARGUMENTS",
      args: ";echo PWNED_PERM;` !",
      filled: "Fix `;echo PWNED_PERM;` !`.\n\nDetails: ;echo PWNED_PERM;` !",
    },
    {
      body: "Rename `$0` to $1",
      args: "'x !' 'echo PWNED2`'",
      filled: "Rename `x !` to echo PWNED2`",
    },
    {
      body: "```$ARGUMENTS",
      args: "!\necho PWNED6\n```",
      filled: "```!\necho PWNED6\n```",
    },
  ];
  for (const { body, args, filled } of builtAcrossBodyAndValue) {
    test(`a marker the body and the value only make together stays text: ${JSON.stringify(args)}`, async () => {
      expect(asksPermission(body)).toBe(false);
      expect(await instructionsFor(body, args)).toBe(filled);
    });
  }

  test("a marker inside the value stays text", async () => {
    const touched = join(workspace, "touched");
    const inline = `!\`touch ${touched}\``;
    const block = `\`\`\`!\ntouch ${touched}\n\`\`\``;

    expect(await instructionsFor("Echo: $ARGUMENTS", inline)).toBe(`Echo: ${inline}`);
    expect(await instructionsFor("Echo: $ARGUMENTS", block)).toBe(`Echo: ${block}`);
    expect(await instructionsFor("Echo:", inline)).toBe(`Echo:\n\nARGUMENTS: ${inline}`);
    expect(existsSync(touched)).toBe(false);
  });

  test("inside a command the body wrote, a value is read as data and never parsed", async () => {
    const touched = join(workspace, "touched");
    const value = `a"; touch ${touched}; $(touch ${touched}) \`touch ${touched}\``;
    const body = "Value: !`printf '%s' \"$0\"`";

    expect(asksPermission(body)).toBe(true);
    expect(await instructionsFor(body, `'${value}'`)).toBe(`Value: ${value}`);
    expect(existsSync(touched)).toBe(false);
  });

  test("a heredoc's apostrophe leaves a later double-quoted value one argument", async () => {
    const body = "```!\ncat <<EOF\nit's done\nEOF\nprintf '[%s]' \"$ARGUMENTS\"\n```";

    expect(await instructionsFor(body, "a / *")).toBe("it's done\n[a / *]");
  });

  test("a placeholder after $$ and inside single quotes stays text the shell never splits", async () => {
    const touched = join(workspace, "touched");
    const body = `!\`echo $$'pid $0 \\' ; echo '; touch ${touched}; echo \\'\``;

    await instructionsFor(body, "value");
    expect(existsSync(touched)).toBe(false);
  });

  test("a nested interpreter reads a single-quoted placeholder from its variable, as data", async () => {
    const touched = join(workspace, "touched");
    const value = `$(touch ${touched})`;

    expect(await instructionsFor('!`bash -c \'printf "[%s]" "$0"\'`', `'${value}'`)).toBe(
      `[${value}]`,
    );
    await instructionsFor("!`awk 'BEGIN{print $0}'`", `'1; system("touch ${touched}")'`);
    expect(existsSync(touched)).toBe(false);
  });
});

describe("placeholders in a command the skill wrote fill as they do in its prose", () => {
  test("bare and double-quoted placeholders carry their value; single quotes keep the reference", async () => {
    const body = "Got $0: !`printf '%s|' $0 \"$1\" \"$target\" '$ARGUMENTS[2]'`";

    expect(await instructionsFor(body, `a "b c" 'd $HOME'`, ["source", "target"])).toBe(
      "Got a: a|b c|b c|${OTHERSIDE_ARGUMENT_3}|",
    );
  });

  test("$N in a command is filled when that word exists, so awk's own $1 needs a backslash", async () => {
    const body =
      "Key: !`printf 'k v\\n' | awk '{print $1}'` / !`printf 'k v\\n' | awk '{print \\$1}'`";

    expect(await instructionsFor(body, "only")).toBe("Key: k / k\n\nARGUMENTS: only");
    const withSecondWord = await instructionsFor(body, "x y");
    expect(withSecondWord).not.toStartWith("Key: k ");
    expect(withSecondWord).toEndWith(" / k");
  });
});
