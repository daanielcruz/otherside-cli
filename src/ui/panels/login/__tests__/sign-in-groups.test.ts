import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import type { SavedSignInForm, StoredSignIn } from "@/engine/contract/login.ts";
import { getProviderConfig, registerProviderConfig } from "@/engine/contract/registry.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { buildProviderRows, maskKey } from "@/ui/panels/login/flow.ts";
import { createLoginPanel } from "@/ui/panels/login/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

const PROVIDER = "zai";
const original = getProviderConfig(PROVIDER);
const saved: Record<string, string>[] = [];
let stored: StoredSignIn[] | undefined;
let root: string;
let previousConfig: string | undefined;
let panel: StringViewPanel | undefined;

function fixtureForm(method: string, label: string, group?: string): SavedSignInForm {
  return {
    method,
    label,
    ...(group !== undefined ? { group } : {}),
    fields: [{ id: "token", label: "Token", secret: true, optional: false }],
    async save(values) {
      saved.push({ method, ...values });
    },
  };
}

const prefilledForm: SavedSignInForm = {
  method: "fixture_prefilled",
  label: "Prefilled form",
  fields: [
    { id: "region", label: "Region", secret: false, optional: false },
    { id: "profile", label: "Profile", secret: false, optional: true },
    { id: "token", label: "Token", secret: true, optional: true },
  ],
  async defaults() {
    return {
      region: "fixture-region-2",
      profile: "fixture-profile",
      token: "fixture-stored-token",
      undeclared: "fixture-undeclared",
    };
  },
  async save(values) {
    saved.push({ method: "fixture_prefilled", ...values });
  },
};

function key(name: string | undefined, sequence = ""): KeyEventData {
  return {
    kind: "key",
    name,
    sequence,
    raw: sequence,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  };
}

function digit(value: number): KeyEventData {
  return key(String(value), String(value));
}

function paste(sequence: string): KeyEventData {
  return { ...key(undefined, sequence), isPasted: true };
}

function open(): { panel: StringViewPanel; closed: ReturnType<typeof mock> } {
  const closed = mock(() => {});
  panel = createLoginPanel(closed, { initialProvider: PROVIDER });
  panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
  return { panel, closed };
}

function text(view: StringViewPanel): string {
  return view.render(80).map(stripAnsi).join("\n");
}

