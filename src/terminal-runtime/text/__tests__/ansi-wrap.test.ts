import { describe, expect, it } from "bun:test";
import { osc8FileLink, osc8UrlLink } from "@/terminal-runtime/terminal/hyperlink-sequences.js";
import { wrapAnsi, wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";

const ESC = "\x1b";
const BEL = "\x07";
const OSC8_SEQUENCE_RE = /\x1b]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const OSC8_CLOSE_RE = /^\x1b]8;;(?:\x07|\x1b\\)$/;

/** Every option set a caller wraps with. */
const CALLER_OPTIONS = [
  { hard: true, trim: false, wordWrap: false },
  { hard: true, trim: false, wordWrap: true },
  { hard: true, trim: false },
  { hard: true, trim: true },
  { hard: false, trim: false, wordWrap: true },
];
const WIDTHS = [1, 2, 3, 5, 8, 13, 20, 33, 60, 100, 144];

const url = (index: number) => `https://example.com/docs/section-${index}/page?ref=tab-${index}`;
const urlLink = (target: string) => osc8UrlLink({ url: target, label: target });
const withoutLinks = (text: string) => text.replace(OSC8_SEQUENCE_RE, "");

/** One line of a browser tool's open-tabs result, a handful of its URLs linked. */
function openTabsLine(tabs: number, linkEvery: number): string {
  const entries = Array.from({ length: tabs }, (_, index) => {
    const target = index % linkEvery === 0 ? urlLink(url(index)) : url(index);
    return `{"index": ${index}, "title": "Documentação – página ${index} · résumé ✓ → próximo", "url": "${target}", "active": ${index === 0}}`;
  });
  return `[${entries.join(", ")}]`;
}

const LINKED_LINES = [
  openTabsLine(6, 2),
  `{"content":[{"type":"text","text":"Page URL: ${urlLink(url(1))} Title: Example – Início"}]}`,
  `See the ${ESC}]8;;${url(2)}${ESC}\\${ESC}[1mrelease notes${ESC}[22m for the full list${ESC}]8;;${ESC}\\ of changes.`,
  `${ESC}[2m${urlLink(url(3))}${ESC}[22m and ${ESC}]8;;${url(4)}${BEL}a link ended by a bell${ESC}]8;;${BEL}`,
  `Edited ${osc8FileLink({ path: "/workspace/project/src/a/long/path/component.tsx", label: "src/a/long/path/component.tsx" })}:12`,
  `${ESC}[38;2;10;20;30m漢字テスト ${urlLink("https://example.com/路径/ページ")} 😀 👍🏽 👨‍👩‍👧 🇺🇸 e\u0301t\u0301${ESC}[39m`,
  `trailing spaces   ${urlLink(url(5))}      `,
  urlLink(`https://example.com/${"segment/".repeat(30)}end`),
  `ab ${urlLink("https://x.co/a")} "`,
];

