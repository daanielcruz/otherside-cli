import { chmodSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Builds a synthetic external session store under a disposable home: every
 * session, path, title and value is invented. Run directly to write one:
 * `bun src/engine/import/__tests__/fixtures/external-store.ts <home>`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const RECORDED_VERSION = "2.1.316";
const FUTURE_VERSION = "9.9.9";
const MODEL = "claude-opus-5-5";
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export const STORE_DIRNAME = ".claude";
export const STORE_CONFIG_FILENAME = ".claude.json";

type Line = Record<string, unknown>;

export interface FixtureSession {
  id: string;
  cwd: string;
  folder: string;
  path: string;
  lastAt: number;
}

export interface ExternalStoreFixture {
  home: string;
  storeRoot: string;
  configFile: string;
  directories: {
    shop: string;
    gone: string;
    collisionDash: string;
    collisionNested: string;
    notes: string;
    probed: string;
    ambiguousDash: string;
    ambiguousNested: string;
  };
  sessions: {
    rich: FixtureSession;
    compacted: FixtureSession;
    torn: FixtureSession;
    gone: FixtureSession;
    collisionDash: FixtureSession;
    collisionNested: FixtureSession;
  };
  subagentId: string;
  toolResultFile: string;
  /** Files a reader must never open. */
  secrets: string[];
}

export interface BuildExternalStoreInput {
  home: string;
  now?: number;
}

export function folderNameFor(directory: string): string {
  return directory.replace(/[^A-Za-z0-9]/g, "-");
}

function fixtureUuid(scope: number, index: number): string {
  const tail = `${scope.toString(16).padStart(4, "0")}${index.toString(16).padStart(8, "0")}`;
  return `00000000-0000-4000-8000-${tail}`;
}

interface ChainWriter {
  sessionId: string;
  cwd: string;
  clock: () => string;
  node: (fields: Line, parent: string | null) => Line;
}

function chainWriter(sessionId: string, cwd: string, scope: number, startAt: number): ChainWriter {
  let index = 0;
  let at = startAt;
  const clock = (): string => {
    at += 2_000;
    return new Date(at).toISOString();
  };
  return {
    sessionId,
    cwd,
    clock,
    node: (fields, parent) => {
      index += 1;
      return {
        parentUuid: parent,
        isSidechain: false,
        userType: "external",
        cwd,
        sessionId,
        version: RECORDED_VERSION,
        gitBranch: "main",
        entrypoint: "cli",
        uuid: fixtureUuid(scope, index),
        timestamp: clock(),
        ...fields,
      };
    },
  };
}

function usage(input: number, output: number, cacheRead = 0): Line {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cacheRead,
  };
}

function assistant(id: string, block: Line, blockUsage: Line, stop: string | null = null): Line {
  return {
    type: "assistant",
    requestId: `req_${id}`,
    message: {
      id,
      type: "message",
      role: "assistant",
      model: MODEL,
      content: [block],
      stop_reason: stop,
      usage: blockUsage,
    },
  };
}

function userText(content: unknown, extra: Line = {}): Line {
  return { type: "user", message: { role: "user", content }, ...extra };
}

function toolResult(callId: string, content: unknown, extra: Line = {}): Line {
  return userText([{ type: "tool_result", tool_use_id: callId, content, is_error: false }], extra);
}

function image(): Line {
  return { type: "image", source: { type: "base64", media_type: "image/png", data: PIXEL_PNG } };
}

interface RichSessionInput {
  writer: ChainWriter;
  storeRoot: string;
  folder: string;
  subagentId: string;
}

