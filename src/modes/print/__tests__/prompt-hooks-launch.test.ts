import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startCustomEndpointFixture } from "@/engine/providers/openai/__tests__/endpoint-fixture.ts";
import { appendRecord, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  CONTEXT_FRAME,
  FIXTURE_CONTEXT,
  FIXTURE_REFUSAL,
  HOOK_BODY,
  hookInputs,
  occurrences,
  writePromptHook,
} from "./prompt-hook-fixture.ts";

const entry = fileURLToPath(new URL("../../../main.ts", import.meta.url));
/** A launch boots the whole CLI from source, which a loaded machine can make slow. */
const LAUNCH_TIMEOUT_MS = 60_000;
const SESSION_ID = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
const EARLIER_PROMPT = "fixture earlier prompt";

let root: string;
let workspace: string;
let endpoint: ReturnType<typeof startCustomEndpointFixture>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "print-prompt-hooks-launch-")));
  workspace = join(root, "workspace");
  mkdirSync(workspace);
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "config"));
  endpoint = startCustomEndpointFixture({ models: [{ id: "fixture-model" }] });
  writeFileSync(
    join(root, "config", "settings.json"),
    JSON.stringify({
      defaultProvider: "openai",
      defaultModel: "fixture-model",
      memoryRecall: false,
      hooks: { UserPromptSubmit: [writePromptHook(root, HOOK_BODY.secretGate)] },
    }),
  );
});

afterEach(() => {
  endpoint.stop();
  removeScratch(root);
});

interface Launch {
  code: number;
  stdout: string;
  stderr: string;
}

/** `otherside <args>` in the workspace, against the fixture endpoint, with `stdin` piped in. */
async function launch(args: string[], stdin?: string): Promise<Launch> {
  const child = Bun.spawn([process.execPath, "run", entry, ...args], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(root, "home"),
      OTHERSIDE_CONFIG_DIR: join(root, "config"),
      TMPDIR: root,
      NO_COLOR: "1",
      OTHERSIDE_DISABLE_CRON: "1",
      OTHERSIDE_OPENAI_BASE_URL: endpoint.url,
      OTHERSIDE_OPENAI_API_KEY: "fixture-key",
    },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function modelRequests(): string[] {
  return endpoint.requests
    .filter((request) => request.path.endsWith("/chat/completions"))
    .map((request) => JSON.stringify(request.body));
}

/** A session an earlier interactive run left in the workspace, for the launch to resume. */
async function writeEarlierSession(): Promise<{ path: string; content: string }> {
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  try {
    const session = new Session(SESSION_ID, workspace);
    await appendRecord(session, {
      type: "user_message",
      ts: "2026-01-01T00:00:00Z",
      content: EARLIER_PROMPT,
    });
    await appendRecord(session, {
      type: "assistant_message",
      ts: "2026-01-01T00:00:01Z",
      content: "fixture earlier answer",
    });
    const path = sessionPathForCwd(workspace, SESSION_ID);
    await enqueueWrite(path, async () => {});
    return { path, content: readFileSync(path, "utf8") };
  } finally {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  }
}

function frames(stdout: string): Record<string, unknown>[] {
  return stdout
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);
}

describe("a launched print run screens its prompt", () => {
  it(
    "blocks a prompt read from stdin before any request",
    async () => {
      const prompt = "fixture stdin prompt with a secret";
      const run = await launch(["-p", "--output-format", "stream-json", "--verbose"], prompt);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`prompt blocked by hook: ${FIXTURE_REFUSAL}\n`);
      expect(frames(run.stdout).at(-1)).toMatchObject({
        type: "result",
        subtype: "error_during_execution",
        terminal_reason: "hook_stopped",
        errors: [FIXTURE_REFUSAL],
      });
      expect(modelRequests()).toEqual([]);
      expect(hookInputs(root)).toEqual([{ hook_event_name: "UserPromptSubmit", prompt }]);
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "sends a prompt read from stdin with its hook context once",
    async () => {
      const prompt = "fixture stdin prompt";
      const run = await launch(["-p"], prompt);

      expect(run.code).toBe(0);
      expect(run.stdout).toBe("Fixture answer.\n");
      const requests = modelRequests();
      expect(requests).toHaveLength(1);
      expect(occurrences(requests[0] ?? "", FIXTURE_CONTEXT)).toBe(1);
      expect((requests[0] ?? "").indexOf(prompt)).toBeLessThan(
        (requests[0] ?? "").indexOf(CONTEXT_FRAME),
      );
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "blocks a resumed prompt without touching the resumed session",
    async () => {
      const earlier = await writeEarlierSession();
      const run = await launch(["-p", "--resume", SESSION_ID, "fixture resumed secret"]);

      expect(run.code).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`prompt blocked by hook: ${FIXTURE_REFUSAL}\n`);
      expect(modelRequests()).toEqual([]);
      expect(readFileSync(earlier.path, "utf8")).toBe(earlier.content);
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "sends a continued prompt after the earlier conversation, with its context once",
    async () => {
      await writeEarlierSession();
      const prompt = "fixture continued prompt";
      const run = await launch(["-p", "-c", "--output-format", "json", prompt]);

      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({
        subtype: "success",
        result: "Fixture answer.",
      });
      const requests = modelRequests();
      expect(requests).toHaveLength(1);
      const body = requests[0] ?? "";
      expect(body.indexOf(EARLIER_PROMPT)).toBeGreaterThan(-1);
      expect(body.indexOf(EARLIER_PROMPT)).toBeLessThan(body.indexOf(prompt));
      expect(body.indexOf(prompt)).toBeLessThan(body.indexOf(CONTEXT_FRAME));
      expect(occurrences(body, FIXTURE_CONTEXT)).toBe(1);
    },
    LAUNCH_TIMEOUT_MS,
  );
});
