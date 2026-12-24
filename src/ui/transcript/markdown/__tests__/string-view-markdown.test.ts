import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import chalk from "chalk";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";

const originalColorLevel = chalk.level;
const originalForceHyperlink = process.env.FORCE_HYPERLINK;

beforeAll(() => {
  chalk.level = 3;
  process.env.FORCE_HYPERLINK = "1";
});

afterAll(() => {
  chalk.level = originalColorLevel;
  if (originalForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
  else process.env.FORCE_HYPERLINK = originalForceHyperlink;
});

describe("renderMarkdownLines", () => {
  it("renders a level-one heading with the transcript heading styles", () => {
    expect(renderMarkdownLines("# Title", 80)).toEqual([
      "\x1b[1m\x1b[3m\x1b[4mTitle\x1b[24m\x1b[23m\x1b[22m",
    ]);
  });

  it("composes bold and italic paragraph styles", () => {
    expect(renderMarkdownLines("This is ***bold italic*** text.", 80)).toEqual([
      "This is \x1b[3m\x1b[1mbold italic\x1b[22m\x1b[23m text.",
    ]);
  });

  it("uses the active theme inline-code color", () => {
    expect(renderMarkdownLines("Use `value` here.", 80)).toEqual([
      "Use \x1b[38;2;177;185;249mvalue\x1b[39m here.",
    ]);
  });

  it("syntax-highlights a fenced code block", () => {
    expect(renderMarkdownLines("```ts\nconst answer = 42;\n```", 80)).toEqual([
      "\x1b[34mconst\x1b[39m answer = \x1b[32m42\x1b[39m;",
    ]);
  });

  it("renders an unordered list", () => {
    expect(renderMarkdownLines("- first\n- second", 80)).toEqual(["- first", "- second"]);
  });

  it("renders an ordered list", () => {
    expect(renderMarkdownLines("1. first\n2. second", 80)).toEqual(["1. first", "2. second"]);
  });

  it("renders an italic blockquote with the dim quarter-block glyph", () => {
    expect(renderMarkdownLines("> quoted words", 80)).toEqual([
      "\x1b[2m▎\x1b[22m \x1b[3mquoted words\x1b[23m",
    ]);
  });

  it("emits an OSC-8 hyperlink with the renderer link color", () => {
    expect(renderMarkdownLines("Visit [site](https://example.com).", 80)).toEqual([
      "Visit \x1b[94m\x1b]8;;https://example.com\x1b\\site\x1b]8;;\x1b\\\x1b[39m.",
    ]);
  });

  it("preserves bold markup inside the visible link label", () => {
    expect(renderMarkdownLines("[**Report and tests**](https://example.test/report)", 80)).toEqual([
      "\x1b[94m\x1b]8;;https://example.test/report\x1b\\\x1b[1mReport and tests\x1b[22m\x1b]8;;\x1b\\\x1b[39m",
    ]);
  });

  it("keeps formatted link labels free of visible SGR fragments at narrow widths", () => {
    const rows = renderMarkdownLines(
      "[**Report with *nested styles* and tests**](https://example.test/report)",
      16,
    );
    expect(rows.every((row) => stringWidth(row) <= 16)).toBe(true);
    expect(rows.every(hasCompleteSgrSequences)).toBe(true);
    const visible = rows.map((row) =>
      row.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;.*?\x1b\\/g, ""),
    );
    expect(visible.join(" ")).not.toMatch(/\[(?:1|3|22|23)m/);
    expect(visible.join(" ")).toContain("Report");
  });

  // The space a row was broken on belongs to the break, not to the row after it: the
  // colour sequence opening that row must not be followed by one, or the row sits a
  // column further in than its neighbours and the left edge stops reading straight.
  it("wraps long styled paragraphs without splitting SGR sequences or indenting the break", () => {
    const rows = renderMarkdownLines("**alpha beta gamma delta**", 10);

    expect(rows).toEqual([
      "\x1b[1malpha beta\x1b[22m",
      "\x1b[1mgamma \x1b[22m",
      "\x1b[1mdelta\x1b[22m",
    ]);
    expect(rows.every((row) => stringWidth(row) <= 10)).toBe(true);
    expect(rows.every(hasCompleteSgrSequences)).toBe(true);
  });

  it("returns no rows for blank input", () => {
    expect(renderMarkdownLines(" \n\t", 80)).toEqual([]);
  });

  it("opens an unnamed table on its data instead of a blank header band", () => {
    const rows = plainRows("|  |  |\n|---|---|\n| median | 3s |\n| mean | 33s |");

    expect(rows[0]).toStartWith("┌");
    expect(rows[1]).toContain("median");
    expect(rows.filter((row) => /^│[\s│]*│$/.test(row))).toEqual([]);
  });

  it("keeps the header band when the table names its columns", () => {
    const rows = plainRows("| Metric | Value |\n|---|---|\n| median | 3s |");

    expect(rows[1]).toContain("Metric");
    expect(rows[2]).toStartWith("├");
    expect(rows[3]).toContain("median");
  });

  it("keeps continuation rows aligned inside a wrapped table cell", () => {
    const rows = renderMarkdownLines(
      "| Detail |\n|---|\n| alpha beta xyz gamma delta epsilon |",
      22,
    ).map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));

    expect(rows.slice(3, 6)).toEqual([
      "│ alpha beta xyz │",
      "│ gamma delta    │",
      "│ epsilon        │",
    ]);
  });
});