function richSessionLines(input: RichSessionInput): Line[] {
  const { writer, storeRoot, folder, subagentId } = input;
  const { node, sessionId } = writer;
  const spillPath = join(storeRoot, "projects", folder, sessionId, "tool-results", "toolu_r5.txt");
  const lines: Line[] = [];
  const push = (line: Line): string => {
    lines.push(line);
    return line.uuid as string;
  };
  lines.push({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId });
  const u1 = push(
    node(
      userText("add a price filter to the catalog page", {
        permissionMode: "bypassPermissions",
        slug: "quiet-catalog-plan",
      }),
      null,
    ),
  );
  const at1 = push(
    node({ type: "attachment", attachment: { type: "date", date: "2026-08-14" } }, u1),
  );
  const meta = push(node(userText("Skill body the user never typed.", { isMeta: true }), at1));
  const u1Usage = usage(120, 300, 4000);
  const a1 = push(
    node(
      assistant(
        "msg_r1",
        {
          type: "thinking",
          thinking: "The filter belongs in the catalog module.",
          signature: "c2lnbmF0dXJlLW9uZQ==",
        },
        u1Usage,
      ),
      meta,
    ),
  );
  const a2 = push(
    node(
      assistant(
        "msg_r1",
        { type: "text", text: "I will read the catalog filters first." },
        u1Usage,
      ),
      a1,
    ),
  );
  const a3 = push(
    node(
      assistant(
        "msg_r1",
        {
          type: "tool_use",
          id: "toolu_r1",
          name: "Read",
          input: { file_path: `${writer.cwd}/src/filters.ts` },
        },
        u1Usage,
        "tool_use",
      ),
      a2,
    ),
  );
  const r1 = push(
    node(
      toolResult("toolu_r1", "export const filters = [];", {
        toolUseResult: {
          type: "text",
          file: { filePath: `${writer.cwd}/src/filters.ts`, numLines: 1 },
        },
        sourceToolAssistantUUID: a3,
        zzFutureKey: { nested: true },
      }),
      a3,
    ),
  );
  const u2Usage = usage(80, 120, 4300);
  const a4 = push(
    node(
      assistant(
        "msg_r2",
        { type: "thinking", thinking: "", signature: "c2lnbmF0dXJlLXR3bw==" },
        u2Usage,
      ),
      r1,
    ),
  );
  const a5 = push(
    node(
      assistant(
        "msg_r2",
        { type: "tool_use", id: "toolu_r2", name: "Bash", input: { command: "ls src" } },
        u2Usage,
      ),
      a4,
    ),
  );
  const a6 = push(
    node(
      assistant(
        "msg_r2",
        { type: "tool_use", id: "toolu_r3", name: "Grep", input: { pattern: "price" } },
        u2Usage,
        "tool_use",
      ),
      a5,
    ),
  );
  push(node(toolResult("toolu_r2", "filters.ts\ncatalog.ts"), a5));
  const r3 = push(node(toolResult("toolu_r3", "src/catalog.ts:4: price"), a6));
  const u3Usage = usage(60, 90, 4500);
  const a7 = push(
    node(
      assistant(
        "msg_r3",
        {
          type: "tool_use",
          id: "toolu_r4",
          name: "mcp__browser__screenshot",
          input: { url: "http://localhost:3000" },
        },
        u3Usage,
        "tool_use",
      ),
      r3,
    ),
  );
  const r4 = push(
    node(
      toolResult("toolu_r4", [{ type: "text", text: "Captured the catalog page." }, image()]),
      a7,
    ),
  );
  const u4Usage = usage(40, 70, 4700);
  const a8 = push(
    node(
      assistant(
        "msg_r4",
        { type: "tool_use", id: "toolu_r5", name: "Bash", input: { command: "cat build.log" } },
        u4Usage,
        "tool_use",
      ),
      r4,
    ),
  );
  const r5 = push(
    node(
      toolResult(
        "toolu_r5",
        `Output too large (42KB). Full output saved to: ${spillPath}\n\nPreview: build ok`,
      ),
      a8,
    ),
  );
  const a9 = push(
    node(
      assistant(
        "msg_r5",
        { type: "text", text: "The filter is in place." },
        usage(30, 20, 4800),
        "end_turn",
      ),
      r5,
    ),
  );
  const turn = push(node({ type: "system", subtype: "turn_duration", durationMs: 41000 }, a9));
  const u2 = push(
    node(
      userText([{ type: "text", text: "match this mockup" }, image()], { imagePasteIds: [1] }),
      turn,
    ),
  );
  const a10 = push(
    node(
      assistant(
        "msg_r6",
        {
          type: "tool_use",
          id: "toolu_r6",
          name: "Agent",
          input: {
            description: "Compare layouts",
            prompt: "Compare the mockup with the page.",
            subagent_type: "general-purpose",
          },
        },
        usage(50, 60, 4900),
        "tool_use",
      ),
      u2,
    ),
  );
  const r6 = push(
    node(
      toolResult("toolu_r6", [
        { type: "text", text: "The layouts match except for spacing." },
        {
          type: "text",
          text: `agentId: ${subagentId}\n<usage>total_tokens: 1200\ntool_uses: 1\nduration_ms: 3000</usage>`,
        },
      ]),
      a10,
    ),
  );
  const err = push(
    node(
      {
        type: "assistant",
        isApiErrorMessage: true,
        error: "overloaded",
        message: {
          id: "msg_error",
          type: "message",
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "API Error: overloaded" }],
          stop_reason: "stop_sequence",
          usage: usage(0, 0),
        },
      },
      r6,
    ),
  );
  const a11 = push(
    node(
      assistant(
        "msg_r7",
        { type: "text", text: "Spacing fixed." },
        usage(70, 40, 5000),
        "end_turn",
      ),
      err,
    ),
  );
  const local = push(
    node(
      {
        type: "system",
        subtype: "local_command",
        content: "<local-command-stdout>model set</local-command-stdout>",
        level: "info",
      },
      a11,
    ),
  );
  const abandoned = push(node(userText("try a slider instead"), local));
  push(
    node(
      assistant("msg_r8", { type: "text", text: "Slider added." }, usage(20, 20, 5100), "end_turn"),
      abandoned,
    ),
  );
  const u4 = push(node(userText("use a dropdown instead"), local));
  const leaf = push(
    node(
      assistant(
        "msg_r9",
        { type: "text", text: "Dropdown added." },
        usage(25, 30, 5200),
        "end_turn",
      ),
      u4,
    ),
  );
  push(
    node(
      {
        type: "attachment",
        attachment: { type: "zz-future-attachment", payload: 1 },
        version: FUTURE_VERSION,
      },
      leaf,
    ),
  );
  lines.push(
    { type: "ai-title", sessionId, aiTitle: "Price filter for the catalog" },
    { type: "custom-title", sessionId, customTitle: "Catalog price filter" },
    { type: "last-prompt", sessionId, lastPrompt: "use a dropdown instead", leafUuid: leaf },
    {
      type: "cost-state",
      sessionId,
      totalCostUSD: 1.25,
      totalAPIDuration: 52000,
      modelUsage: { [MODEL]: { inputTokens: 495, outputTokens: 750, costUSD: 1.25 } },
    },
    { type: "file-history-snapshot", messageId: u1, snapshot: { trackedFileBackups: {} } },
    { type: "queue-operation", operation: "enqueue", sessionId, content: "and add tests" },
    { type: "api-request", v: 1, sessionId, hash: "h-request" },
    { type: "api-request-blob", v: 1, hash: "h-blob", body: "placeholder request body" },
    { type: "api-request-shape", v: 1, sessionId, hash: "h-shape" },
    {
      type: "session-owner",
      sessionId,
      accountUuid: "account-placeholder",
      organizationUuid: "org-placeholder",
    },
    {
      type: "frame-link",
      sessionId,
      frameUrl: "https://example.test/frame/1",
      title: "Catalog preview",
    },
    { type: "tools-used", sessionId, tools: ["Read", "Bash"] },
    { type: "zz-future-kind", v: 1, sessionId, value: "unknown to every reader" },
  );
  return lines;
}

