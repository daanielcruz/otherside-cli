import { launchForkFromDirective } from "@/engine/background/subagents/fork/spawn-from-directive.ts";
import {
  clearForkLifecyclesForTests,
  resumeForkWithMessage,
} from "@/engine/background/subagents/lifecycle.ts";
import {
  clear as clearBackgroundTasks,
  get as getBackgroundTask,
} from "@/engine/background/tasks/background.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { copySession } from "@/engine/session/copy.ts";
import {
  type FixtureRoute,
  forkWorkspace,
  scriptProvider,
  userTurn,
} from "@/engine/session/opening/__tests__/fork-prefix-fixture.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { bootstrapLlmApiRegistry } from "@/engine/translator/bootstrap.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import { type OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import {
  liveWorkspace,
  type MeasuredRequest,
  measured,
  measureRequests,
  reportReuse,
  watchDroppedBlocks,
} from "./cache-measurement.ts";

// Measures, on the signed-in account, what the first request of each kind of fork reads
// from the parent's cache. Spends real quota: about fifteen requests over a small project.
//   bun scripts/measure-fork-cache.ts <provider> <model>
//   bun scripts/measure-fork-cache.ts <provider> <model> --scripted   (no account, no network)
const [providerId, model, mode] = process.argv.slice(2);
if (!isProviderId(providerId) || !model) {
  console.error("Usage: bun scripts/measure-fork-cache.ts <provider> <model> [--scripted]");
  process.exit(1);
}
const route: FixtureRoute = { provider: providerId, model };
const scripted = mode === "--scripted";

process.env.OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND = "1";
const workspace = scripted ? forkWorkspace(route) : liveWorkspace();
bootstrapLlmApiRegistry();
registerAllBuiltins();
if (scripted) scriptProvider(route.provider);
else watchDroppedBlocks();
measureRequests(route.provider);

const inventory = new SessionInventory(() => null);
const setup = { cwd: workspace.project, mcpServers: [] };

function lastMainRequest(): MeasuredRequest {
  const request = measured.findLast(({ ctx }) => ctx.agentOwnerId === undefined);
  if (request === undefined) throw new Error("The parent sent nothing");
  return request;
}

async function continued(
  name: string,
  parent: MeasuredRequest,
  opened: OpenSession,
): Promise<OpenSession> {
  const before = measured.length;
  await userTurn(opened, "In one sentence, what did we find so far?");
  reportReuse(name, parent, measured[before]);
  return opened;
}

async function settled(agentId: string): Promise<void> {
  do await Bun.sleep(50);
  while (getBackgroundTask(agentId)?.status === "running");
}

try {
  const parent = await inventory.create(setup);
  const target = parent.broker.read();
  if (target.provider !== route.provider || target.model !== route.model)
    parent.broker.dispatch({
      kind: "set_route",
      route,
      source: "picker",
      requestedModel: route.model,
      fastMode: false,
    });
  parent.broker.dispatch({ kind: "set_permission_mode", mode: "yolo" });
  await inventory.saveSelection(parent);
  const parentId = parent.session.id;

  await userTurn(
    parent,
    "Read notes.txt, then work out carefully how many distinct letters its text uses.",
  );
  await userTurn(parent, "Check that count again by a different method.");
  const parentRequest = lastMainRequest();

  const context = (opened: OpenSession) => ({
    ...makeRequestContext(opened.agent.deps),
    parentMessages: [...opened.session.messages],
  });
  let before = measured.length;
  const launched = launchForkFromDirective(
    "In two sentences, say what this conversation found and how it was checked.",
    context(parent),
    async () => "allow",
  );
  if (launched === null) throw new Error("The conversation could not be forked");
  await settled(launched.agentId);
  reportReuse("/fork", parentRequest, measured[before]);
  const agentRequest = measured.at(-1);

  const child = await continued(
    "ACP session/fork",
    parentRequest,
    await inventory.fork(parentId, setup),
  );
  const childRequest = lastMainRequest();
  await continued(
    "--fork-session and the /resume panel's copy",
    parentRequest,
    await inventory.resume(await copySession(parentId), setup),
  );
  await continued(
    "fork of a fork",
    childRequest,
    await inventory.fork(child.session.id, setup),
  );

  await inventory.close(parentId);
  clearBackgroundTasks();
  clearForkLifecyclesForTests();
  const reopened = await inventory.resume(parentId, setup);
  before = measured.length;
  await resumeForkWithMessage(launched.agentId, "Say it once more, shorter.", context(reopened));
  await settled(launched.agentId);
  if (agentRequest) reportReuse("/fork resumed after a restart", agentRequest, measured[before]);

  before = measured.length;
  await userTurn(
    reopened,
    'Call the Agent tool once with subagent_type "fork" and ask it to repeat the count.',
  );
  const spawning = measured[before];
  const spawned = measured.slice(before).find(({ ctx }) => ctx.agentOwnerId !== undefined);
  if (spawning) reportReuse("Agent tool with the fork type", spawning, spawned);

  await reopened.agent.forceCompact();
  await userTurn(reopened, "Think it through once more: is the count right?");
  await userTurn(reopened, "And by a third method?");
  const compacted = lastMainRequest();
  await continued("fork after a compaction", compacted, await inventory.fork(parentId, setup));
} finally {
  await inventory.closeAll();
  workspace.restore();
}
process.exit(0);