describe("local markdown links", () => {
  const originalTrackedCwd = getTrackedCwd();
  const workspaceFileUrl = pathToFileURL("/workspace").href;

  beforeEach(() => setTrackedCwd("/workspace/project"));
  afterEach(() => setTrackedCwd(originalTrackedCwd));

  for (const [href, target] of [
    ["./arquivo.csv", `${workspaceFileUrl}/project/arquivo.csv`],
    ["../arquivo.csv", `${workspaceFileUrl}/arquivo.csv`],
    ["arquivo.csv", `${workspaceFileUrl}/project/arquivo.csv`],
  ] as const) {
    it(`resolves ${href} against the tracked session directory`, () => {
      expect(markdownTargets(`[CSV](${href})`)).toEqual([target]);
    });
  }

  it("uses tracked cwd rather than process cwd", () => {
    expect(getTrackedCwd()).not.toBe(process.cwd());
    expect(markdownTargets("[CSV](./arquivo.csv)")).toEqual([
      `${workspaceFileUrl}/project/arquivo.csv`,
    ]);
  });

  it("follows a worktree cwd change even for cached markdown tokens", () => {
    const source = "[CSV](./arquivo.csv)";
    expect(markdownTargets(source)).toEqual([`${workspaceFileUrl}/project/arquivo.csv`]);
    setTrackedCwd("/workspace/project/.otherside/worktrees/csv-links");
    expect(markdownTargets(source)).toEqual([
      `${workspaceFileUrl}/project/.otherside/worktrees/csv-links/arquivo.csv`,
    ]);
  });

  it("accepts a tracked cwd with a trailing slash", () => {
    setTrackedCwd("/workspace/project/");
    expect(markdownTargets("[CSV](./arquivo.csv)")).toEqual([
      `${workspaceFileUrl}/project/arquivo.csv`,
    ]);
  });

  it("encodes filesystem characters in the tracked directory", () => {
    setTrackedCwd("/workspace/relatório #100%");
    expect(markdownTargets("[CSV](./arquivo.csv)")).toEqual([
      `${workspaceFileUrl}/relat%C3%B3rio%20%23100%25/arquivo.csv`,
    ]);
  });

  it("encodes Unicode and spaces in a relative href", () => {
    expect(markdownTargets("[CSV](<./relatório final.csv>)")).toEqual([
      `${workspaceFileUrl}/project/relat%C3%B3rio%20final.csv`,
    ]);
  });

  it("preserves percent escapes rather than encoding them twice", () => {
    expect(markdownTargets("[CSV](./relat%C3%B3rio%2019%25%20%23final.csv)")).toEqual([
      `${workspaceFileUrl}/project/relat%C3%B3rio%2019%25%20%23final.csv`,
    ]);
  });

  it("keeps an href fragment separate from the filesystem path", () => {
    expect(markdownTargets("[CSV](./arquivo.csv#modelos)")).toEqual([
      `${workspaceFileUrl}/project/arquivo.csv#modelos`,
    ]);
  });

  it("preserves an already encoded file URI", () => {
    const href = "file:///workspace/relat%C3%B3rio%2019%25%20%23final.csv#modelos";
    expect(markdownTargets(`[CSV](${href})`)).toEqual([href]);
  });

  it("preserves an HTTPS query and fragment", () => {
    const href = "https://example.test/arquivo.csv?name=a%20b&count=19#modelos";
    expect(markdownTargets(`[CSV](${href})`)).toEqual([href]);
  });

  it("keeps HTTP links working", () => {
    const href = "http://example.test/arquivo.csv";
    expect(markdownTargets(`[CSV](${href})`)).toEqual([href]);
  });

  it("keeps mailto as inert text", () => {
    expect(renderMarkdownLines("[Email](mailto:person@example.test)", 80)).toEqual([
      "person@example.test",
    ]);
  });

  it("keeps absolute filesystem paths working", () => {
    expect(markdownTargets("[CSV](</workspace/relatório 19% #final.csv>)")).toEqual([
      `${workspaceFileUrl}/relat%C3%B3rio%2019%25%20%23final.csv`,
    ]);
  });

  it("keeps home-relative filesystem paths working", () => {
    expect(markdownTargets("[CSV](~/arquivo.csv)")).toEqual([
      pathToFileURL(`${homedir()}/arquivo.csv`).href,
    ]);
  });

  it("resolves links inside table cells", () => {
    expect(markdownTargets("| CSV |\n|---|\n| [Baixar](./arquivo.csv) |")).toEqual([
      `${workspaceFileUrl}/project/arquivo.csv`,
    ]);
  });

  it("resolves links with nested label formatting", () => {
    expect(markdownTargets("[Baixar **19 modelos**](./arquivo.csv)")).toEqual([
      `${workspaceFileUrl}/project/arquivo.csv`,
    ]);
  });

  it("retains a complete absolute hyperlink on every narrow wrapped row", () => {
    const rows = renderMarkdownLines("[Baixar CSV com 19 modelos](./arquivo.csv)", 12);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(linkTargets(row)).toEqual([`${workspaceFileUrl}/project/arquivo.csv`]);
      expect(row.match(/\x1b\]8;;(?:\x07|\x1b\\)/g)).toHaveLength(1);
      expect(stringWidth(row)).toBeLessThanOrEqual(12);
    }
  });

  it("keeps the text fallback unchanged when hyperlinks are disabled", () => {
    process.env.FORCE_HYPERLINK = "0";
    try {
      expect(renderMarkdownLines("[CSV](./arquivo.csv)", 80)).toEqual(["CSV (./arquivo.csv)"]);
    } finally {
      process.env.FORCE_HYPERLINK = "1";
    }
  });
});

