import { describe, expect, it } from "bun:test";
import truncateAnsiString, { cellRows } from "@/terminal-runtime/text/ansi-slice.js";
import { paintCellWidth } from "@/terminal-runtime/text/cell-width.js";
import wrapText, { wrapBoxRows } from "@/terminal-runtime/text/line-fold.js";

const ESC = "\u001b";
const link = (url: string, label: string): string =>
  `${ESC}]8;;${url}${ESC}\\${label}${ESC}]8;;${ESC}\\`;
const red = (text: string): string => `${ESC}[31m${text}${ESC}[39m`;
const rgb = (text: string): string => `${ESC}[38;2;0;204;204m${text}${ESC}[39m`;
const plain = (text: string): string =>
  text.replace(/\u001b\[[0-9;]*m|\u001b\]8;;[^\u001b]*\u001b\\/g, "");

function slicedOneByOne(text: string, columns: number): string[] {
  const width = paintCellWidth(text);
  if (width <= columns) return [text];
  const rows: string[] = [];
  for (let start = 0; start < width; start += columns) {
    rows.push(truncateAnsiString(text, start, start + columns));
  }
  return rows;
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

describe("cellRows", () => {
  it("cuts at a fixed cell count, words included", () => {
    expect(cellRows("abc defghijklmnop qr", 8)).toEqual(["abc defg", "hijklmno", "p qr"]);
  });

  it("returns a line that fits untouched", () => {
    expect(cellRows(red("short"), 10)).toEqual([red("short")]);
  });

  it("reopens a style and a link on every row they continue across", () => {
    const rows = cellRows(`${red("aaaaaa")}${link("https://example.test/x", "bbbbbb")}`, 4);
    expect(rows.map(plain)).toEqual(["aaaa", "aabb", "bbbb"]);
    expect(rows[1]).toContain(`${ESC}[31m`);
    expect(rows[2]).toContain(`${ESC}]8;;https://example.test/x`);
  });

  it("equals cutting each range on its own, for styled, linked, wide and combining text", () => {
    const pieces = [
      "a",
      "b",
      " ",
      "  ",
      "é",
      "e\u0301",
      "世",
      "🙂",
      "\t",
      red("r"),
      rgb("g"),
      `${ESC}[1m`,
      `${ESC}[22m`,
      `${ESC}[0m`,
      link("https://example.test/p", "lk"),
      `${ESC}]8;;https://example.test/open${ESC}\\`,
    ];
    const random = seeded(31);
    for (let index = 0; index < 4000; index++) {
      let text = "";
      const length = 1 + Math.floor(random() * 40);
      for (let piece = 0; piece < length; piece++) {
        text += pieces[Math.floor(random() * pieces.length)];
      }
      const columns = 1 + Math.floor(random() * 12);
      expect(cellRows(text, columns)).toEqual(slicedOneByOne(text, columns));
    }
  });

  it("equals cutting each range on its own for printable text between styles and links", () => {
    const pieces = [
      "a",
      "word ",
      "  ",
      '"key": ',
      "é",
      "e\u0301",
      "\u0301",
      "\u00a0",
      "…",
      "世界",
      "🙂",
      "👩\u200d💻",
      "🇧🇷",
      "\u2764\ufe0f",
      "1",
      "\ufe0f\u20e3",
      "\u0903",
      "\u0600",
      "\u009b[31m",
      red("r"),
      rgb("g"),
      `${ESC}[38;5;44m`,
      `${ESC}[1;3;31m`,
      `${ESC}[m`,
      `${ESC}[0m`,
      `${ESC}[1m`,
      `${ESC}[22m`,
      link("https://example.test/p", "lk"),
      link("https://example.test/ü", "lien…"),
      `${ESC}]8;;https://example.test/open${ESC}\\`,
      `${ESC}]8;;${ESC}\\`,
      `${ESC}]8;id=7;https://example.test/bel\u0007`,
      `${ESC}]8;;\u0007`,
    ];
    const random = seeded(77);
    for (let index = 0; index < 3000; index++) {
      let text = "";
      const length = 1 + Math.floor(random() * 24);
      for (let piece = 0; piece < length; piece++) {
        text += pieces[Math.floor(random() * pieces.length)];
      }
      const columns = 1 + Math.floor(random() * 12);
      expect(cellRows(text, columns)).toEqual(slicedOneByOne(text, columns));
    }
  });

  it("measures a mark with the printable character it joins", () => {
    for (const text of [
      "ab1\u20e3cdef",
      `${red("x")}a1\u20e3${link("https://example.test/k", "key")}`,
    ]) {
      for (const columns of [1, 2, 3, 4]) {
        expect(cellRows(text, columns)).toEqual(slicedOneByOne(text, columns));
      }
    }
  });

  it("drops a mark that follows a sequence, as cutting one range does", () => {
    const text = `${red("ab")}\u0301cdefgh`;
    expect(cellRows(text, 3)).toEqual(slicedOneByOne(text, 3));
    expect(cellRows(text, 3).map(plain).join("")).toBe("abcdefgh");
  });

  it("cuts a long linked line in time linear to its length", () => {
    const line = Array.from(
      { length: 300 },
      (_, index) =>
        `"url": "${link(`https://example.test/${index}`, `https://example.test/${index}`)}", `,
    ).join("");
    const started = performance.now();
    const rows = cellRows(line, 70);
    const elapsed = performance.now() - started;
    expect(rows.length).toBeGreaterThan(100);
    expect(elapsed).toBeLessThan(60);
  });
});

describe("wrapBoxRows", () => {
  it("moves whole words and drops the one space each wrapped row broke on", () => {
    expect(wrapBoxRows("The glue fix belongs in the committer because", 20)).toEqual([
      "The glue fix belongs",
      "in the committer ",
      "because",
    ]);
  });

  it("drops only one space of a run at the break", () => {
    const rows = wrapBoxRows("ab     cd", 5);
    const [first = "", second = ""] = wrapText("ab     cd", 5, "wrap").split("\n");
    expect(second.startsWith("  ")).toBe(true);
    expect(rows).toEqual([first, second.slice(1)]);
  });

  it("keeps a row that is only the break space", () => {
    const text = "aaaa bbbb ";
    const wrapped = wrapText(text, 4, "wrap").split("\n");
    expect(wrapped).toContain(" ");
    const rows = wrapBoxRows(text, 4);
    for (const [index, row] of rows.entries()) {
      const source = wrapped[index] ?? "";
      if (index > 0 && source.startsWith(" ") && source.length > 1) {
        expect(row).toBe(source.slice(1));
      } else {
        expect(row).toBe(source);
      }
    }
  });

  it("keeps each source line's own indentation", () => {
    expect(wrapBoxRows("def f():\n    return a_value + other", 16)).toEqual([
      "def f():",
      "    return ",
      "a_value + other",
    ]);
  });

  it("drops the break space behind a style or link that opens the row", () => {
    const rows = wrapBoxRows(red("alpha beta gamma"), 6);
    expect(rows.map(plain)).toEqual(["alpha ", "beta ", "gamma"]);
  });
});
