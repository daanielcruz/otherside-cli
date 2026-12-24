import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { assembleProviderTurn, type ProviderTurn } from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { _setEnvInfoOverrideForTesting } from "@/harness/core/env-info.ts";
import { _setMemoryDirOverrideForTesting } from "@/harness/core/memory-guidance/memory-guidance.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// Placeholders, the same on both sides:
// - the memory directory is `<memory-dir>` (the expected text keeps the trailing slash it was sent with);
// - the billing line (block 0) depends on the first user text and is only checked to be there;
// - the working directory, platform and scratchpad are fixture values inside `# Environment`.
const MEMORY_DIR = "<memory-dir>";
const FIXTURES = join(import.meta.dir, "fixtures");
const BLOCK_SEPARATOR = "\n=== next system block ===\n";

const MODELS = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-opus-4-8",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-mythos-5-2",
] as const;
type Model = (typeof MODELS)[number];

type Match =
  | { kind: "paragraph"; starts: string }
  | { kind: "section"; heading: string }
  | { kind: "line"; starts: string };

interface OneSided {
  why: string;
  match: Match;
  models?: readonly Model[];
}

interface Rewritten {
  why: string;
  expected: Match;
  ours: Match;
  models?: readonly Model[];
}

// Haiku 5.5 is not sent the EndConversation hint.
const WITH_HOSTED_HINTS: readonly Model[] = MODELS.filter((model) => model !== "claude-haiku-5-5");

// Text the expected prompt carries and ours does not send.
const LEFT_OUT: readonly OneSided[] = [
  {
    why: "registered: no-cyber-risk-block",
    match: { kind: "paragraph", starts: "IMPORTANT: Assist with authorized security testing" },
  },
  {
    why: "registered: no-ultra-review-bullet",
    match: { kind: "line", starts: ' - If the user asks about "ultrareview"' },
  },
  {
    why: "not ported: the remaining-token line also follows tool results and its count is not explained",
    match: { kind: "paragraph", starts: "<total_tokens>" },
    models: ["claude-opus-4-8", "claude-haiku-5-5"],
  },
  {
    why: "not registered: EndConversation is offered only behind OTHERSIDE_END_CONVERSATION",
    match: { kind: "paragraph", starts: "EndConversation (deferred tool):" },
    models: WITH_HOSTED_HINTS,
  },
];

// Text ours sends and the expected prompt does not carry.
const ADDED: readonly OneSided[] = [
  {
    why: "registered: additive otherside sections (## Commit conventions)",
    match: { kind: "section", heading: "## Commit conventions" },
  },
  {
    why: "registered: writing-style-no-em-dash",
    match: { kind: "section", heading: "# Writing style" },
  },
  {
    why: "registered: model roster (# Available models)",
    match: { kind: "section", heading: "# Available models" },
  },
  {
    why: "registered: default output style",
    match: { kind: "section", heading: "# Output Style: default" },
  },
  {
    why: "registered: act-guidance-always",
    match: { kind: "paragraph", starts: "When you have enough information to act, act." },
  },
];

// Text both send, worded differently on purpose.
const REWRITTEN: readonly Rewritten[] = [
  {
    why: "registered: default output style (styled intro line)",
    expected: {
      kind: "paragraph",
      starts: "You are an agent working with the user toward their goals",
    },
    ours: {
      kind: "paragraph",
      starts: 'You are an interactive agent that helps users according to your "Output Style"',
    },
  },
  {
    why: "registered: memory-guide-otherside-rules and the branding-path class",
    expected: { kind: "section", heading: "# Memory" },
    ours: { kind: "section", heading: "# Memory" },
  },
  {
    why: "registered: environment section product lines",
    expected: { kind: "section", heading: "# Environment" },
    ours: { kind: "section", heading: "# Environment" },
  },
];

interface Replacement {
  match: Match;
  marker: string | null;
  hits: number;
}

