import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import chalk from "chalk";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import {
  buildInstalledRows,
  type InstalledItem,
  installedColumns,
  renderInstalledRowLines,
  sortInstalledItems,
} from "../installed-rows.ts";

const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

function makeSkillItem(
  name: string,
  state: "on" | "name-only" | "user-invocable-only" | "off" = "on",
): Extract<InstalledItem, { type: "skill" }> {
  return {
    type: "skill",
    id: `skill:${name}`,
    name,
    description: `${name} description`,
    whenToUse: "",
    scope: "skills",
    sourceLabel: "built-in",
    state,
    authorLocked: false,
    tokenEstimate: 10,
  };
}

function makeMcpItem(
  name: string,
  options: {
    scope?: string;
    status?: "connected" | "disabled" | "pending" | "needs-auth" | "failed";
    indented?: boolean;
    parentId?: string;
  } = {},
): Extract<InstalledItem, { type: "mcp" }> {
  return {
    type: "mcp",
    id: `mcp:${name}`,
    name,
    scope: options.scope ?? "user",
    status: options.status ?? "connected",
    indented: options.indented ?? false,
    ...(options.parentId ? { parentId: options.parentId } : {}),
  };
}

function makePluginItem(
  name: string,
  options: { scope?: string; isEnabled?: boolean; errorCount?: number } = {},
): Extract<InstalledItem, { type: "plugin" }> {
  return {
    type: "plugin",
    id: `${name}@fixtures`,
    plugin: { name, path: `/fixtures/${name}`, source: "fixtures", manifest: { name } },
    name,
    marketplace: "fixtures",
    scope: options.scope ?? "user",
    isEnabled: options.isEnabled ?? true,
    appliedEnabled: options.isEnabled ?? true,
    errorCount: options.errorCount ?? 0,
  };
}

function rows(...items: InstalledItem[]) {
  return buildInstalledRows(sortInstalledItems(items), {
    favoriteIds: new Set(),
    disusedDays: new Map(),
    showDisabled: false,
  });
}

describe("installed row builder", () => {
  test("failed and needs-auth MCPs move to Needs attention and leave their scope group", () => {
    const out = rows(
      makeMcpItem("zeta", { status: "failed" }),
      makeMcpItem("alpha", { status: "connected" }),
      makeMcpItem("mid", { status: "needs-auth" }),
    );
    const kinds = out.map((row) => row.kind);
    expect(kinds[0]).toBe("section");
    expect(out[0]).toMatchObject({ kind: "section", section: "attention" });
    const attentionItems = out.filter((row) => row.kind === "item" && row.section === "attention");
    expect(attentionItems.map((row) => row.kind === "item" && row.item.name)).toEqual([
      "mid",
      "zeta",
    ]);
    const mainItems = out.filter((row) => row.kind === "item" && row.section === "main");
    expect(mainItems.map((row) => row.kind === "item" && row.item.name)).toEqual(["alpha"]);
  });

  test("errored enabled plugins move to Needs attention; disabled ones fold", () => {
    const out = rows(
      makePluginItem("broken", { errorCount: 2 }),
      makePluginItem("sleepy", { isEnabled: false }),
    );
    const attention = out.filter((row) => row.kind === "item" && row.section === "attention");
    expect(attention.map((row) => row.kind === "item" && row.item.name)).toEqual(["broken"]);
    const fold = out.find((row) => row.kind === "fold");
    expect(fold).toMatchObject({ kind: "fold", disabledCount: 1 });
  });

  test("favorited plugins move to the Favorites section", () => {
    const items = [makePluginItem("star"), makePluginItem("plain")];
    const out = buildInstalledRows(sortInstalledItems(items), {
      favoriteIds: new Set(["star@fixtures"]),
      disusedDays: new Map(),
      showDisabled: false,
    });
    expect(out.some((row) => row.kind === "section" && row.section === "favorites")).toBe(true);
    const favoriteRows = out.filter((row) => row.kind === "item" && row.section === "favorites");
    expect(favoriteRows.map((row) => row.kind === "item" && row.item.name)).toEqual(["star"]);
    const mainRows = out.filter((row) => row.kind === "item" && row.section === "main");
    expect(mainRows.map((row) => row.kind === "item" && row.item.name)).toEqual(["plain"]);
  });

  test("child MCP rows stay indented after their plugin; orphans demote", () => {
    const items = sortInstalledItems([
      makePluginItem("host"),
      makeMcpItem("plugin:host@fixtures:server", { indented: true, parentId: "host@fixtures" }),
    ]);
    const out = buildInstalledRows(items, {
      favoriteIds: new Set(),
      disusedDays: new Map(),
      showDisabled: false,
    });
    const itemRows = out.filter((row) => row.kind === "item");
    expect(itemRows).toHaveLength(2);
    expect(itemRows[1]).toMatchObject({ kind: "item", item: { indented: true } });
  });

  test("skills sort inside the skills scope after scope groups", () => {
    const out = rows(makeSkillItem("beta"), makeMcpItem("alpha"), makeSkillItem("alpha-skill"));
    const scopes = out
      .filter((row) => row.kind === "scope")
      .map((row) => row.kind === "scope" && row.scope);
    expect(scopes).toEqual(["user", "skills"]);
  });
});