function compactedSessionLines(writer: ChainWriter): Line[] {
  const { node, sessionId, cwd } = writer;
  const c1 = node(userText("set up the checkout"), null);
  const c2 = node(
    assistant("msg_c1", { type: "text", text: "Checkout scaffolded." }, usage(900, 400)),
    c1.uuid as string,
  );
  const c3 = node(userText("add a coupon field"), c2.uuid as string);
  const c4 = node(
    assistant("msg_c2", { type: "text", text: "Coupon field added." }, usage(1200, 300)),
    c3.uuid as string,
  );
  const boundary = node(
    {
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
      logicalParentUuid: c4.uuid,
      compactMetadata: { trigger: "auto", preTokens: 150000, postTokens: 9000 },
    },
    null,
  );
  const summary = node(
    userText(
      "This session is being continued from a previous conversation. Summary: checkout with a coupon field.",
      {
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      },
    ),
    boundary.uuid as string,
  );
  const movedCwd = join(cwd, "packages", "web");
  const c5: Line = {
    ...node(userText("now validate the coupon"), summary.uuid as string),
    cwd: movedCwd,
  };
  const c6: Line = {
    ...node(
      assistant("msg_c3", { type: "text", text: "Validation added." }, usage(300, 200)),
      c5.uuid as string,
    ),
    cwd: movedCwd,
  };
  return [
    c1,
    c2,
    c3,
    c4,
    boundary,
    summary,
    c5,
    c6,
    { type: "ai-title", sessionId, aiTitle: "Checkout coupon" },
  ];
}

function tornSessionText(writer: ChainWriter): string {
  const { node } = writer;
  const t1 = node(userText("run the test suite"), null);
  const t2 = node(
    assistant(
      "msg_t1",
      { type: "tool_use", id: "toolu_t1", name: "Bash", input: { command: "make test" } },
      usage(10, 10),
      "tool_use",
    ),
    t1.uuid as string,
  );
  const whole = [t1, t2].map((line) => JSON.stringify(line)).join("\n");
  return `${whole}\n{"type":"user","uuid":"${fixtureUuid(9, 99)}","parentUuid":"${t2.uuid}","message":{"role":"us`;
}