/** Seeded, so a failure replays exactly. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_WORDS = [
  "alpha",
  "x",
  '"field":',
  "café",
  "→",
  "漢字",
  "😀",
  "👍🏽",
  "👨‍👩‍👧",
  "e\u0301t\u0301",
  "supercalifragilisticexpialidocious",
  "/workspace/project/file.ts:12",
  "🇺🇸",
];
const FUZZ_STYLES = [`${ESC}[31m`, `${ESC}[39m`, `${ESC}[1m`, `${ESC}[22m`, `${ESC}[38;2;1;2;3m`];

function fuzzLine(random: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  let line = "";
  let linkOpen = false;
  const pieces = 1 + Math.floor(random() * 30);
  for (let index = 0; index < pieces; index++) {
    const roll = random();
    if (roll < 0.12) {
      const terminator = random() < 0.7 ? `${ESC}\\` : BEL;
      line += linkOpen ? `${ESC}]8;;${terminator}` : `${ESC}]8;;${url(index)}${terminator}`;
      linkOpen = !linkOpen;
    } else if (roll < 0.25) line += pick(FUZZ_STYLES);
    else if (roll < 0.4) line += " ".repeat(1 + Math.floor(random() * 3));
    else line += pick(FUZZ_WORDS);
    if (random() < 0.5) line += " ";
  }
  return linkOpen ? `${line}${ESC}]8;;${ESC}\\` : line;
}

describe("wrapAnsi", () => {
  it("wraps a long linked tool result without stalling the frame", () => {
    const line = openTabsLine(60, 10);
    const options = { hard: true, trim: false, wordWrap: false };
    wrapAnsi(line, 80, options);

    const started = performance.now();
    for (let columns = 60; columns <= 240; columns += 20) wrapAnsi(line, columns, options);

    expect(performance.now() - started).toBeLessThan(300);
  });

  // A terminal that shows links and one that does not get the same rows of the same
  // text; only the link sequences around them differ.
  it("lays linked text out in the rows it would have without links", () => {
    for (const text of LINKED_LINES) {
      for (const columns of WIDTHS) {
        for (const options of CALLER_OPTIONS) {
          expect({
            columns,
            options,
            rows: withoutLinks(wrapAnsi(text, columns, options)),
          }).toEqual({ columns, options, rows: wrapAnsi(withoutLinks(text), columns, options) });
        }
      }
    }
  });

  it("lays generated linked lines out in the rows they would have without links", () => {
    const random = seeded(0x5eed);
    const mismatches = Array.from({ length: 3000 }, (_, index) => ({
      text: fuzzLine(random),
      columns: 1 + Math.floor(random() * 40),
      options: CALLER_OPTIONS[index % CALLER_OPTIONS.length],
    })).filter(
      ({ text, columns, options }) =>
        stripAnsi(withoutLinks(wrapAnsi(text, columns, options))) !==
        stripAnsi(wrapAnsi(withoutLinks(text), columns, options)),
    );

    expect(mismatches.slice(0, 3)).toEqual([]);
  });

  it("breaks a link's label like any other text", () => {
    expect(wrapAnsi(`ab ${urlLink("https://x.co/a")} "`, 5, CALLER_OPTIONS[0]).split("\n")).toEqual(
      [
        "ab ",
        `${ESC}]8;;https://x.co/a${ESC}\\https${ESC}]8;;${ESC}\\`,
        `${ESC}]8;;https://x.co/a${ESC}\\://x.${ESC}]8;;${ESC}\\`,
        `${ESC}]8;;https://x.co/a${ESC}\\co/a${ESC}]8;;${ESC}\\ `,
        '"',
      ],
    );
  });

  it("ends each row's link the way the caller ended it", () => {
    expect(wrapAnsi(`x${ESC}]8;;u${BEL}abcd${ESC}]8;;${BEL}`, 3, CALLER_OPTIONS[0])).toBe(
      `x${ESC}]8;;u${BEL}ab${ESC}]8;;${BEL}\n${ESC}]8;;u${BEL}cd${ESC}]8;;${BEL}`,
    );
  });

  it("carries an RGB colour onto every row it continues on", () => {
    expect(wrapAnsi(`${ESC}[38;2;1;2;3mabcdef${ESC}[39m`, 3, CALLER_OPTIONS[0])).toBe(
      `${ESC}[38;2;1;2;3mabc${ESC}[39m\n${ESC}[38;2;1;2;3mdef${ESC}[39m`,
    );
  });

  it("keeps a cluster of several code points whole and measures it as one", () => {
    expect(wrapAnsi("a👨‍👩‍👧b👍🏽c", 3, CALLER_OPTIONS[0]).split("\n")).toEqual([
      "a👨‍👩‍👧",
      "b👍🏽",
      "c",
    ]);
  });

  it("wraps every row of a file link in a complete hyperlink", () => {
    const path = "/workspace/project/a/long/directory/tree/with/a/report-file.txt";
    const columns = 18;
    const options = { hard: true, trim: false, wordWrap: false };
    const plainRows = wrapAnsi(path, columns, options).split("\n");
    const linkedRows = wrapAnsi(osc8FileLink({ path, label: path }), columns, options).split("\n");

    expect(linkedRows.map(stripAnsi)).toEqual(plainRows);
    for (const row of linkedRows) {
      const sequences = row.match(OSC8_SEQUENCE_RE) ?? [];
      expect(sequences).toHaveLength(2);
      expect(sequences[0]).not.toMatch(OSC8_CLOSE_RE);
      expect(sequences[1]).toMatch(OSC8_CLOSE_RE);
    }
    expect(linkedRows.map(stripAnsi).join("")).toBe(path);
  });
});

describe("wrapProse", () => {
  // A row that fills the column exactly leaves no room for the space it broke on, so the
  // wrapper carries that space to the next row — which then sits a column further in
  // than its neighbours and breaks the straight left edge the gutter is supposed to have.
  it("does not indent a row with the space it was broken on", () => {
    expect(wrapProse("alpha beta gamma delta epsilon", 11)).toEqual([
      "alpha beta ",
      "gamma delta",
      "epsilon",
    ]);
  });

  it("finds the break space behind the colour sequence that opens the row", () => {
    const [, second] = wrapProse("\x1b[1malpha beta gamma delta\x1b[22m", 10);

    expect(second).toBe("\x1b[1mgamma \x1b[22m");
  });

  // Only the rows the wrapper produced are its own. Whatever the caller put in front of
  // the text — a list marker, a quote — is content and stays where it was written.
  it("keeps the indentation the caller wrote into the first row", () => {
    expect(wrapProse("    - a nested item long enough to wrap", 24)).toEqual([
      "    - a nested item long",
      "enough to wrap",
    ]);
  });

  it("breaks inside a word too long for the column rather than overflowing it", () => {
    expect(wrapProse("short thisisonesingleverylongtoken", 12)).toEqual([
      "short thisis",
      "onesinglever",
      "ylongtoken",
    ]);
  });

  it("can keep long words intact while removing a continuation-row break space", () => {
    expect(
      wrapProse("alpha beta gamma supercalifragilistic", 10, {
        hard: false,
      }),
    ).toEqual(["alpha beta", "gamma ", "supercalifragilistic"]);
  });
});