function headingLevel(paragraph: string): number {
  return /^(#+) /.exec(paragraph)?.[1]?.length ?? 0;
}

function matchesParagraph(match: Match, paragraph: string): boolean {
  if (match.kind === "paragraph") return paragraph.startsWith(match.starts);
  if (match.kind === "section") return paragraph.split("\n")[0] === match.heading;
  return false;
}

/** The block as paragraphs, with every allowed difference removed or replaced by its reason. */
function sections(block: string, replacements: Replacement[]): string[] {
  const out: string[] = [];
  let skipBelow = 0;
  for (const raw of block.split(/\n{2,}/)) {
    const paragraph = raw.replace(/^\n+|\n+$/g, "");
    if (paragraph === "") continue;
    const level = headingLevel(paragraph);
    if (skipBelow > 0 && (level === 0 || level > skipBelow)) continue;
    skipBelow = 0;
    const whole = replacements.find((r) => matchesParagraph(r.match, paragraph));
    if (whole) {
      whole.hits += 1;
      if (whole.match.kind === "section") skipBelow = headingLevel(paragraph);
      if (whole.marker !== null) out.push(whole.marker);
      continue;
    }
    const lines = paragraph.split("\n").flatMap((line) => {
      const hit = replacements.find(
        (r) => r.match.kind === "line" && line.startsWith(r.match.starts),
      );
      if (!hit) return [line];
      hit.hits += 1;
      return hit.marker === null ? [] : [hit.marker];
    });
    out.push(lines.join("\n"));
  }
  return out;
}

function appliesTo(model: Model, rule: { models?: readonly Model[] }): boolean {
  return rule.models === undefined || rule.models.includes(model);
}

function replacementsFor(model: Model, side: "expected" | "ours"): Replacement[] {
  const oneSided = side === "expected" ? LEFT_OUT : ADDED;
  return [
    ...oneSided
      .filter((rule) => appliesTo(model, rule))
      .map((rule) => ({ match: rule.match, marker: null, hits: 0 })),
    ...REWRITTEN.filter((rule) => appliesTo(model, rule)).map((rule) => ({
      match: rule[side],
      marker: `[${rule.why}]`,
      hits: 0,
    })),
  ];
}

function expectedBlocks(model: Model): string[] {
  const text = readFileSync(join(FIXTURES, "lean-system", `${model}.txt`), "utf8");
  return text.replace(/\n$/, "").split(BLOCK_SEPARATOR);
}

// Opus 4.8 reads the harness channel as `<system-reminder>` tags; the other
// models read it as messages from the system, and the Skill description says so.
const TOLD_OF_REMINDER_TAGS: readonly Model[] = ["claude-opus-4-8"];
const CHANNEL_WORDED_TOOLS: ReadonlySet<string> = new Set(["Skill"]);

function expectedToolDescription(name: string, model: Model): string {
  const systemTurns = CHANNEL_WORDED_TOOLS.has(name) && !TOLD_OF_REMINDER_TAGS.includes(model);
  const file = systemTurns ? `${name}.system-turns.txt` : `${name}.txt`;
  return readFileSync(join(FIXTURES, "lean-tools", file), "utf8");
}

let scratchDir: string;
let priorCwd: string;
let priorScratchpadDir: string | undefined;
let priorConfigDir: string | undefined;
let priorBedrock: string | undefined;
let priorSkills: skillRegistry.SkillRegistrySnapshot;

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  priorSkills = skillRegistry.snapshot();
  skillRegistry.clear();
  priorCwd = process.cwd();
  priorScratchpadDir = process.env.OTHERSIDE_SCRATCHPAD_DIR;
  priorBedrock = process.env.OTHERSIDE_USE_BEDROCK;
  delete process.env.OTHERSIDE_USE_BEDROCK;
  process.env.OTHERSIDE_SCRATCHPAD_DIR = "/tmp/otherside-fixture/scratchpad";
  _setEnvInfoOverrideForTesting({
    workspaceDir: "/workspace/project",
    isGitRepo: true,
    platform: "darwin",
    osVersion: "Darwin 0.0.0",
    shell: "zsh",
  });
  _setMemoryDirOverrideForTesting(MEMORY_DIR);
  scratchDir = mkdtempSync(join(tmpdir(), "otherside-lean-prompt-"));
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = scratchDir;
  writeFileSync(
    join(scratchDir, "credentials.json"),
    JSON.stringify({
      anthropic: {
        accessToken: "fixture-access-token",
        refreshToken: "fixture-refresh-token",
        expiresAt: 1_800_000_000_000,
        accountUuid: "acct-fixture",
      },
      anthropicBedrock: {
        accessKeyId: "AKIAFIXTUREFIXTURE00",
        secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
        region: "eu-west-1",
      },
    }),
  );
  process.chdir(scratchDir);
});

afterEach(() => {
  skillRegistry.replaceSnapshot(priorSkills);
  _setEnvInfoOverrideForTesting(null);
  _setMemoryDirOverrideForTesting(null);
  process.chdir(priorCwd);
  if (priorScratchpadDir === undefined) delete process.env.OTHERSIDE_SCRATCHPAD_DIR;
  else process.env.OTHERSIDE_SCRATCHPAD_DIR = priorScratchpadDir;
  if (priorBedrock === undefined) delete process.env.OTHERSIDE_USE_BEDROCK;
  else process.env.OTHERSIDE_USE_BEDROCK = priorBedrock;
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(scratchDir);
});

afterAll(() => {
  _resetWireLatchesForTests();
});