function simpleSessionLines(writer: ChainWriter, prompt: string, reply: string): Line[] {
  const first = writer.node(userText(prompt), null);
  const second = writer.node(
    assistant(
      `msg_${writer.sessionId.slice(-4)}`,
      { type: "text", text: reply },
      usage(15, 25),
      "end_turn",
    ),
    first.uuid as string,
  );
  return [first, second];
}

function subagentLines(writer: ChainWriter, agentId: string): Line[] {
  const side = (line: Line): Line => ({ ...line, isSidechain: true, agentId });
  const s1 = side(writer.node(userText("Compare the mockup with the page."), null));
  const s2 = side(
    writer.node(
      assistant(
        "msg_s1",
        { type: "thinking", thinking: "Check the spacing first.", signature: "c2lkZQ==" },
        usage(5, 9),
      ),
      s1.uuid as string,
    ),
  );
  const s3 = side(
    writer.node(
      assistant(
        "msg_s1",
        { type: "tool_use", id: "toolu_s1", name: "Read", input: { file_path: "mockup.png" } },
        usage(5, 9),
        "tool_use",
      ),
      s2.uuid as string,
    ),
  );
  const s4 = side(writer.node(toolResult("toolu_s1", [image()]), s3.uuid as string));
  const s5 = side(
    writer.node(
      assistant(
        "msg_s2",
        { type: "text", text: "The layouts match except for spacing." },
        usage(6, 12),
        "end_turn",
      ),
      s4.uuid as string,
    ),
  );
  return [s1, s2, s3, s4, s5];
}

function writeText(path: string, text: string | Uint8Array, mtimeMs?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mtimeMs !== undefined) {
    const at = new Date(mtimeMs);
    utimesSync(path, at, at);
  }
}

function writeLines(path: string, lines: Line[], mtimeMs: number): void {
  writeText(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, mtimeMs);
}

function lastTimestamp(lines: Line[]): number {
  let latest = 0;
  for (const line of lines) {
    if (typeof line.timestamp === "string") latest = Math.max(latest, Date.parse(line.timestamp));
  }
  return latest;
}

