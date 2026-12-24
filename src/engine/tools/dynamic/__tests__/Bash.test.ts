import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BashSchema, buildBashInputSchema, getBashPrompt } from "@/engine/tools/dynamic/Bash.ts";
import { type BashTimeoutLimits, buildBashDescription } from "@/harness/tools/Bash/description.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

const STEER = "IMPORTANT: Avoid using this tool to run";
const OUTPUT_NOTE = "- Command output is displayed to you, not reliably to the user.";
const FULL_DEDICATED_TOOL_LIST =
  "user:\n\n - Read files: Use Read (NOT cat/head/tail)\n - Edit files: Use Edit (NOT sed/awk)\n - Write files: Use Write (NOT echo >/cat <<EOF)\n - Communication: Output text directly (NOT echo/printf)\nWhile the Bash tool can do similar things, it’s better to use the built-in tools as they provide a better user experience and make it easier to review tool calls and give permission.\n\n# Instructions\n";

describe("lean Bash description", () => {
  test("tells the model its command output is not what the user sees", () => {
    expect(getBashPrompt({ lean: true })).toContain(OUTPUT_NOTE);
  });

  test("always steers toward the dedicated file tools", () => {
    const lean = getBashPrompt({ lean: true });
    expect(lean).toContain(STEER);
    expect(lean).not.toContain("{{");
  });
});

describe("full Bash description", () => {
  test("always steers toward the dedicated file tools", () => {
    const full = getBashPrompt({ lean: false });
    expect(full).toContain(STEER);
    expect(full).toContain(FULL_DEDICATED_TOOL_LIST);
    expect(full).not.toContain("{{");
  });
});

const CUSTOM_LIMITS: BashTimeoutLimits = {
  defaultTimeoutMs: 5_000,
  maxTimeoutMs: 900_000,
  defaultBackgroundTimeoutMs: 2_400_000,
  maxBackgroundTimeoutMs: 9_000_000,
  backgroundDeadline: true,
};

test.each(["lean", "full"])("Bash Git guidance warns against committing secrets (%s)", (tier) => {
  const options = {
    lean: tier === "lean",
    sandbox: { enabled: false },
    backgroundEnabled: true,
    ...CUSTOM_LIMITS,
  };
  const warning = "Do not commit files that likely contain secrets";
  expect(buildBashDescription({ ...options, includeGit: true })).toContain(warning);
  expect(buildBashDescription({ ...options, includeGit: false })).not.toContain(warning);
});

function describeWithLimits(lean: boolean): string {
  return buildBashDescription({
    lean,
    sandbox: { enabled: false },
    includeGit: false,
    backgroundEnabled: true,
    ...CUSTOM_LIMITS,
  });
}

function schemaProperty(name: string): { description?: string } | undefined {
  const properties = BashSchema.inputSchema.properties as Record<string, { description?: string }>;
  return properties[name];
}

const LEAN_BACKGROUND_LINE =
  "- `run_in_background` runs the command detached: it keeps running across turns and re-invokes you when it exits.";
const LEAN_BACKGROUND_LIMIT =
  " With it, `timeout` is how long the command may run in the background (default 1800000, max 7200000); at that limit it is stopped and you are re-invoked.";
const FULL_BACKGROUND_BULLET_END =
  "You do not need to use '&' at the end of the command when using this parameter.";
const FULL_BACKGROUND_LIMIT =
  " With `run_in_background` the timeout is instead how long the command may run in the background (default 1800000ms / 30 minutes, max 7200000ms / 2 hours); at that limit it is stopped and you are notified.";
const COMPLETION_NOTICE =
  " You will be notified when it exits — do not poll its output file while waiting.";
const MONITOR_STEER =
  " To wait on a condition, use Monitor with an until-loop, not a long foreground `sleep`.";
const BACKGROUND_PARAMETER = "Set to true to run this command in the background.";
const BACKGROUND_PARAMETER_LIMIT =
  " With it, `timeout` limits how long the command may run in the background before it is stopped (default 1800000 ms, max 7200000 ms).";

let runtimeBefore: ReturnType<typeof getRuntimeKind>;

beforeEach(() => {
  runtimeBefore = getRuntimeKind();
});

afterEach(() => {
  setRuntimeKind(runtimeBefore);
});