function context(model: Model): RequestContext {
  return {
    provider: "anthropic",
    model,
    effort: null,
    permissionMode: "default",
    sessionId: "sess-fixture",
    cwd: scratchDir,
    agentic: true,
  };
}

interface WireTool {
  name: string;
  description: string | undefined;
  input_schema: unknown;
}

interface WireBody {
  system: { text: string }[];
  tools: WireTool[];
  messages: { role: string; content: unknown }[];
}

function assemble(model: Model): { turn: ProviderTurn; body: WireBody; system: string[] } {
  _resetWireLatchesForTests();
  const provider = providers.get("anthropic");
  const ctx = context(model);
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages: [{ role: "user", content: [{ type: "text", text: "explain the build" }] }],
    injections: makeQueue(),
    config: { ...DEFAULT_CONFIG, multiProvider: false },
    currentDate: "2026-01-01",
  });
  const body = provider.translateRequest(ctx, turn.messages, turn.tools) as WireBody;
  return { turn, body, system: body.system.map((block) => block.text) };
}

function promptOf(tools: WireTool[]): WireTool[] {
  return tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}

function withoutCacheMarkers(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, inner) =>
    key === "cache_control" ? undefined : inner,
  );
}

function withoutTurnEffort(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (typeof message !== "object" || message === null) return message;
    const { output_config: _effort, ...rest } = message as Record<string, unknown>;
    return rest;
  });
}

describe("lean system prompt by model", () => {
  for (const model of MODELS) {
    it(`sends ${model} the expected lean prompt, section by section`, () => {
      const [opener, staticBlock, dynamicBlock] = expectedBlocks(model);
      const { turn, system } = assemble(model);
      expect(turn.harness.midSystemPromotion).toBe("unwrapped");
      expect(system).toHaveLength(4);
      expect(system[0]).toStartWith("x-anthropic-billing-header:");
      expect(system[1]).toBe(opener ?? "");

      const expectedSide = replacementsFor(model, "expected");
      const oursSide = replacementsFor(model, "ours");
      expect(sections(system[2] ?? "", oursSide)).toEqual(
        sections(staticBlock ?? "", expectedSide),
      );
      expect(sections(system[3] ?? "", oursSide)).toEqual(
        sections(dynamicBlock ?? "", expectedSide),
      );

      const unused = [...expectedSide, ...oursSide].filter((r) => r.hits !== 1);
      expect(unused.map((r) => r.match)).toEqual([]);
    });

    it(`gives ${model} the short tool descriptions`, () => {
      const { turn } = assemble(model);
      for (const name of ["Read", "Edit", "Write", "Skill"]) {
        const tool = turn.tools.find((t) => t.name === name);
        expect(tool?.description).toBe(expectedToolDescription(name, model));
      }
    });
  }
});

describe("lean system prompt through the Bedrock sign-in", () => {
  for (const model of MODELS) {
    it(`sends ${model} the same prompt and tool descriptions as the direct sign-in`, () => {
      const direct = assemble(model);
      process.env.OTHERSIDE_USE_BEDROCK = "1";
      const bedrock = assemble(model);

      expect(bedrock.system).toHaveLength(3);
      expect(bedrock.system[1]?.trim()).toBe(direct.system[1] ?? "");
      expect(bedrock.system[2]).toBe(`${direct.system[2]}\n${direct.system[3]}`);
      expect(promptOf(bedrock.body.tools)).toEqual(promptOf(direct.body.tools));
      // The direct sign-in also states the turn's effort, which Bedrock does not take.
      expect(withoutCacheMarkers(bedrock.body.messages)).toEqual(
        withoutCacheMarkers(withoutTurnEffort(direct.body.messages)),
      );
    });
  }
});

describe("the line asking to confirm hard-to-reverse actions", () => {
  const CONFIRM_FIRST = "For actions that are hard to reverse or outward-facing, confirm first";
  const LOOK_FIRST = "Before deleting or overwriting, look at the target.";
  const WITHOUT_IT: readonly Model[] = ["claude-opus-5-6", "claude-sonnet-5-6"];
  const systemOf = (model: Model) => assemble(model).system.join("\n");

  it("is left out for the two models served without it, and only that line", () => {
    for (const model of WITHOUT_IT) {
      expect(systemOf(model)).not.toContain(CONFIRM_FIRST);
      expect(systemOf(model)).toContain(LOOK_FIRST);
      expect(systemOf(model)).not.toContain("_CONFIRM_FIRST_");
    }
  });

  it("stays for every other lean model", () => {
    for (const model of MODELS.filter((candidate) => !WITHOUT_IT.includes(candidate))) {
      expect(systemOf(model)).toContain(CONFIRM_FIRST);
    }
  });
});
