import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { PluginManifestSchema } from "./manifest.ts";
import { isWithinRoot } from "./marketplace-manifest.ts";

export const SCAFFOLD_COMPONENTS = [
  "skills",
  "agents",
  "hooks",
  "mcp",
  "lsp",
  "output-style",
  "channel",
] as const;
export type ScaffoldComponent = (typeof SCAFFOLD_COMPONENTS)[number];

interface ScaffoldOptions {
  description?: string | undefined;
  author?: string | undefined;
  authorEmail?: string | undefined;
  with?: string[] | undefined;
  force?: boolean;
}

interface ScaffoldFile {
  path: string;
  contents: string;
  mode?: number;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
function skill(name: string): string {
  return `---\nname: ${name}\ndescription: TODO — describe when Otherside should use this skill, including trigger phrases.\n---\n\n# ${name}\n\nTODO: what this skill does, and the steps Otherside should take.\n`;
}
function gitAuthor(key: string): string | undefined {
  try {
    return (
      execFileSync("git", ["config", "--get", key], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

export function scaffoldPlugin(
  name: string,
  options: ScaffoldOptions = {},
): { success: boolean; message: string; path?: string; skipped?: string[] } {
  const parsedName = PluginManifestSchema.shape.name.safeParse(name);
  if (!parsedName.success)
    return {
      success: false,
      message: `Invalid plugin name "${name}": ${parsedName.error.issues[0]?.message}`,
    };
  if (name === "synced" || /[\\/]|\.\./.test(name))
    return {
      success: false,
      message: `Invalid plugin name "${name}": reserved or unsafe directory name`,
    };
  for (const component of options.with ?? [])
    if (!(SCAFFOLD_COMPONENTS as readonly string[]).includes(component))
      return {
        success: false,
        message: `Unknown --with component "${component}". Valid: ${SCAFFOLD_COMPONENTS.join(", ")}`,
      };
  const root = join(configRoot(), "skills");
  const target = resolve(root, name);
  if (!isWithinRoot(root, target))
    return { success: false, message: `Plugin name "${name}" would write outside ${root}` };
  const manifestPath = join(target, ".claude-plugin", "plugin.json");
  if (!options.force && existsSync(dirname(manifestPath)))
    return {
      success: false,
      message: `${dirname(manifestPath)} already exists. Use --force to overwrite.`,
    };
  const author = options.author ?? gitAuthor("user.name");
  const email = options.authorEmail ?? gitAuthor("user.email");
  const manifest: Record<string, unknown> = {
    name,
    version: "0.1.0",
    description: options.description ?? "TODO: describe what this plugin provides",
    skills: ["./"],
    ...(author ? { author: { name: author, ...(email ? { email } : {}) } } : {}),
  };
  const components = new Set(options.with);
  const files: ScaffoldFile[] = [
    { path: ".claude-plugin/plugin.json", contents: "" },
    { path: "SKILL.md", contents: skill(name) },
  ];
  if (components.has("skills"))
    files.push({ path: "skills/example/SKILL.md", contents: skill("example") });
  if (components.has("agents"))
    files.push({
      path: "agents/example.md",
      contents:
        "---\nname: example\ndescription: TODO — when should Otherside delegate to this subagent?\ntools:\n  - Read\n  - Bash\n---\n\nTODO: system prompt for the subagent.\n",
    });
  if (components.has("hooks"))
    files.push(
      {
        path: "hooks/hooks.json",
        contents: json({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: 'bun "${CLAUDE_PLUGIN_ROOT}/hooks-handlers/on-session-start.ts"',
                  },
                ],
              },
            ],
          },
        }),
      },
      {
        path: "hooks-handlers/on-session-start.ts",
        mode: 0o755,
        contents:
          "#!/usr/bin/env bun\nconst input = await new Response(Bun.stdin.stream()).text();\nJSON.parse(input);\nprocess.stdout.write(JSON.stringify({}));\n",
      },
    );
  if (components.has("mcp") && !components.has("channel"))
    files.push({
      path: ".mcp.json",
      contents: json({
        mcpServers: {
          "example-remote": { type: "http", url: "https://example.com/mcp" },
          "example-local": { command: "npx", args: ["<your-mcp-server-package>"] },
        },
      }),
    });
  if (components.has("lsp"))
    files.push({
      path: ".lsp.json",
      contents: json({
        example: {
          command: "example-language-server",
          args: ["--stdio"],
          extensionToLanguage: { ".example": "example" },
        },
      }),
    });
  if (components.has("output-style"))
    files.push({
      path: `output-styles/${name}.md`,
      contents: `---\nname: ${name}\ndescription: TODO — one line shown in the Output style picker\nforce-for-plugin: true\nkeep-coding-instructions: true\n---\n\nTODO: the style prompt appended to Otherside's system prompt.\n`,
    });
  if (components.has("channel")) {
    manifest.channels = [{ server: name, displayName: name }];
    files.push(
      {
        path: ".mcp.json",
        contents: json({
          mcpServers: {
            [name]: {
              command: "bun",
              args: ["run", "--cwd", "${CLAUDE_PLUGIN_ROOT}", "--shell=bun", "--silent", "start"],
            },
          },
        }),
      },
      {
        path: "package.json",
        contents: json({
          name: `otherside-channel-${name}`,
          version: "0.1.0",
          type: "module",
          scripts: { start: "bun install --no-summary && bun server.ts" },
          dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" },
        }),
      },
      {
        path: "server.ts",
        contents: `import { Server } from "@modelcontextprotocol/sdk/server/index.js";\nimport { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";\nimport { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";\nconst server = new Server({ name: "${name}", version: "0.1.0" }, { capabilities: { tools: {}, experimental: { "claude/channel": {} } } });\nserver.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "reply", description: "Reply to ${name}", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] }));\nserver.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "TODO: deliver the reply" }] }));\nawait server.connect(new StdioServerTransport());\n`,
      },
    );
  }
  files[0]!.contents = json(manifest);
  const skipped: string[] = [];
  try {
    mkdirSync(root, { recursive: true });
    // A symlink in a pre-existing target or component directory must never redirect writes.
    for (const file of files) {
      const path = join(target, file.path);
      let ancestor = path;
      while (ancestor !== root && ancestor !== dirname(ancestor)) {
        if (
          existsSync(ancestor) &&
          (lstatSync(ancestor).isSymbolicLink() ||
            !isWithinRoot(realpathSync(root), realpathSync(ancestor)))
        )
          throw new Error(`Refusing to write through symlink: ${ancestor}`);
        ancestor = dirname(ancestor);
      }
      if (!options.force && existsSync(path)) {
        skipped.push(file.path);
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      atomicWriteFileSync(path, file.contents, existsSync(path) ? undefined : file.mode);
    }
    return {
      success: true,
      path: target,
      skipped,
      message: `Created plugin "${name}" at ${target}\n  It will auto-load next session as ${name}@skills-dir. Run /reload to load it now.\n  Disable: otherside plugin disable ${name}@skills-dir. Remove: delete the directory.${!author && options.authorEmail ? "\n  --author-email was ignored because no author name was found. Pass --author or set git config user.name." : ""}`,
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to write scaffold: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