describe("installed row rendering", () => {
  const WIDE = { contentWidth: 116, nameWidth: 26 };

  test("leads with the status glyph and holds the name and type in columns", () => {
    const item = {
      ...makePluginItem("typescript-lsp"),
      activity: { skillCount: 0, totalCount: 1763 },
      unusedDays: 17,
    };
    const line = renderInstalledRowLines(
      { kind: "item", id: item.id, section: "disused", item },
      true,
      false,
      WIDE,
    )[0]!;

    expect(stripAnsi(line)).toBe(
      `${Glyph.chevron}${Glyph.check} typescript-lsp              Plugin  fixtures · not used in 17 days`,
    );
    expect(line).toContain(renderTextWithStyles(Glyph.check, { color: Color.success }));
    expect(line).toContain(renderTextWithStyles("Plugin", { color: Color.muted }));
    expect(stripAnsi(line)).not.toContain("enabled");
    expect(stripAnsi(line)).not.toContain("0 skills");
  });

  test("names a state out of the ordinary in the body hue, and keeps child branches", () => {
    const item = makeMcpItem("playwright", {
      status: "failed",
      indented: true,
      parentId: "playwright@fixtures",
    });
    const line = renderInstalledRowLines(
      { kind: "item", id: item.id, section: "main", item },
      false,
      false,
      WIDE,
    )[0]!;

    expect(stripAnsi(line)).toBe("  ✘ └ playwright                MCP     failed");
    expect(line).toContain(renderTextWithStyles("✘", { color: Color.error }));
    expect(line).toContain(renderTextWithStyles("└ ", { color: Color.muted }));
  });

  test("a server waiting for sign-in says how to give it one", () => {
    const item = makeMcpItem("docs", { status: "needs-auth" });
    const line = renderInstalledRowLines(
      { kind: "item", id: item.id, section: "attention", item },
      false,
      false,
      WIDE,
    )[0]!;
    expect(stripAnsi(line)).toBe(`  ${Glyph.warning} docs${" ".repeat(24)}MCP     Enter to auth`);
  });

  test("the name column holds one width, gives way on a narrow frame and cuts a long name", () => {
    expect(installedColumns(116).nameWidth).toBe(26);
    expect(installedColumns(56).nameWidth).toBe(24);
    const item = makeMcpItem("a-server-with-a-really-long-name", {});
    const line = renderInstalledRowLines(
      { kind: "item", id: item.id, section: "main", item },
      false,
      false,
      installedColumns(116),
    )[0]!;
    expect(stripAnsi(line)).toBe("  ✔ a-server-with-a-really-lo…  MCP");
  });

  test("insets section and scope headings alike, both bold", () => {
    const section = renderInstalledRowLines(
      { kind: "section", id: "section:attention", section: "attention" },
      false,
      false,
      WIDE,
    )[0]!;
    const scope = renderInstalledRowLines(
      { kind: "scope", id: "scope:user", scope: "user" },
      false,
      false,
      WIDE,
    )[0]!;

    expect(stripAnsi(section)).toBe("  Needs attention");
    expect(section).toContain(
      renderTextWithStyles("Needs attention", { bold: true, color: Color.warning }),
    );
    expect(stripAnsi(scope)).toBe("  User");
    expect(scope).toContain(renderTextWithStyles("User", { bold: true, color: Color.muted }));
  });

  test("the disabled fold sits with the headings and counts what it hides", () => {
    const fold = renderInstalledRowLines(
      { kind: "fold", id: "section:disabled", disabledCount: 3 },
      true,
      false,
      WIDE,
    )[0]!;
    expect(stripAnsi(fold)).toBe(`  ${Glyph.chevron}${Glyph.arrowRight} Show disabled (3)`);
    expect(fold).toContain(renderTextWithStyles("(3)", { color: Color.muted }));
  });

  test("a list waiting only on sign-ins says so in its heading, and only the cursor's row repeats it", () => {
    const built = rows(
      makeMcpItem("docs", { status: "needs-auth" }),
      makeMcpItem("notes", { status: "needs-auth" }),
    );
    const draw = (row: (typeof built)[number], selected: boolean) =>
      stripAnsi(renderInstalledRowLines(row, selected, false, WIDE)[0]!);
    const [heading, first, second] = built;

    expect(draw(heading!, false)).toBe("  Needs attention · 2 to sign in · Enter to auth");
    expect(renderInstalledRowLines(heading!, false, false, WIDE)[0]).toContain(
      renderTextWithStyles(" · 2 to sign in · Enter to auth", { color: Color.warning }),
    );
    expect(draw(first!, true)).toEndWith("MCP     Enter to auth");
    expect(draw(second!, false)).toBe(`  ${Glyph.warning} notes${" ".repeat(23)}MCP`);
  });

  test("a failed server among them keeps every row's own state and a plain heading", () => {
    const built = rows(
      makeMcpItem("docs", { status: "needs-auth" }),
      makeMcpItem("broken", { status: "failed" }),
    );
    const heading = stripAnsi(renderInstalledRowLines(built[0]!, false, false, WIDE)[0]!);
    expect(heading).toBe("  Needs attention");
    expect(
      built.some(
        (row) =>
          row.kind === "item" &&
          stripAnsi(renderInstalledRowLines(row, false, false, WIDE)[0]!).endsWith("Enter to auth"),
      ),
    ).toBe(true);
  });
});
