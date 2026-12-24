import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { readModelListingChange } from "@/kernel/std/types/model-listing.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import type { SessionSetup } from "@/modes/acp/protocol/schema.ts";
import { type OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import {
  CLAUDE_ROUTE,
  type ForkWorkspace,
  firstDifference,
  forkWorkspace,
  lastSent,
  type SentRequest,
  scriptProvider,
  thoughtReply,
  userTurn,
} from "./fork-prefix-fixture.ts";

// Each test runs several whole turns, which a loaded machine can make slow.
setDefaultTimeout(30_000);

const UPDATED = "The list of available models was updated.";

const CREDENTIALS = {
  anthropic: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
  codex: { accessToken: "x" },
  xai: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
} as const;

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
  turnOnMultiProvider();
  inventory = new SessionInventory(() => null);
  setup = { cwd: workspace.project, mcpServers: [] };
  sent = scriptProvider(CLAUDE_ROUTE.provider);
  serve("anthropic", "codex", "xai");
});

afterEach(async () => {
  setCredentialsLoaderForTests(null);
  await inventory.closeAll();
  providers.removeOverride(CLAUDE_ROUTE.provider);
  _resetWireLatchesForTests();
  workspace.restore();
});

function serve(...usable: (keyof typeof CREDENTIALS & ProviderId)[]): void {
  const bundle = Object.fromEntries(usable.map((provider) => [provider, CREDENTIALS[provider]]));
  setCredentialsLoaderForTests(() => bundle as unknown as CredentialsBundle);
}

function turnOnMultiProvider(): void {
  const path = join(workspace.root, "config", "settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...settings, multiProvider: true }));
}

async function resumedAfterRestart(opened: OpenSession): Promise<OpenSession> {
  const { id } = opened.session;
  await inventory.close(id);
  return inventory.resume(id, setup);
}

const systemText = ({ body }: SentRequest): string => JSON.stringify(body.system);

/** The prompt without its first block, which names the request. */
const promptText = ({ body }: SentRequest): string =>
  JSON.stringify(Array.isArray(body.system) ? body.system.slice(1) : body.system);

/** The text of every message that tells of a changed list, oldest first. */
function updates({ body }: SentRequest): string[] {
  const texts: string[] = [];
  JSON.stringify(body.messages, (_key, value) => {
    if (typeof value === "string" && value.includes(UPDATED)) texts.push(value);
    return value;
  });
  return texts;
}

describe("the model list of a conversation", () => {
  it("stays as the conversation began, and a provider that leaves brings the whole new list to the end", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    const before = lastSent(sent);
    expect(systemText(before)).toContain("## xai");
    serve("anthropic", "codex");

    await userTurn(opened, "And now?");

    const after = lastSent(sent);
    expect(firstDifference(before, after)).toBeNull();
    const [update, ...more] = updates(after);
    expect(more).toEqual([]);
    expect(update).toMatch(
      /No longer available: grok-[^;]+ \(xai\)\. The list below is the current/,
    );
    expect(update).toContain("## anthropic\n### Default\n- claude-opus-5-6 (Opus 5.6)");
    expect(update).toContain("## codex");
    expect(update).not.toContain("## xai");
  });

  it("is told once, and again when the provider returns", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    serve("anthropic", "codex");
    await userTurn(opened, "And now?");
    await userTurn(opened, "Still there?");
    expect(updates(lastSent(sent))).toHaveLength(1);
    const before = lastSent(sent);
    serve("anthropic", "codex", "xai");

    await userTurn(opened, "Anything new?");

    const after = lastSent(sent);
    expect(firstDifference(before, after)).toBeNull();
    expect(updates(after)).toHaveLength(2);
    expect(updates(after)[1]).toMatch(/Now available: grok-[^;]+ \(xai\)\./);
    expect(updates(after)[1]).toContain("## xai");
  });

  it("is told between two requests of one turn", async () => {
    sent = scriptProvider(CLAUDE_ROUTE.provider, [
      thoughtReply("Reading first.", [
        {
          id: "toolu_notes",
          name: "Read",
          input: { file_path: join(workspace.project, "notes.txt") },
        },
      ]),
    ]);
    const opened = await inventory.create(setup);
    const scripted = providers.get(CLAUDE_ROUTE.provider);
    providers.register({
      ...scripted,
      startStreamAttempt: (ctx, body) => {
        const attempt = scripted.startStreamAttempt(ctx, body);
        serve("anthropic", "codex");
        return attempt;
      },
    });

    await userTurn(opened, "What do the notes say?");

    const [first, second] = sent.filter(({ body }) => Array.isArray(body.tools));
    if (first === undefined || second === undefined) throw new Error("The turn took one request");
    expect(updates(first)).toEqual([]);
    expect(updates(second)).toHaveLength(1);
    expect(firstDifference(first, second)).toBeNull();
  });

  it("comes back the same after a restart, without telling the change twice", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    serve("anthropic", "codex");
    await userTurn(opened, "And now?");
    const before = lastSent(sent);

    await userTurn(await resumedAfterRestart(opened), "Still there?");

    const after = lastSent(sent);
    expect(firstDifference(before, after)).toBeNull();
    expect(updates(after)).toHaveLength(1);
  });

  it("tells a change that happened while the conversation was closed", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    const before = lastSent(sent);
    serve("anthropic", "codex");

    await userTurn(await resumedAfterRestart(opened), "And now?");

    const after = lastSent(sent);
    expect(firstDifference(before, after)).toBeNull();
    expect(updates(after)).toHaveLength(1);
  });

  it("is the present one in the prompt after a compaction, with no update left to tell", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    await userTurn(opened, "And now?");
    const before = lastSent(sent);
    serve("anthropic", "codex");

    await opened.agent.forceCompact();
    expect(firstDifference(before, lastSent(sent))).toBeNull();
    await userTurn(opened, "Go on.");

    const after = lastSent(sent);
    expect(systemText(after)).toContain("## codex");
    expect(systemText(after)).not.toContain("## xai");
    expect(updates(after)).toEqual([]);
  });

  it("follows the Multi-provider setting and finds the first list again when it is back", async () => {
    const opened = await inventory.create(setup);
    await userTurn(opened, "Hold on to what the notes say.");
    const everyProvider = promptText(lastSent(sent));
    opened.broker.dispatch({ kind: "set_multi_provider", enabled: false });
    await userTurn(opened, "And now?");
    expect(systemText(lastSent(sent))).not.toContain("## codex");
    opened.broker.dispatch({ kind: "set_multi_provider", enabled: true });
    serve("anthropic", "codex");

    await userTurn(await resumedAfterRestart(opened), "And back?");

    expect(promptText(lastSent(sent))).toBe(everyProvider);
    expect(updates(lastSent(sent))).toHaveLength(1);
  });
});

describe("a recorded change of the model list", () => {
  it("is read back whole, and refused when a part of it is not what it should be", () => {
    const listing = { scope: "all", providers: [{ provider: "a", models: [] }] };
    const change = { listing, removed: [], added: [] };
    expect(readModelListingChange(JSON.parse(JSON.stringify(change)))).toEqual(change);
    expect(readModelListingChange({ ...change, removed: "none" })).toBeNull();
    expect(
      readModelListingChange({
        ...change,
        listing: { scope: "all", providers: [{ provider: "a", models: [{ id: 1 }] }] },
      }),
    ).toBeNull();
  });
});
