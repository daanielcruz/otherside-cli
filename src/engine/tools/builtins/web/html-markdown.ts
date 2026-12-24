/** Elements whose text is never page content. */
const DROPPED_ELEMENTS = [
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "object",
  "embed",
  "nav",
  "header",
  "footer",
  "aside",
  "form",
  "button",
  "select",
];

const BLOCK_ELEMENTS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "table",
  "ul",
  "ol",
  "dl",
  "blockquote",
  "figure",
  "details",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Builds the markdown while the parser walks the page. */
class MarkdownWriter {
  private readonly parts: string[] = [];
  private dropped = 0;
  private preformatted = 0;
  title = "";
  private inTitle = false;
  private titleSeen = false;

  get dropping(): boolean {
    return this.dropped > 0;
  }

  write(text: string): void {
    if (!this.dropping) this.parts.push(text);
  }

  text(raw: string): void {
    if (this.inTitle) {
      this.title += raw;
      return;
    }
    if (this.dropping) return;
    const decoded = decodeEntities(raw);
    this.parts.push(this.preformatted > 0 ? decoded : decoded.replace(/\s+/g, " "));
  }

  /** Position in the output, so a link can tell whether it wrote any text. */
  mark(): number {
    return this.parts.length;
  }

  wroteSince(mark: number): boolean {
    return this.parts.slice(mark).some((part) => part.trim().length > 0);
  }

  drop(): () => void {
    this.dropped++;
    return () => {
      this.dropped--;
    };
  }

  /** The page title is the first title element; an icon's own title is not. */
  enterTitle(): () => void {
    if (this.titleSeen) return () => {};
    this.titleSeen = true;
    this.inTitle = true;
    return () => {
      this.inTitle = false;
    };
  }

  enterPreformatted(): () => void {
    this.preformatted++;
    return () => {
      this.preformatted--;
    };
  }

  /** Closes a code fence right under its last line, however the block ended. */
  trimTrailingNewlines(): void {
    while (this.parts.length > 0) {
      const last = this.parts.length - 1;
      const trimmed = (this.parts[last] ?? "").replace(/\n+$/, "");
      if (trimmed.length > 0) {
        this.parts[last] = trimmed;
        return;
      }
      this.parts.pop();
    }
  }

  inPreformatted(): boolean {
    return this.preformatted > 0;
  }

  result(): string {
    const body = this.parts
      .join("")
      .split("\n")
      .map((line) => line.replace(/[ \t]+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const title = decodeEntities(this.title).replace(/\s+/g, " ").trim();
    if (!title || body.startsWith(`# ${title}`)) return body;
    return body ? `${title}\n\n${body}` : title;
  }
}

function onEnd(element: HTMLRewriterTypes.Element, done: () => void): void {
  if (element.canHaveContent) element.onEndTag(done);
  else done();
}

/** Converts a page to markdown: its content, without scripts, styles, or the page chrome. */
export async function htmlToMarkdown(html: string): Promise<string> {
  const out = new MarkdownWriter();
  const rewriter = new HTMLRewriter()
    .on("title", {
      element(element) {
        onEnd(element, out.enterTitle());
      },
    })
    .on(DROPPED_ELEMENTS.join(","), {
      element(element) {
        onEnd(element, out.drop());
      },
    })
    .on("*", {
      element(element) {
        const tag = element.tagName;
        if (out.dropping || DROPPED_ELEMENTS.includes(tag) || tag === "title") return;
        if (/^h[1-6]$/.test(tag)) {
          out.write(`\n\n${"#".repeat(Number(tag[1]))} `);
          onEnd(element, () => out.write("\n\n"));
        } else if (tag === "pre") {
          out.write("\n\n```\n");
          const leave = out.enterPreformatted();
          onEnd(element, () => {
            leave();
            out.trimTrailingNewlines();
            out.write("\n```\n\n");
          });
        } else if (tag === "code") {
          if (out.inPreformatted()) return;
          out.write("`");
          onEnd(element, () => out.write("`"));
        } else if (tag === "a") {
          const href = element.getAttribute("href") ?? "";
          if (!href || href.startsWith("javascript:")) return;
          out.write("[");
          const mark = out.mark();
          onEnd(element, () => out.write(out.wroteSince(mark) ? `](${href})` : `${href}]`));
        } else if (tag === "strong" || tag === "b") {
          out.write("**");
          onEnd(element, () => out.write("**"));
        } else if (tag === "em" || tag === "i") {
          out.write("*");
          onEnd(element, () => out.write("*"));
        } else if (tag === "img") {
          const alt = (element.getAttribute("alt") ?? "").trim();
          const src = element.getAttribute("src") ?? "";
          if (alt && src && !src.startsWith("data:")) out.write(`![${alt}](${src})`);
        } else if (tag === "br") {
          out.write("\n");
        } else if (tag === "hr") {
          out.write("\n\n---\n\n");
        } else if (tag === "li") {
          out.write("\n- ");
        } else if (tag === "tr") {
          out.write("\n");
        } else if (tag === "td" || tag === "th") {
          onEnd(element, () => out.write(" | "));
        } else if (BLOCK_ELEMENTS.has(tag)) {
          out.write("\n\n");
          onEnd(element, () => out.write("\n\n"));
        }
      },
    })
    .onDocument({
      text(chunk) {
        out.text(chunk.text);
      },
    });
  await rewriter.transform(new Response(html)).text();
  return out.result();
}