describe("file paths written in prose", () => {
  const originalTrackedCwd = getTrackedCwd();
  const project = `${pathToFileURL("/workspace").href}/project`;

  beforeEach(() => setTrackedCwd("/workspace/project"));
  afterEach(() => setTrackedCwd(originalTrackedCwd));

  for (const [path, target] of [
    ["data/report.csv", `${project}/data/report.csv`],
    ["./out.csv", `${project}/out.csv`],
    ["../shared/out.csv", `${pathToFileURL("/workspace").href}/shared/out.csv`],
    ["results/2026-10/q3/totals.csv", `${project}/results/2026-10/q3/totals.csv`],
    ["exports/relatório-ação.csv", `${project}/exports/relat%C3%B3rio-a%C3%A7%C3%A3o.csv`],
    ["data/19%#final.csv", `${project}/data/19%25%23final.csv`],
  ] as const) {
    it(`links ${path} to its file in the session directory`, () => {
      expect(markdownLinks(`Wrote ${path} for you.`)).toEqual([{ target, label: path }]);
    });
  }

  for (const extension of ["tsv", "json", "parquet", "xlsx", "log", "md", "ts"]) {
    it(`links a relative .${extension} path the same way`, () => {
      expect(markdownTargets(`See data/out.${extension}`)).toEqual([
        `${project}/data/out.${extension}`,
      ]);
    });
  }

  for (const sentence of [
    "Saved data/report.csv.",
    "Saved data/report.csv, then stopped",
    "(see data/report.csv)",
    '"data/report.csv"',
    "Saved data/report.csv:12 for review",
  ]) {
    it(`leaves surrounding punctuation outside the link in ${JSON.stringify(sentence)}`, () => {
      expect(markdownLinks(sentence)).toEqual([
        { target: `${project}/data/report.csv`, label: "data/report.csv" },
      ]);
    });
  }

  it("links a path inside backticks and keeps its code color", () => {
    const [row] = renderMarkdownLines("Saved `results/2026-10.csv`.", 80);
    expect(markdownLinks("Saved `results/2026-10.csv`.")).toEqual([
      { target: `${project}/results/2026-10.csv`, label: "results/2026-10.csv" },
    ]);
    expect(row).toStartWith("Saved \x1b[38;2;177;185;249m\x1b]8;;");
  });

  it("links a backticked path with spaces as one file", () => {
    expect(markdownLinks("Saved `data/my report.csv`")).toEqual([
      { target: `${project}/data/my%20report.csv`, label: "data/my report.csv" },
    ]);
  });

  it("links only the path inside a backticked command", () => {
    expect(markdownLinks("Run `cat data/report.csv`")).toEqual([
      { target: `${project}/data/report.csv`, label: "data/report.csv" },
    ]);
  });

  it("links paths in list items, emphasis and table cells", () => {
    expect(
      markdownTargets("- ./out.csv\n- **data/report.tsv**\n\n| File |\n|---|\n| data/x.json |"),
    ).toEqual([`${project}/out.csv`, `${project}/data/report.tsv`, `${project}/data/x.json`]);
  });

  it("links a path whose file does not exist yet", () => {
    expect(markdownTargets("Will write data/not-yet-written.csv")).toEqual([
      `${project}/data/not-yet-written.csv`,
    ]);
  });

  it("keeps absolute and home paths absolute", () => {
    expect(markdownTargets("/srv/data/report.csv and ~/report.csv")).toEqual([
      pathToFileURL("/srv/data/report.csv").href,
      pathToFileURL(`${homedir()}/report.csv`).href,
    ]);
  });

  it("leaves words that are not file paths as text", () => {
    expect(
      markdownTargets("report.csv, *.csv, and/or, 1.5/2.0, host:data/a.csv, //share/a.csv"),
    ).toEqual([]);
  });

  it("does not link a path twice inside a markdown link", () => {
    expect(markdownTargets("[data/report.csv](./data/report.csv)")).toEqual([
      `${project}/data/report.csv`,
    ]);
  });

  it("keeps a complete link on every wrapped row", () => {
    const rows = renderMarkdownLines("Saved results/2026-10-quarterly-final.csv now", 22);
    const linked = rows.filter((row) => linkTargets(row).length > 0);
    expect(linked.length).toBeGreaterThan(1);
    for (const row of linked) {
      expect(linkTargets(row)).toEqual([`${project}/results/2026-10-quarterly-final.csv`]);
      expect(stringWidth(row)).toBeLessThanOrEqual(22);
    }
  });

  it("leaves remote results to link only their web addresses", () => {
    const rows = renderMarkdownLines("Saved data/report.csv", 80, { links: "remote" });
    expect(linkTargets(rows.join("\n"))).toEqual([]);
  });

  it("leaves the text unchanged when hyperlinks are disabled", () => {
    process.env.FORCE_HYPERLINK = "0";
    try {
      expect(plainRows("Saved `data/report.csv` and ./out.csv.")).toEqual([
        "Saved data/report.csv and ./out.csv.",
      ]);
    } finally {
      process.env.FORCE_HYPERLINK = "1";
    }
  });
});

function markdownLinks(markdown: string): Array<{ target: string; label: string }> {
  const text = renderMarkdownLines(markdown, 1000)
    .join("\n")
    .replace(/\x1b\[[0-9;]*m/g, "");
  return Array.from(
    text.matchAll(/\x1b\]8;;([^\x1b\x07]+)(?:\x1b\\|\x07)(.*?)\x1b\]8;;(?:\x1b\\|\x07)/g),
    (match) => ({ target: match[1]!, label: match[2]! }),
  );
}

function markdownTargets(markdown: string): string[] {
  return linkTargets(renderMarkdownLines(markdown, 1000).join("\n"));
}

function linkTargets(text: string): string[] {
  return Array.from(text.matchAll(/\x1b\]8;;([^\x1b\x07]+)(?:\x1b\\|\x07)/g), (match) => match[1]!);
}

function plainRows(markdown: string): string[] {
  return renderMarkdownLines(markdown, 60).map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
}

function hasCompleteSgrSequences(row: string): boolean {
  return !row.replace(/\x1b\[[0-9;]*m/g, "").includes("\x1b[");
}
