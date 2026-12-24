import { homedir } from "node:os";
import { dirname, extname, isAbsolute, normalize, resolve } from "node:path";
import { Lexer, type Token } from "marked";

/** Extensions an instruction file or an `@` import may carry; binary files never load. */
const TEXT_FILE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".text",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".pyi",
  ".pyw",
  ".rb",
  ".erb",
  ".rake",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
  ".h",
  ".hpp",
  ".hxx",
  ".cs",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".env",
  ".ini",
  ".cfg",
  ".conf",
  ".config",
  ".properties",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".vue",
  ".svelte",
  ".astro",
  ".ejs",
  ".hbs",
  ".pug",
  ".jade",
  ".php",
  ".pl",
  ".pm",
  ".lua",
  ".r",
  ".R",
  ".dart",
  ".ex",
  ".exs",
  ".erl",
  ".hrl",
  ".clj",
  ".cljs",
  ".cljc",
  ".edn",
  ".hs",
  ".lhs",
  ".elm",
  ".ml",
  ".mli",
  ".f",
  ".f90",
  ".f95",
  ".for",
  ".cmake",
  ".make",
  ".makefile",
  ".gradle",
  ".sbt",
  ".rst",
  ".adoc",
  ".asciidoc",
  ".org",
  ".tex",
  ".latex",
  ".lock",
  ".log",
  ".diff",
  ".patch",
]);

const FRONTMATTER_REGEX = /^---\s*\n([\s\S]*?)---\s*\n?/;
const IMPORT_REGEX = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;
const COMMENT_SPAN = /<!--[\s\S]*?-->/g;

export interface ParsedInstruction {
  content: string;
  globs?: string[];
  importPaths: string[];
}

export function isTextInstructionPath(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext.length === 0 || TEXT_FILE_EXTENSIONS.has(ext);
}

/**
 * Turns raw instruction bytes into prompt content: frontmatter and block-level
 * HTML comments are dropped, a `paths:` frontmatter key becomes the file's
 * globs, and `@path` imports outside code are resolved against the file.
 */
export function parseInstruction(raw: string, filePath: string): ParsedInstruction {
  const { body, globs } = splitFrontmatter(raw);
  const hasComment = body.includes("<!--");
  const tokens = hasComment || body.includes("@") ? new Lexer({ gfm: false }).lex(body) : null;
  const content = hasComment && tokens !== null ? stripComments(tokens) : body;
  const importPaths = tokens === null ? [] : importPathsOf(tokens, filePath);
  return { content, importPaths, ...(globs !== undefined ? { globs } : {}) };
}

function splitFrontmatter(raw: string): { body: string; globs?: string[] } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = text.match(FRONTMATTER_REGEX);
  if (match === null) return { body: raw };
  const body = text.slice(match[0].length);
  const globs = pathGlobsOf(match[1] ?? "");
  return globs === undefined ? { body } : { body, globs };
}

function pathGlobsOf(frontmatter: string): string[] | undefined {
  let data: unknown;
  try {
    data = Bun.YAML.parse(frontmatter);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null) return undefined;
  const paths = (data as Record<string, unknown>).paths;
  if (paths === undefined || paths === null) return undefined;
  const patterns = splitPathList(paths)
    .map((pattern) => (pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern))
    .filter((pattern) => pattern.length > 0);
  if (patterns.length === 0 || patterns.every((pattern) => pattern === "**")) return undefined;
  return patterns;
}

/** A `paths:` value is a list or a comma-separated string; commas inside braces belong to the glob. */
function splitPathList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(splitPathList);
  if (typeof value !== "string") return [];
  const parts: string[] = [];
  let current = "";
  let braceDepth = 0;
  for (const char of value) {
    if (char === "{") braceDepth += 1;
    if (char === "}") braceDepth -= 1;
    if (char === "," && braceDepth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

function isCommentBlock(token: Token): boolean {
  if (token.type !== "html") return false;
  const trimmed = token.raw.trimStart();
  return trimmed.startsWith("<!--") && trimmed.includes("-->");
}

function stripComments(tokens: Token[]): string {
  let out = "";
  for (const token of tokens) {
    if (!isCommentBlock(token)) {
      out += token.raw;
      continue;
    }
    const residue = token.raw.replace(COMMENT_SPAN, "");
    if (residue.trim().length > 0) out += residue;
  }
  return out;
}

function importPathsOf(tokens: Token[], filePath: string): string[] {
  const found = new Set<string>();
  const baseDir = dirname(filePath);
  const collect = (text: string): void => {
    for (const match of text.matchAll(IMPORT_REGEX)) {
      const resolved = resolveImport(match[1] ?? "", baseDir);
      if (resolved !== null) found.add(resolved);
    }
  };
  const visit = (level: Token[]): void => {
    for (const token of level) {
      if (token.type === "code" || token.type === "codespan") continue;
      if (token.type === "html") {
        if (isCommentBlock(token)) collect(token.raw.replace(COMMENT_SPAN, ""));
        continue;
      }
      if (token.type === "text") collect(token.text);
      const children = (token as { tokens?: Token[] }).tokens;
      if (children !== undefined) visit(children);
      const listItems = (token as { items?: Token[] }).items;
      if (listItems !== undefined) visit(listItems);
    }
  };
  visit(tokens);
  return [...found];
}

function resolveImport(rawPath: string, baseDir: string): string | null {
  const unescaped = (rawPath.split("#")[0] ?? "").replace(/\\ /g, " ");
  if (unescaped.length === 0) return null;
  const isPathSpelling =
    unescaped.startsWith("./") ||
    unescaped.startsWith("~/") ||
    (unescaped.startsWith("/") && unescaped !== "/") ||
    (!unescaped.startsWith("@") && /^[a-zA-Z0-9._-]/.test(unescaped));
  if (!isPathSpelling) return null;
  if (unescaped.startsWith("~/")) return resolve(homedir(), unescaped.slice(2));
  if (isAbsolute(unescaped)) return normalize(unescaped);
  return resolve(baseDir, unescaped);
}
