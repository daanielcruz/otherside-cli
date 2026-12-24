import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FixtureRoute,
  forkWorkspace,
  scriptProvider,
  thoughtReply,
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
  type RequestCost,
  reportReuse,
  watchDroppedBlocks,
} from "./cache-measurement.ts";

// Measures, on the signed-in account, what one conversation still reads from its cache
// after a restart, an edited instruction file, a new day and a compaction. Every step is
// a process of its own, as leaving and resuming is. Spends real quota: about twelve requests.
//   bun scripts/measure-resume-cache.ts <provider> <model>
//   bun scripts/measure-resume-cache.ts <provider> <model> --scripted   (no account, no network)
const args = process.argv.slice(2);
const [providerId, model] = args;
if (!isProviderId(providerId) || !model) {
  console.error("Usage: bun scripts/measure-resume-cache.ts <provider> <model> [--scripted]");
  process.exit(1);
}
const route: FixtureRoute = { provider: providerId, model };
const scripted = args.includes("--scripted");

/** What one step leaves for the next. */
interface Progress {
  sessionId: string;
  last: RequestCost;
}

interface StepContext {
  inventory: SessionInventory;
  project: string;
  progress: Progress | null;
}

type Step = (context: StepContext) => Promise<OpenSession>;

const STEPS: Readonly<Record<string, Step>> = {
  open: async ({ inventory, project }) => {
    const opened = await inventory.create({ cwd: project, mcpServers: [] });
    const target = opened.broker.read();
    if (target.provider !== route.provider || target.model !== route.model)
      opened.broker.dispatch({
        kind: "set_route",
        route,
        source: "picker",
        requestedModel: route.model,
        fastMode: false,
      });
    opened.broker.dispatch({ kind: "set_permission_mode", mode: "yolo" });
    await inventory.saveSelection(opened);
    await userTurn(
      opened,
      "Read picture.png and notes.txt. Say what the picture shows and work out carefully how many distinct letters notes.txt uses.",
    );
    await userTurn(opened, "Check that count again by a different method.");
    return opened;
  },
  resume: async (context) => {
    const opened = await resumed(context);
    await turnAfter("Resumed in a new process", opened, previous(context));
    const before = lastMainRequest();
    writeFileSync(join(context.project, "OTHERSIDE.md"), "Keep answers short and in English.\n");
    await turnAfter("After an instruction file changed", opened, before);
    return opened;
  },
  nextDay: async (context) => {
    const opened = await resumed(context);
    await turnAfter("Resumed on another date", opened, previous(context));
    return opened;
  },
  compact: async (context) => {
    const opened = await resumed(context);
    const before = measured.length;
    await opened.agent.forceCompact();
    reportReuse("The request that compacts", previous(context), measured[before]);
    await turnAfter("First turn after the compaction", opened, previous(context));
    await turnAfter("Second turn after the compaction", opened, lastMainRequest());
    return opened;
  },
  resumeCompacted: async (context) => {
    const opened = await resumed(context);
    await turnAfter("Compacted conversation resumed", opened, previous(context));
    return opened;
  },
};

function previous({ progress }: StepContext): RequestCost {
  if (progress === null) throw new Error("No earlier step left a request");
  return progress.last;
}

async function resumed({ inventory, project, progress }: StepContext): Promise<OpenSession> {
  if (progress === null) throw new Error("No earlier step left a conversation");
  return inventory.resume(progress.sessionId, { cwd: project, mcpServers: [] });
}

async function turnAfter(name: string, opened: OpenSession, before: RequestCost): Promise<void> {
  const from = measured.length;
  await userTurn(opened, "Think it through once more: is that count right? Answer in one sentence.");
  reportReuse(name, before, measured.slice(from).find(carriesConversation));
}

/** Side requests, such as the one that names a session, declare no tools. */
function carriesConversation({ ctx, body }: MeasuredRequest): boolean {
  return ctx.agentOwnerId === undefined && Array.isArray(body.tools) && body.tools.length > 0;
}

function lastMainRequest(): MeasuredRequest {
  const request = measured.findLast(carriesConversation);
  if (request === undefined) throw new Error("The conversation sent nothing");
  return request;
}

function readProgress(path: string): Progress | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Progress;
  } catch {
    return null;
  }
}

async function runStep(name: string, project: string): Promise<void> {
  const step = STEPS[name];
  if (step === undefined) throw new Error(`Unknown step ${name}`);
  process.chdir(project);
  bootstrapLlmApiRegistry();
  registerAllBuiltins();
  const progressPath = join(project, "..", "progress.json");
  const progress = readProgress(progressPath);
  if (scripted)
    scriptProvider(
      route.provider,
      name === "open"
        ? [
            thoughtReply("Reading both files first.", [
              {
                id: "toolu_picture",
                name: "Read",
                input: { file_path: join(project, "picture.png") },
              },
              { id: "toolu_notes", name: "Read", input: { file_path: join(project, "notes.txt") } },
            ]),
          ]
        : [],
    );
  else watchDroppedBlocks();
  measureRequests(route.provider);
  const inventory = new SessionInventory(() => null);
  try {
    const opened = await step({ inventory, project, progress });
    const { body, inputTokens, cacheRead, cacheWritten } = lastMainRequest();
    const next: Progress = {
      sessionId: opened.session.id,
      last: { body, inputTokens, cacheRead, cacheWritten },
    };
    writeFileSync(progressPath, JSON.stringify(next));
  } finally {
    await inventory.closeAll();
  }
}

/** A time zone where it is already, or still, another day than here. */
function zoneOnAnotherDate(): string {
  const dateIn = (timeZone?: string): string =>
    new Date().toLocaleDateString("en-CA", timeZone === undefined ? {} : { timeZone });
  const zone = ["Pacific/Kiritimati", "Pacific/Pago_Pago"].find((name) => dateIn(name) !== dateIn());
  if (zone === undefined) throw new Error("No time zone is on another date");
  return zone;
}

async function runAllSteps(): Promise<void> {
  const workspace = scripted ? forkWorkspace(route) : liveWorkspace();
  try {
    copyFileSync(
      join(import.meta.dir, "..", "assets", "banner.png"),
      join(workspace.project, "picture.png"),
    );
    writeFileSync(join(workspace.project, "OTHERSIDE.md"), "Keep answers short.\n");
    for (const name of Object.keys(STEPS)) {
      const child = Bun.spawn(
        [process.execPath, import.meta.path, ...args, `--step=${name}`, `--in=${workspace.project}`],
        {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, ...(name === "nextDay" ? { TZ: zoneOnAnotherDate() } : {}) },
          stdio: ["ignore", "inherit", "inherit"],
        },
      );
      if ((await child.exited) !== 0) throw new Error(`Step ${name} failed`);
    }
  } finally {
    workspace.restore();
  }
}

const option = (name: string): string | undefined =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const step = option("step");
const project = option("in");
if (step !== undefined && project !== undefined) await runStep(step, project);
else await runAllSteps();
process.exit(0);
