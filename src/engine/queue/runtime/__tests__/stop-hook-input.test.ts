import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

registerAllProviders();

const SESSION_ID = "stop-input-session";

describe("the input a turn's Stop and StopFailure hooks receive", () => {
  let root: string;
  let savedConfigDir: string | undefined;
  const previousProvider = providers.get("xai");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "stop-hook-input-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  });

  afterEach(() => {
    providers.register(previousProvider);
    emitQueue._resetForTests();
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(root);
  });

  function recordInputs(host: TurnLoopHost): () => Record<string, unknown>[] {
    const log = join(root, "inputs.log");
    const script = join(root, "record.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, \`\${await Bun.stdin.text()}\\n\`);\n`,
    );
    const hook = {
      type: "command" as const,
      matcher: "",
      command: `"${process.execPath}" "${script}"`,
    };
    host.deps.config = { ...host.deps.config, hooks: { stop: [hook], stopFailure: [hook] } };
    return () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
  }

  test("a Stop hook is told the session, transcript, directory, mode and final reply", async () => {
    const host = turnHost(SESSION_ID, { cwd: root, permissionMode: "accept-edits" });
    const inputs = recordInputs(host);
    providers.register(scriptedProvider(["  All done.  "]).provider);

    await turnEvents(host);

    expect(inputs()).toEqual([
      {
        hook_event_name: "Stop",
        session_id: SESSION_ID,
        transcript_path: sessionPathForCwd(root, SESSION_ID),
        cwd: root,
        permission_mode: "acceptEdits",
        stop_hook_active: false,
        last_assistant_message: "All done.",
        background_tasks: [],
        session_crons: [],
      },
    ]);
  });

  test("a StopFailure hook is told the session, transcript, directory and the error text", async () => {
    const host = turnHost(SESSION_ID, { cwd: root });
    const inputs = recordInputs(host);
    const refusal = "The service refused this request.";
    providers.register(
      scriptedProvider([
        [
          { kind: "text_delta", text: "A partial reply" },
          { kind: "message_stop", stop_reason: "refusal", refusal },
        ],
      ]).provider,
    );

    await turnEvents(host);

    expect(inputs()).toEqual([
      {
        hook_event_name: "StopFailure",
        session_id: SESSION_ID,
        transcript_path: sessionPathForCwd(root, SESSION_ID),
        cwd: root,
        error: "invalid_request",
        error_details: refusal,
        last_assistant_message: refusal,
      },
    ]);
  });
});