export function buildExternalStore(input: BuildExternalStoreInput): ExternalStoreFixture {
  const { home } = input;
  const now = input.now ?? Date.now();
  const storeRoot = join(home, STORE_DIRNAME);
  const configFile = join(home, STORE_CONFIG_FILENAME);
  const work = join(home, "work");
  const directories = {
    shop: join(work, "shop"),
    gone: join(work, "gone-app"),
    collisionDash: join(work, "a-b"),
    collisionNested: join(work, "a", "b"),
    notes: join(work, "notes"),
    probed: join(work, "probe-me"),
    ambiguousDash: join(work, "x-y"),
    ambiguousNested: join(work, "x", "y"),
  };
  for (const [key, directory] of Object.entries(directories)) {
    if (key !== "gone") mkdirSync(directory, { recursive: true });
  }
  const projectFolder = (directory: string): string =>
    join(storeRoot, "projects", folderNameFor(directory));

  const sessionAt = (
    cwd: string,
    scope: number,
    daysAgo: number,
  ): { writer: ChainWriter; session: Omit<FixtureSession, "lastAt"> } => {
    const id = fixtureUuid(0xa000 + scope, 0);
    const folder = folderNameFor(cwd);
    return {
      writer: chainWriter(id, cwd, scope, now - daysAgo * DAY_MS),
      session: { id, cwd, folder, path: join(storeRoot, "projects", folder, `${id}.jsonl`) },
    };
  };

  const subagentId = "a1b2c3d4e5f60718";
  const rich = sessionAt(directories.shop, 1, 90);
  const richLines = richSessionLines({
    writer: rich.writer,
    storeRoot,
    folder: rich.session.folder,
    subagentId,
  });
  const richLast = lastTimestamp(richLines);
  writeLines(rich.session.path, richLines, richLast);
  const sessionDir = join(projectFolder(directories.shop), rich.session.id);
  writeLines(
    join(sessionDir, "subagents", `agent-${subagentId}.jsonl`),
    subagentLines(
      chainWriter(rich.session.id, directories.shop, 0x51, now - 90 * DAY_MS),
      subagentId,
    ),
    richLast,
  );
  writeText(
    join(sessionDir, "subagents", `agent-${subagentId}.meta.json`),
    JSON.stringify({
      agentType: "general-purpose",
      description: "Compare layouts",
      finished: true,
    }),
    richLast,
  );
  const toolResultFile = join(sessionDir, "tool-results", "toolu_r5.txt");
  writeText(toolResultFile, "build ok\n".repeat(64), richLast);
  writeText(
    join(sessionDir, "tool-results", "toolu_r4.png"),
    Buffer.from(PIXEL_PNG, "base64"),
    richLast,
  );

  const compacted = sessionAt(directories.shop, 2, 40);
  const compactedLines = compactedSessionLines(compacted.writer);
  writeLines(compacted.session.path, compactedLines, lastTimestamp(compactedLines));

  const torn = sessionAt(directories.shop, 3, 2);
  writeText(torn.session.path, tornSessionText(torn.writer), now - 2 * DAY_MS + 10_000);

  const gone = sessionAt(directories.gone, 4, 20);
  const goneLines = simpleSessionLines(
    gone.writer,
    "sketch the landing page",
    "Landing page sketched.",
  );
  writeLines(gone.session.path, goneLines, lastTimestamp(goneLines));

  const collisionDash = sessionAt(directories.collisionDash, 5, 5);
  const dashLines = simpleSessionLines(
    collisionDash.writer,
    "rename the module",
    "Module renamed.",
  );
  writeLines(collisionDash.session.path, dashLines, lastTimestamp(dashLines));
  const collisionNested = sessionAt(directories.collisionNested, 6, 4);
  const nestedLines = simpleSessionLines(
    collisionNested.writer,
    "split the package",
    "Package split.",
  );
  writeLines(collisionNested.session.path, nestedLines, lastTimestamp(nestedLines));

  for (const directory of [directories.notes, directories.probed, directories.ambiguousDash]) {
    const memory = join(projectFolder(directory), "memory");
    writeText(join(memory, "MEMORY.md"), "- [Build](build.md) — how the project builds\n");
    writeText(
      join(memory, "build.md"),
      "---\nname: build\ndescription: build notes\ntype: project\n---\nRun make.\n",
    );
  }

  writeText(
    configFile,
    JSON.stringify({
      oauthAccount: { emailAddress: "person@example.test", displayName: "Placeholder Person" },
      projects: {
        [directories.notes]: { allowedTools: [], hasTrustDialogAccepted: true },
        [directories.shop]: { allowedTools: ["Bash(npm run *)"] },
        [join(work, "pruned-long-ago")]: {},
      },
    }),
  );
  writeText(join(storeRoot, "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
  writeText(join(storeRoot, "plans", "quiet-catalog-plan.md"), "# Plan\n\nAdd the filter.\n");
  writeText(join(storeRoot, "file-history", rich.session.id, "0123456789abcdef@v1"), "before\n");
  writeText(
    join(directories.shop, ".claude", "settings.local.json"),
    JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "true" }] }] },
      permissions: { allow: ["Bash(npm run *)"], deny: ["Read(./secrets/**)"] },
    }),
  );
  writeText(
    join(directories.shop, ".mcp.json"),
    JSON.stringify({ mcpServers: { tracker: { type: "http", url: "https://mcp.example.test" } } }),
  );
  const secrets = [
    join(storeRoot, ".credentials.json"),
    join(storeRoot, "settings.json.before-update"),
    join(storeRoot, "backups", "settings.json.bak"),
  ];
  for (const secret of secrets) {
    writeText(secret, JSON.stringify({ token: "placeholder-not-a-secret" }));
    chmodSync(secret, 0o000);
  }

  const finish = (
    entry: { session: Omit<FixtureSession, "lastAt"> },
    lastAt: number,
  ): FixtureSession => ({
    ...entry.session,
    lastAt,
  });
  return {
    home,
    storeRoot,
    configFile,
    directories,
    sessions: {
      rich: finish(rich, richLast),
      compacted: finish(compacted, lastTimestamp(compactedLines)),
      torn: finish(torn, now - 2 * DAY_MS + 10_000),
      gone: finish(gone, lastTimestamp(goneLines)),
      collisionDash: finish(collisionDash, lastTimestamp(dashLines)),
      collisionNested: finish(collisionNested, lastTimestamp(nestedLines)),
    },
    subagentId,
    toolResultFile,
    secrets,
  };
}

if (import.meta.main) {
  const home = process.argv[2];
  if (home === undefined) {
    console.error("usage: external-store.ts <disposable home>");
    process.exit(2);
  }
  const fixture = buildExternalStore({ home });
  console.log(JSON.stringify(fixture, null, 2));
}
