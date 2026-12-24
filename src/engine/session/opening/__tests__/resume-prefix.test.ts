import { afterEach, beforeAll, beforeEach, expect, it, setDefaultTimeout } from "bun:test";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { askSideQuestion } from "@/engine/queue/runtime/side-question.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import type { SessionSetup } from "@/modes/acp/protocol/schema.ts";
import { type OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import {
  CLAUDE_ROUTE,
  type ForkWorkspace,
  firstDifference,
  forkWorkspace,
  lastSent,
  replayedThinking,
  type SentRequest,
  scriptProvider,
  thoughtReply,
  userTurn,
} from "./fork-prefix-fixture.ts";

// Each test runs several whole turns, which a loaded machine can make slow.
setDefaultTimeout(30_000);

const PICTURE = join(import.meta.dir, "../../../../../assets/banner.png");

let workspace: ForkWorkspace;
let inventory: SessionInventory;
let setup: SessionSetup;
let sent: SentRequest[];

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  workspace = forkWorkspace(CLAUDE_ROUTE);
  inventory = new SessionInventory(() => null);
  setup = { cwd: workspace.project, mcpServers: [] };
  sent = scriptProvider(CLAUDE_ROUTE.provider);
});

afterEach(async () => {
  await inventory.closeAll();
  providers.removeOverride(CLAUDE_ROUTE.provider);
  _resetWireLatchesForTests();
  workspace.restore();
});

async function askAside(opened: OpenSession): Promise<void> {
  const ctx = makeRequestContext(opened.agent.deps);
  await askSideQuestion({
    question: "What is this folder?",
    ctx,
    parentSessionId: opened.session.id,
    parentMessages: opened.session.messages,
    config: opened.agent.deps.config,
    history: [],
    signal: new AbortController().signal,
  });
}

async function resumedAfterRestart(opened: OpenSession): Promise<OpenSession> {
  const { id } = opened.session;
  await inventory.close(id);
  return inventory.resume(id, setup);
}

it("resumes a conversation from the opening a side question made before its first turn", async () => {
  const opened = await inventory.create(setup);
  await askAside(opened);
  await userTurn(opened, "Hold on to what the notes say.");
  const before = lastSent(sent);
  writeFileSync(join(workspace.project, "OTHERSIDE.md"), "Keep answers long.\n");

  await userTurn(await resumedAfterRestart(opened), "And now?");

  expect(firstDifference(before, lastSent(sent))).toBeNull();
});

it("asks for a summary over the whole conversation, the picture it read included", async () => {
  copyFileSync(PICTURE, join(workspace.project, "picture.png"));
  sent = scriptProvider(CLAUDE_ROUTE.provider, [
    thoughtReply("Looking at it first.", [
      {
        id: "toolu_picture",
        name: "Read",
        input: { file_path: join(workspace.project, "picture.png") },
      },
    ]),
  ]);
  const opened = await inventory.create(setup);
  await userTurn(opened, "What does picture.png show?");
  await userTurn(opened, "Are you sure?");
  const before = lastSent(sent);

  await opened.agent.forceCompact();

  const summary = lastSent(sent);
  expect(JSON.stringify(before.body)).toContain('"type":"image"');
  expect(firstDifference(before, summary)).toBeNull();
  const thoughts = replayedThinking(before);
  expect(thoughts.length).toBeGreaterThan(0);
  expect(replayedThinking(summary).slice(0, thoughts.length)).toEqual(thoughts);
});