describe("Bash timeout texts", () => {
  test("the lean timeout line limits a foreground command", () => {
    expect(getBashPrompt({ lean: true })).toContain(
      "- `timeout` is in milliseconds: default 120000, max 600000 for a foreground command.\n",
    );
  });

  test("the description parameter asks for plain words rather than the command's own text", () => {
    expect(schemaProperty("description")?.description).toContain(
      "just describe what it does.\n\nSay what the command does in plain words: do not echo the command's text, its flags, or file paths - the user reads this description, often without seeing the command.\n\nFor simple commands",
    );
  });

  test("the timeout parameter limits a foreground command", () => {
    expect(schemaProperty("timeout")?.description).toBe(
      "Optional timeout in milliseconds (max 600000 for a foreground command)",
    );
  });

  test("the lean description renders the configured limits", () => {
    const lean = describeWithLimits(true);
    expect(lean).toContain("default 5000, max 900000 for a foreground command.");
    expect(lean).toContain("(default 2400000, max 9000000); at that limit");
  });

  test("the full description renders the configured limits", () => {
    const full = describeWithLimits(false);
    expect(full).toContain("(up to 900000ms / 15 minutes)");
    expect(full).toContain("will timeout after 5000ms (0.08333333333333333 minutes)");
    expect(full).toContain("(default 2400000ms / 40 minutes, max 9000000ms / 2.5 hours)");
  });

  test("the schema renders the limits configured in the environment", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { setRuntimeKind } = await import(${JSON.stringify(join(import.meta.dir, "../../../../kernel/std/proc/runtime-mode.ts"))});
         setRuntimeKind("print");
         const { BashSchema } = await import(${JSON.stringify(join(import.meta.dir, "../Bash.ts"))});
         const { timeout, run_in_background } = BashSchema.inputSchema.properties;
         console.log(JSON.stringify([timeout.description, run_in_background.description]));`,
      ],
      {
        env: { ...process.env, BASH_DEFAULT_TIMEOUT_MS: "2400000", BASH_MAX_TIMEOUT_MS: "9000000" },
        stdout: "pipe",
      },
    );
    const [timeout, runInBackground] = JSON.parse(await new Response(child.stdout).text());
    expect(timeout).toContain("(max 9000000 for a foreground command)");
    expect(runInBackground).toContain("(default 2400000 ms, max 9000000 ms)");
  });
});

describe("Bash background time limit texts in a session without a terminal", () => {
  beforeEach(() => {
    setRuntimeKind("print");
  });

  test("the lean run_in_background line states the background limit", () => {
    expect(getBashPrompt({ lean: true })).toContain(
      `${LEAN_BACKGROUND_LINE}${LEAN_BACKGROUND_LIMIT} No \`&\` needed.`,
    );
  });

  test("the full run_in_background bullet ends with the background limit", () => {
    expect(getBashPrompt({ lean: false })).toContain(
      `${FULL_BACKGROUND_BULLET_END}${FULL_BACKGROUND_LIMIT}\n`,
    );
  });

  test("the run_in_background parameter states the background limit", () => {
    expect(schemaProperty("run_in_background")?.description).toBe(
      `${BACKGROUND_PARAMETER}${BACKGROUND_PARAMETER_LIMIT}`,
    );
  });

  test("a piped session names the limit too", () => {
    setRuntimeKind("piped");
    expect(getBashPrompt({ lean: true })).toContain(LEAN_BACKGROUND_LIMIT);
  });

  test("the lean run_in_background line reports the limit instead of the completion notice", () => {
    expect(getBashPrompt({ lean: true })).not.toContain(COMPLETION_NOTICE);
  });
});

