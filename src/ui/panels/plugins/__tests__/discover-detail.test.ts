import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { discoverDetailOptions, discoverDetailView } from "@/ui/panels/plugins/discover-detail.ts";
import type { DiscoverItem } from "@/ui/panels/plugins/types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const CONTENT_WIDTH = 76;
const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

const ITEM: DiscoverItem = {
  marketplace: "probe-marketplace",
  installed: false,
  entry: {
    name: "probe-plugin",
    version: "1.2.0",
    description: "Probes the discover detail",
    homepage: "https://example.com/probe",
    author: "Probe Author",
    source: "./probe-plugin",
  },
};

function lines(optionIndex = 0): string[] {
  return discoverDetailView({ item: ITEM, contentWidth: CONTENT_WIDTH, optionIndex }).body;
}

describe("discover plugin detail", () => {
  it("names the version under the source and the install list under a bold heading", () => {
    const plain = lines().map(stripAnsi);

    expect(plain.slice(0, 3)).toEqual(["probe-plugin", "from probe-marketplace", "Version: 1.2.0"]);
    expect(lines()).toContain(renderTextWithStyles("Will install:", { bold: true }));
  });

  it("names who publishes the entry, muted, set apart under the description", () => {
    const body = lines();
    const at = body.findIndex((line) => stripAnsi(line) === "By: Probe Author");

    expect(stripAnsi(body[at - 2]!)).toBe("Probes the discover detail");
    expect(body[at - 1]).toBe("");
    expect(body[at]).toBe(renderTextWithStyles("By: Probe Author", { color: Color.muted }));
  });

  it("hangs the wrapped trust warning under its own text, the glyph in the brand hue", () => {
    const body = lines();
    const start = body.findIndex((line) => stripAnsi(line).startsWith(Glyph.warning));
    const warning = body.slice(start, start + 3).map(stripAnsi);

    expect(body[start]).toStartWith(
      renderTextWithStyles(`${Glyph.warning} `, { color: Color.brand }),
    );
    expect(warning[0]).toStartWith(`${Glyph.warning} Make sure you trust a plugin`);
    expect(warning[1]).toMatch(/^ {2}\S/);
    expect(warning[2]).toMatch(/^ {2}\S/);
  });

  it("offers going back as an option of its own, after the homepage", () => {
    expect(discoverDetailOptions(ITEM).map((option) => option.kind)).toEqual([
      "install",
      "install",
      "install",
      "homepage",
      "back",
    ]);
    const plain = lines(4).map(stripAnsi);
    expect(plain.some((line) => line.startsWith(`${Glyph.chevron}Back to plugin list`))).toBe(true);
  });

  it("reads a refused install in the error hue just above the options", () => {
    const body = discoverDetailView({
      item: ITEM,
      contentWidth: CONTENT_WIDTH,
      optionIndex: 0,
      installError: "Failed to install: source escapes its marketplace",
    }).body;
    const at = body.findIndex((line) => stripAnsi(line).startsWith("Failed to install"));

    expect(body[at]).toBe(
      renderTextWithStyles("Failed to install: source escapes its marketplace", {
        color: Color.error,
      }),
    );
    expect(body[at + 1]).toBe("");
    expect(stripAnsi(body[at + 2]!)).toStartWith(`${Glyph.chevron}Install for you (user scope)`);
  });
});