function rows(view: StringViewPanel): string[] {
  return view
    .render(80)
    .map(stripAnsi)
    .map((line) =>
      line
        .replace(/[│╭╮╰╯─]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => /^(❯ ?)?\d+\. /.test(line));
}

function selectedRow(view: StringViewPanel): string | undefined {
  return rows(view).find((row) => row.startsWith("❯"));
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function storedSignIn(label: string, inUse: boolean, use: () => Promise<void>): StoredSignIn {
  return { id: label, label, inUse, use: mock(use) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sign-in-groups-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  saved.length = 0;
  stored = undefined;
  if (!original) throw new Error("Missing provider");
  registerProviderConfig({
    ...original,
    beginLogin: {
      kind: "oauth_pkce",
      begin: async () => {
        throw new Error("The fixture provider has no browser sign-in.");
      },
      forms: [
        fixtureForm("fixture_key", "Fixture key"),
        fixtureForm("fixture_cloud_first", "Cloud first", "Fixture cloud"),
        prefilledForm,
        fixtureForm("fixture_cloud_second", "Cloud second", "Fixture cloud"),
        fixtureForm("fixture_cloud_third", "Cloud third", "Fixture cloud"),
        fixtureForm("fixture_solo", "Solo form", "Fixture solo"),
      ],
      storedSignIns: () => stored ?? [],
    },
  });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  if (original) registerProviderConfig(original);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

it("lists Z.AI sign-in methods under the zai provider id", () => {
  expect(buildProviderRows(null).find((row) => row.id === PROVIDER)).toMatchObject({
    label: "Z.AI - OAuth / API Key",
    hint: "OAuth or API key — Z.AI Coding Plan",
  });
});

describe("grouped sign-in forms", () => {
  it("lists ungrouped forms as rows and each group once where its first form stands", () => {
    const { panel } = open();
    expect(rows(panel)).toEqual([
      "❯ 1. Sign in with Z.AI (OAuth)",
      "2. Fixture key",
      "3. Fixture cloud",
      "4. Prefilled form",
      "5. Fixture solo",
    ]);
    expect(text(panel)).not.toContain("Cloud first");
  });

  it("opens a group's own list and returns to the parent with Back or Esc", () => {
    for (const back of ["left", "escape"]) {
      const { panel, closed } = open();
      panel.handleKey?.(key("down"));
      panel.handleKey?.(key("down"));
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Z.AI · Fixture cloud");
      expect(text(panel)).toContain("Esc back");
      expect(rows(panel)).toEqual(["❯ 1. Cloud first", "2. Cloud second", "3. Cloud third"]);
      panel.handleKey?.(key(back));
      expect(rows(panel)).toHaveLength(5);
      expect(selectedRow(panel)).toBe("❯ 3. Fixture cloud");
      expect(text(panel)).toContain("Esc cancel");
      expect(closed).not.toHaveBeenCalled();
      panel.unmount?.();
    }
  });

  it("opens a grouped form under its composed title and saves only that form", async () => {
    const { panel, closed } = open();
    panel.handleKey?.(digit(3));
    panel.handleKey?.(digit(2));
    expect(text(panel)).toContain("Z.AI · Fixture cloud · Cloud second");
    panel.handleKey?.(paste("fixture-token-0000"));
    panel.handleKey?.(key("return"));
    await settle();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([{ method: "fixture_cloud_second", token: "fixture-token-0000" }]);
  });

  it("opens the only form of a one-form group directly", () => {
    const { panel } = open();
    panel.handleKey?.(digit(5));
    expect(text(panel)).toContain("Z.AI · Fixture solo · Solo form");
    expect(text(panel)).toContain("Token");
    expect(rows(panel)).toEqual([]);
  });
});

describe("stored sign-ins", () => {
  it("lists them above the methods with the one in use marked and inert", () => {
    const work = storedSignIn("Fixture work account", true, async () => {});
    stored = [work, storedSignIn("Fixture home account", false, async () => {})];
    const { panel } = open();
    expect(rows(panel)).toEqual([
      "❯ 1. Fixture work account in use",
      "2. Fixture home account",
      "3. Sign in with Z.AI (OAuth)",
      "4. Fixture key",
      "5. Fixture cloud",
      "6. Prefilled form",
      "7. Fixture solo",
    ]);
    panel.handleKey?.(key("return"));
    panel.handleKey?.(digit(1));
    expect(work.use).not.toHaveBeenCalled();
    expect(rows(panel)).toHaveLength(7);
  });

  it("puts another stored sign-in in use and ends like a completed sign-in", async () => {
    const home = storedSignIn("Fixture home account", false, async () => {});
    stored = [storedSignIn("Fixture work account", true, async () => {}), home];
    const { panel, closed } = open();
    panel.handleKey?.(digit(2));
    expect(text(panel)).toContain("switching to Fixture home account…");
    await settle();
    expect(home.use).toHaveBeenCalledTimes(1);
    expect(text(panel)).toContain("Now using Fixture home account.");
    expect(text(panel)).toContain("Enter continue");
    panel.handleKey?.(key("return"));
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("shows the provider's refusal when a stored sign-in cannot be put back in use", async () => {
    stored = [
      storedSignIn("Fixture home account", false, async () => {
        throw new Error("Fixture refusal: that sign-in has expired.");
      }),
    ];
    const { panel, closed } = open();
    panel.handleKey?.(key("return"));
    await settle();
    expect(text(panel)).toContain("Fixture refusal: that sign-in has expired.");
    expect(text(panel)).not.toContain("Now using");
    expect(closed).not.toHaveBeenCalled();
  });

  it("shows the methods exactly as without stored sign-ins when there are none", () => {
    stored = [];
    const { panel } = open();
    expect(rows(panel)[0]).toBe("❯ 1. Sign in with Z.AI (OAuth)");
    expect(rows(panel)).toHaveLength(5);
  });
});

describe("stored form values", () => {
  it("prefills the stored values of declared fields that are not secret", async () => {
    const { panel } = open();
    panel.handleKey?.(digit(4));
    await settle();
    const form = text(panel);
    expect(form).toContain("fixture-region-2");
    expect(form).toContain("fixture-profile");
    expect(form).not.toContain(maskKey("fixture-stored-token"));
    expect(form).not.toContain("fixture-undeclared");
    panel.handleKey?.(key("return"));
    panel.handleKey?.(key("return"));
    panel.handleKey?.(key("return"));
    await settle();
    expect(saved).toEqual([
      { method: "fixture_prefilled", region: "fixture-region-2", profile: "fixture-profile" },
    ]);
  });

  it("keeps a value typed before the stored values arrive", async () => {
    const { panel } = open();
    panel.handleKey?.(digit(4));
    panel.handleKey?.(paste("fixture-region-typed"));
    await settle();
    expect(text(panel)).toContain("fixture-region-typed");
    expect(text(panel)).not.toContain("fixture-region-2");
    expect(text(panel)).toContain("fixture-profile");
  });
});