describe("Bash background texts in an interactive session", () => {
  beforeEach(() => {
    setRuntimeKind("interactive");
  });

  test("main conversation omits timeout and run_in_background from wire schema in interactive and acp", () => {
    for (const runtime of ["interactive", "acp"] as const) {
      setRuntimeKind(runtime);
      const mainProps = buildBashInputSchema(true).properties as Record<string, unknown>;
      expect(mainProps.command).toBeDefined();
      expect(mainProps.description).toBeDefined();
      expect(mainProps.dangerouslyDisableSandbox).toBeDefined();
      expect(mainProps.timeout).toBeUndefined();
      expect(mainProps.run_in_background).toBeUndefined();
      expect(buildBashInputSchema(true)).toBe(buildBashInputSchema(true));

      const subagentProps = buildBashInputSchema(false).properties as Record<string, unknown>;
      expect(subagentProps.timeout).toBeDefined();
      expect(subagentProps.run_in_background).toBeDefined();
    }
  });

  test("print and piped runtimes keep timeout and run_in_background in wire schema", () => {
    for (const runtime of ["print", "piped"] as const) {
      setRuntimeKind(runtime);
      const mainProps = buildBashInputSchema(true).properties as Record<string, unknown>;
      expect(mainProps.timeout).toBeDefined();
      expect(mainProps.run_in_background).toBeDefined();
    }
  });

  test("main conversation lean and full texts describe quick direct return and background notification without false foreground rules", () => {
    const expectedSentence =
      "A command that ends quickly returns its output directly; any other keeps running in the background and its output arrives in a notification, so there is never a reason to sleep or poll for it. Commands of one message run in order, so a command that does not end by itself (a server) goes last or alone.";
    for (const runtime of ["interactive", "acp"] as const) {
      setRuntimeKind(runtime);
      for (const lean of [true, false]) {
        const prompt = getBashPrompt({ lean, mainAgent: true });
        expect(prompt).toContain(expectedSentence);
        expect(prompt).not.toContain("run_in_background");
        expect(prompt).not.toContain("120000");
        expect(prompt).not.toContain("600000");
        expect(prompt).not.toContain("optional timeout");
        expect(prompt).not.toContain("`timeout`");
        expect(prompt.toLowerCase()).not.toContain("do not poll");
        expect(prompt).not.toContain("long foreground `sleep`");
        expect(prompt).not.toContain("{{");
      }
    }
  });

  test("subagent lean run_in_background line names no time limit", () => {
    const lean = getBashPrompt({ lean: true, mainAgent: false });
    expect(lean).toContain(`${LEAN_BACKGROUND_LINE} No \`&\` needed.`);
    expect(lean).not.toContain("at that limit");
    expect(lean).not.toContain("{{");
  });

  test("subagent lean run_in_background line says the exit is announced and the output needs no polling", () => {
    expect(getBashPrompt({ lean: true, mainAgent: false })).toContain(
      `${LEAN_BACKGROUND_LINE} No \`&\` needed.${COMPLETION_NOTICE}${MONITOR_STEER}\n`,
    );
    expect(getBashPrompt({ lean: false, mainAgent: false })).not.toContain(COMPLETION_NOTICE);
  });

  test("subagent full run_in_background bullet names no time limit", () => {
    const full = getBashPrompt({ lean: false, mainAgent: false });
    expect(full).toContain(`${FULL_BACKGROUND_BULLET_END}\n`);
    expect(full).not.toContain("at that limit");
    expect(full).not.toContain("{{");
  });

  test("the run_in_background parameter only says what it does", () => {
    expect(schemaProperty("run_in_background")?.description).toBe(BACKGROUND_PARAMETER);
  });

  test("the schema stays the same object while the answer holds", () => {
    expect(BashSchema.inputSchema).toBe(BashSchema.inputSchema);
  });
});

describe("Bash guidance for waiting on a condition", () => {
  const FULL_SLEEP_GUIDANCE = [
    " - Avoid unnecessary `sleep` commands:",
    "  - Do not sleep between commands that can run immediately — just run them.",
    '  - Use the Monitor tool to stream events from a background process (each stdout line is a notification). For one-shot "wait until done," use Bash with run_in_background instead.',
    "  - If your command is long running and you would like to be notified when it finishes — use `run_in_background`. No sleep needed.",
    "  - Do not retry failing commands in a sleep loop — diagnose the root cause.",
    "  - If waiting for a background task you started with `run_in_background`, you will be notified when it completes — do not poll.",
    "  - To poll until a condition is met, use Monitor with an until-loop (e.g. `until <check>; do sleep 2; done`), not a long foreground `sleep` — you get a notification when the loop exits.",
    " - When running `find`",
  ].join("\n");

  function described(lean: boolean, backgroundEnabled: boolean): string {
    return buildBashDescription({
      lean,
      sandbox: { enabled: false },
      includeGit: false,
      backgroundEnabled,
      ...CUSTOM_LIMITS,
      backgroundDeadline: false,
    });
  }

  test("the lean description ends the run_in_background line with the Monitor wait", () => {
    expect(described(true, true)).toEndWith(`No \`&\` needed.${COMPLETION_NOTICE}${MONITOR_STEER}`);
  });

  test("the full description steers streams and condition waits to Monitor", () => {
    expect(described(false, true)).toContain(FULL_SLEEP_GUIDANCE);
  });

  test("only the full prompt with background work warns against same-message follow-ups", () => {
    const guidance =
      "Don't follow a command in the same message if it uses `run_in_background` or a command that may outlast its `timeout`.";
    expect(described(false, true)).toContain(`${guidance} ${FULL_BACKGROUND_BULLET_END}`);
    expect(describeWithLimits(false)).toContain(guidance);
    expect(described(false, false)).not.toContain(guidance);
    expect(described(true, true)).not.toContain(guidance);
  });

  test("without background work the waits keep the check-command advice", () => {
    const lean = described(true, false);
    const full = described(false, false);
    expect(lean).not.toContain("Monitor");
    expect(full).not.toContain("Monitor");
    expect(full).toContain(
      "  - If you must poll an external process, use a check command (e.g. `gh run view`) rather than sleeping first.\n  - If you must sleep, keep the duration short to avoid blocking the user.\n",
    );
  });
});
