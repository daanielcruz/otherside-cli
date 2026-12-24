import { afterEach, describe, expect, test } from "bun:test";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { HookEntry } from "@/kernel/std/types/hook-entry.ts";
import { fireUserPromptSubmitHooks } from "../handler.ts";

function printing(stdout: string, exitCode = 0): HookEntry {
  const quoted = `'${stdout.replaceAll("'", "'\\''")}'`;
  return { matcher: "*", command: `printf '%s' ${quoted}; exit ${exitCode}` };
}

async function contextFrom(...entries: HookEntry[]): Promise<string[]> {
  const config = { hooks: { userPromptSubmit: entries } } as UserConfig;
  return (await fireUserPromptSubmitHooks(config, "fixture prompt")).additionalContext;
}

function nested(hookEventName: string, additionalContext: string): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName, additionalContext } };
}

const NESTED_CONTEXT = "nested ctx";
/** A hook whose context counts, beside the one a case shows adding nothing. */
const NESTED_HOOK = printing(JSON.stringify(nested("UserPromptSubmit", NESTED_CONTEXT)));

describe("UserPromptSubmit hook context", () => {
  test("hookSpecificOutput.additionalContext naming UserPromptSubmit is the context", async () => {
    expect(await contextFrom(NESTED_HOOK)).toEqual([NESTED_CONTEXT]);
  });

  test("hookSpecificOutput naming another event adds nothing", async () => {
    const foreign = printing(JSON.stringify(nested("PreToolUse", "foreign ctx")));
    expect(await contextFrom(foreign, NESTED_HOOK)).toEqual([NESTED_CONTEXT]);
  });

  test("a top-level additionalContext is kept over the nested one in the same reply", async () => {
    const both = printing(
      JSON.stringify({ additionalContext: "top ctx", ...nested("UserPromptSubmit", "unsent ctx") }),
    );
    expect(await contextFrom(both, NESTED_HOOK)).toEqual(["top ctx", NESTED_CONTEXT]);
  });

  test("a blank top-level additionalContext leaves the nested one in force", async () => {
    const blankTop = printing(
      JSON.stringify({ additionalContext: "  ", ...nested("UserPromptSubmit", NESTED_CONTEXT) }),
    );
    expect(await contextFrom(blankTop)).toEqual([NESTED_CONTEXT]);
  });

  test("a command's plain stdout is the context, trimmed", async () => {
    expect(await contextFrom(printing("\n  plain ctx line  \n"))).toEqual(["plain ctx line"]);
  });

  test("blank plain stdout and a JSON reply without context add nothing", async () => {
    const silent = [printing("  \n"), printing(JSON.stringify({ suppressOutput: true }))];
    expect(await contextFrom(...silent, NESTED_HOOK)).toEqual([NESTED_CONTEXT]);
  });

  test("a non-zero exit adds nothing in any form", async () => {
    const failing = [
      printing("plain ctx", 1),
      printing(JSON.stringify({ additionalContext: "top ctx" }), 1),
      printing(JSON.stringify(nested("UserPromptSubmit", "failed ctx")), 1),
    ];
    expect(await contextFrom(...failing, NESTED_HOOK)).toEqual([NESTED_CONTEXT]);
  });

  test("each hook gives its own context, in order", async () => {
    expect(await contextFrom(printing("plain ctx"), NESTED_HOOK)).toEqual([
      "plain ctx",
      NESTED_CONTEXT,
    ]);
  });
});

describe("UserPromptSubmit HTTP hook context", () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  function replying(body: string): HookEntry {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body) });
    servers.push(server);
    return { type: "http", matcher: "*", url: `${server.url}hook`, command: "" };
  }

  test("a JSON body's nested context is the context; a body that is not JSON adds nothing", async () => {
    const jsonBody = replying(JSON.stringify(nested("UserPromptSubmit", NESTED_CONTEXT)));
    expect(await contextFrom(replying("plain body"), jsonBody)).toEqual([NESTED_CONTEXT]);
  });
});
