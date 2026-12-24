import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchForkFromDirective } from "@/engine/background/subagents/fork/spawn-from-directive.ts";
import {
  clearForkLifecyclesForTests,
  resumeForkWithMessage,
} from "@/engine/background/subagents/lifecycle.ts";
import {
  clear as clearBackgroundTasks,
  get as getBackgroundTask,
} from "@/engine/background/tasks/background.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { openProviderStream } from "@/engine/queue/runtime/turn/stream.ts";
import { copySession } from "@/engine/session/copy.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { getSessionOpening } from "@/engine/translator/index.ts";
import { scratchpadDirFor } from "@/harness/routines/scratchpad.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { SessionSetup } from "@/modes/acp/protocol/schema.ts";
import { type OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import { applyPrintSessionFlags } from "@/modes/print/flags.ts";
import {
  CLAUDE_ROUTE,
  type ForkWorkspace,
  firstDifference,
  forkWorkspace,
  GROK_ROUTE,
  lastSent,
  replayedThinking,
  type SentRequest,
  scriptProvider,
  thoughtReply,
  userTurn,
} from "./fork-prefix-fixture.ts";

// Each test runs several whole turns, which a loaded machine can make slow.
setDefaultTimeout(30_000);

const OWN_SCRATCHPAD = /Your scratchpad directory is now (\S+)\. /g;

let workspace: ForkWorkspace;
let inventory: SessionInventory;
let setup: SessionSetup;

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

afterEach(async () => {
  await inventory.closeAll();
  providers.removeOverride("anthropic");
  providers.removeOverride("xai");
  forgetProcessState();
  workspace.restore();
});

/** What a process loses when it ends: every agent, task and loaded tool it held in memory. */
function forgetProcessState(): void {
  clearBackgroundTasks();
  clearForkLifecyclesForTests();
  clearDeferredAnnouncements();
  _resetWireLatchesForTests();
}

function call(id: string, name: string, input: Record<string, unknown>): ToolCall {
  return { id, name, input };
}

/** The folders a request tells its conversation are its own, in the order they were told. */
function toldScratchpads(request: SentRequest): string[] {
  return [...JSON.stringify(request.body).matchAll(OWN_SCRATCHPAD)].map(
    (match) => JSON.parse(`"${match[1] ?? ""}"`) as string,
  );
}

function expectWholePrefix(parent: SentRequest, child: SentRequest): void {
  expect(firstDifference(parent, child)).toBeNull();
  const thoughts = replayedThinking(parent);
  expect(thoughts.length).toBeGreaterThan(0);
  expect(replayedThinking(child).slice(0, thoughts.length)).toEqual(thoughts);
}

function forkContext(parent: OpenSession): RequestContext {
  return {
    ...makeRequestContext(parent.agent.deps),
    parentMessages: [...parent.session.messages],
  };
}

async function agentSettled(agentId: string): Promise<void> {
  do await Bun.sleep(2);
  while (getBackgroundTask(agentId)?.status === "running");
}

async function slashFork(parent: OpenSession, directive: string): Promise<string> {
  const launched = launchForkFromDirective(directive, forkContext(parent), async () => "allow");
  if (launched === null) throw new Error("The conversation could not be forked");
  await agentSettled(launched.agentId);
  return launched.agentId;
}

for (const route of [CLAUDE_ROUTE, GROK_ROUTE]) {
  describe(`a conversation continued from another one, on ${route.provider}`, () => {
    let sent: SentRequest[];
    let parent: OpenSession;

    beforeEach(async () => {
      workspace = forkWorkspace(route);
      inventory = new SessionInventory(() => null);
      setup = { cwd: workspace.project, mcpServers: [] };
      sent = scriptProvider(route.provider, [
        thoughtReply("Reading the notes.", [
          call("call_read", "Read", { file_path: join(workspace.project, "notes.txt") }),
          call("call_load", "ToolSearch", { query: "select:WebFetch" }),
        ]),
        thoughtReply("The notes hold two lines."),
        thoughtReply("Yes, that is all of them."),
      ]);
      parent = await inventory.create(setup);
      await userTurn(parent, "Read the notes file.");
      await userTurn(parent, "Is that everything?");
    });

    /** The first request the opened conversation sends when the user goes on. */
    async function firstRequest(opened: OpenSession): Promise<SentRequest> {
      const before = sent.length;
      await userTurn(opened, "Go on.");
      const first = sent[before];
      if (first === undefined) throw new Error("The conversation sent nothing");
      return first;
    }

    const ownFolder = (id: string): string => scratchpadDirFor(workspace.project, id);

    it("repeats the parent's request in a background fork, and gives each fork its own folder", async () => {
      const parentRequest = lastSent(sent);
      const before = sent.length;
      const first = await slashFork(parent, "Check the notes.");
      const firstChild = sent[before];
      const second = await slashFork(parent, "Check them again.");
      const secondChild = lastSent(sent);
      if (firstChild === undefined) throw new Error("The fork sent nothing");

      expectWholePrefix(parentRequest, firstChild);
      expectWholePrefix(parentRequest, secondChild);
      const folders = [first, second].map((id) => ownFolder(`${parent.session.id}/${id}`));
      expect([firstChild, secondChild].map(toldScratchpads)).toEqual(folders.map((dir) => [dir]));
      expect(folders.every((dir) => existsSync(dir))).toBe(true);
      expect(folders).not.toContain(JSON.stringify(ownFolder(parent.session.id)).slice(1, -1));
    });

    it("repeats the parent's request in a fork the model starts", async () => {
      sent = scriptProvider(route.provider, [
        thoughtReply("Forking.", [
          call("call_fork", "Agent", {
            subagent_type: "fork",
            description: "Check notes",
            prompt: "Check the notes.",
          }),
        ]),
      ]);
      await userTurn(parent, "Have a fork check them.");
      const [parentRequest, child] = sent;
      if (parentRequest === undefined || child === undefined) throw new Error("No fork was sent");
      expect(child.ctx.agentOwnerId).toBeDefined();
      expectWholePrefix(parentRequest, child);
      expect(toldScratchpads(child)).toHaveLength(1);
    });

    it("repeats the parent's request in a copied session, whatever changed since", async () => {
      const parentRequest = lastSent(sent);
      writeFileSync(join(workspace.project, "OTHERSIDE.md"), "Keep answers long.\n");
      const forked = await inventory.fork(parent.session.id, setup);
      const copied = await inventory.resume(await copySession(parent.session.id), setup);

      for (const child of [forked, copied]) {
        const request = await firstRequest(child);
        expectWholePrefix(parentRequest, request);
        expect(request.body.tools).toEqual(parentRequest.body.tools);
        expect(toldScratchpads(request)).toEqual([ownFolder(child.session.id)]);
        expect(JSON.stringify(request.body)).toContain("Keep answers long.");
        expect(existsSync(ownFolder(child.session.id))).toBe(true);
      }
    });

    it("repeats the parent's request in a print run that forks what it resumes", async () => {
      const parentRequest = lastSent(sent);
      const { id } = parent.session;
      await inventory.close(id);
      const resumed = await inventory.resume(id, setup);
      process.env.OTHERSIDE_CLI_FORK_SESSION = "1";
      process.env.OTHERSIDE_CLI_RESUME_ACTIVE = "1";
      const forkId = applyPrintSessionFlags(resumed.agent, {
        cwd: workspace.project,
        sessionId: id,
      });
      expect(forkId).not.toBe(id);
      const request = await firstRequest(resumed);
      expectWholePrefix(parentRequest, request);
      expect(toldScratchpads(request)).toEqual([ownFolder(forkId)]);
      resumed.session.id = id;
    });

    it("tells a copy its folder even when no user opened the turn", async () => {
      const copy = await inventory.fork(parent.session.id, setup);
      const { agent } = copy;
      const before = sent.length;
      for await (const _event of openProviderStream({
        agentDeps: agent.deps,
        injections: agent.injections,
        cancelled: () => false,
      })) {
        // The request is what is under test.
      }
      const request = sent[before];
      if (request === undefined) throw new Error("The copy sent nothing");
      expect(toldScratchpads(request)).toEqual([ownFolder(copy.session.id)]);
    });

    it("holds for a fork of a fork, and tells each its own folder once", async () => {
      const child = await inventory.fork(parent.session.id, setup);
      await userTurn(child, "Go on.");
      await userTurn(child, "And on.");
      const childRequest = lastSent(sent);
      expect(toldScratchpads(childRequest)).toEqual([ownFolder(child.session.id)]);

      const grandchild = await inventory.fork(child.session.id, setup);
      const request = await firstRequest(grandchild);
      expectWholePrefix(childRequest, request);
      expect(toldScratchpads(request)).toEqual([
        ownFolder(child.session.id),
        ownFolder(grandchild.session.id),
      ]);

      const agentsBefore = sent.length;
      const agentId = await slashFork(grandchild, "Check the notes.");
      const agentRequest = sent[agentsBefore];
      if (agentRequest === undefined) throw new Error("The fork sent nothing");
      expect(firstDifference(request, agentRequest)).toBeNull();
      expect(toldScratchpads(agentRequest).at(-1)).toBe(
        ownFolder(`${grandchild.session.id}/${agentId}`),
      );
    });

    it("holds for a fork resumed in another process", async () => {
      const childId = (await inventory.fork(parent.session.id, setup)).session.id;
      await userTurn(inventory.get(childId), "Go on.");
      const childRequest = lastSent(sent);
      await inventory.close(childId);
      forgetProcessState();

      const request = await firstRequest(await inventory.resume(childId, setup));
      expectWholePrefix(childRequest, request);
      expect(toldScratchpads(request)).toEqual([ownFolder(childId)]);
    });

    it("holds after a compaction, even when a restored file changed since", async () => {
      await parent.agent.forceCompact();
      await userTurn(parent, "Go on after the summary.");
      await userTurn(parent, "And on.");
      const parentRequest = lastSent(sent);
      expect(JSON.stringify(parentRequest.body)).toContain("<files-recently-read>");
      writeFileSync(join(workspace.project, "notes.txt"), "rewritten\n");

      const child = await inventory.fork(parent.session.id, setup);
      expectWholePrefix(parentRequest, await firstRequest(child));

      await child.agent.forceCompact();
      const renewed = await firstRequest(child);
      expect(toldScratchpads(renewed)).toEqual([]);
      expect(JSON.stringify(renewed.body)).toContain(
        `Scratchpad directory: ${JSON.stringify(ownFolder(child.session.id)).slice(1, -1)}`,
      );
      expect(JSON.stringify(renewed.body)).not.toContain(
        JSON.stringify(ownFolder(parent.session.id)).slice(1, -1),
      );
    });

    it("holds for a session whose opening was recorded without its scratchpad", async () => {
      const parentRequest = lastSent(sent);
      const { id } = parent.session;
      await inventory.close(id);
      const path = sessionPathForCwd(workspace.project, id);
      const stored = readFileSync(path, "utf8");
      const older = stored.replace(`,"scratchpad":${JSON.stringify(ownFolder(id))}`, "");
      expect(older).not.toBe(stored);
      writeFileSync(path, older);

      const child = await inventory.fork(id, setup);
      expect(getSessionOpening(child.session.id)?.scratchpad).toBe(ownFolder(id));
      expectWholePrefix(parentRequest, await firstRequest(child));
    });

    it("resumes a background fork with its own thinking, here and in another process", async () => {
      sent = scriptProvider(route.provider, [
        thoughtReply("Reading them again.", [
          call("call_reread", "Read", { file_path: join(workspace.project, "notes.txt") }),
          call("call_own_load", "ToolSearch", { query: "select:NotebookEdit" }),
        ]),
      ]);
      const parentId = parent.session.id;
      const agentId = await slashFork(parent, "Check the notes.");
      const resumeAgent = async (opened: OpenSession, message: string): Promise<SentRequest> => {
        const before = sent.length;
        const delivery = await resumeForkWithMessage(agentId, message, forkContext(opened));
        expect(delivery).toMatchObject({ delivered: true, resumed: true });
        await agentSettled(agentId);
        const first = sent[before];
        if (first === undefined) throw new Error("The resumed fork sent nothing");
        return first;
      };

      const spawned = lastSent(sent);
      expectWholePrefix(spawned, await resumeAgent(parent, "And the second line?"));

      const resumedHere = lastSent(sent);
      await inventory.close(parentId);
      forgetProcessState();
      const reopened = await inventory.resume(parentId, setup);
      const elsewhere = await resumeAgent(reopened, "And the first one?");
      expectWholePrefix(resumedHere, elsewhere);
      expect(toldScratchpads(elsewhere)).toEqual([ownFolder(`${parentId}/${agentId}`)]);
    });
  });
}

describe("what a copy on Anthropic keeps from the rules of today", () => {
  beforeEach(async () => {
    workspace = forkWorkspace(CLAUDE_ROUTE);
    inventory = new SessionInventory(() => null);
    setup = { cwd: workspace.project, mcpServers: [] };
  });

  it("places the same cache markers with the same lifetimes as the parent", async () => {
    const sent = scriptProvider("anthropic");
    const parent = await inventory.create(setup);
    await userTurn(parent, "Read the notes file.");
    await userTurn(parent, "Is that everything?");
    const markers = (request: SentRequest): string[] =>
      JSON.stringify(request.body).match(/"cache_control":\{[^}]*\}/g) ?? [];
    const parentMarkers = markers(lastSent(sent));
    const child = await inventory.fork(parent.session.id, setup);
    await userTurn(child, "Go on.");
    expect(parentMarkers.length).toBeGreaterThan(0);
    expect(markers(lastSent(sent))).toEqual(parentMarkers);
  });

  it("leaves out thinking another account signed", async () => {
    const sent = scriptProvider("anthropic");
    const parent = await inventory.create(setup);
    await userTurn(parent, "Read the notes file.");
    const child = await inventory.fork(parent.session.id, setup);
    for (const message of child.session.messages)
      for (const block of message.content)
        if (block.type === "thinking") block.producedAccount = "another-account";
    await userTurn(child, "Go on.");
    expect(replayedThinking(lastSent(sent))).toEqual([]);
  });
});
