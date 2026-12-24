import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { isWithinRoot } from "./marketplace-manifest.ts";

export interface DirectoryFinding {
  code: string;
  title: string | null;
  severity: "error" | "warning" | "info";
  blocking: boolean;
  hold: boolean;
  file: string;
  field: string;
  message: string;
  fix: string | null;
}
export interface DirectoryValidation {
  profile: "directory" | null;
  findings: DirectoryFinding[];
  undecided: string[];
  incomplete: boolean;
  failure: string | null;
  notes: string[];
}

const MANIFEST = ".claude-plugin/plugin.json";
const MAX_REFERENCED_FILES = 16;
const MAX_BYTES = 2 * 1024 * 1024;

function regular(root: string, path: string): boolean {
  if (!isWithinRoot(root, path)) return false;
  let ancestor = path;
  while (ancestor !== dirname(root) && ancestor !== dirname(ancestor)) {
    if (!existsSync(ancestor) || lstatSync(ancestor).isSymbolicLink()) return false;
    if (ancestor === root) break;
    ancestor = dirname(ancestor);
  }
  return lstatSync(path).isFile();
}
function repositoryRoot(root: string): string {
  let path = root;
  while (path !== dirname(path)) {
    if (existsSync(join(path, ".git"))) return path;
    path = dirname(path);
  }
  return root;
}

export function validateDirectorySubmission(
  root: string,
  options: { profile?: string | undefined; strict?: boolean } = {},
): DirectoryValidation {
  const result: DirectoryValidation = {
    profile: options.profile === "directory" ? "directory" : null,
    findings: [],
    undecided: [],
    incomplete: false,
    failure: null,
    notes: [
      "The directory also runs a safety scan and a policy review that this command does not.",
    ],
  };
  const add = (
    code: string,
    severity: DirectoryFinding["severity"],
    file: string,
    field: string,
    message: string,
    title: string | null = null,
    fix: string | null = null,
  ) =>
    result.findings.push({
      code,
      severity,
      file,
      field,
      message,
      title,
      fix,
      blocking: severity === "error",
      hold: false,
    });
  if (!regular(root, join(root, MANIFEST))) {
    if (options.profile) result.failure = "--profile directory needs a plugin folder";
    result.incomplete = true;
    return result;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
  } catch {
    add("MANIFEST_INVALID_JSON", "error", MANIFEST, "json", "Invalid JSON syntax");
  }
  if (!isRecord(manifest)) {
    result.failure = options.profile
      ? "--profile directory could not read the plugin's manifest"
      : null;
    result.incomplete = true;
    return result;
  }
  const repo = repositoryRoot(root);
  const readmes = ["README.md", "readme.md", "Readme.md", "README.markdown", "README.MD"];
  const find = (names: string[]) =>
    names.map((name) => join(root, name)).find((path) => regular(root, path)) ??
    (repo !== root
      ? names.map((name) => join(repo, name)).find((path) => regular(repo, path))
      : undefined);
  const readme = find(readmes);
  let readmeText = "";
  if (!readme)
    add(
      "README_MISSING",
      "error",
      "README.md",
      "",
      "This plugin has no README.md.",
      "README missing",
      "Add a README.md describing the plugin, its usage and setup in at least 40 words.",
    );
  else {
    if (lstatSync(readme).size <= MAX_BYTES) readmeText = readFileSync(readme, "utf8");
    const words = readmeText.trim().split(/\s+/).filter(Boolean).length;
    if (words < 40)
      add(
        "README_TRIVIAL",
        "error",
        relative(root, readme),
        "",
        `README has ${words} words; at least 40 are required so the listing has a usable description.`,
        "README too short or couldn't be read",
      );
  }
  if (
    !manifest.license &&
    !find(["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "COPYING"])
  )
    add(
      "LICENSE_MISSING",
      "error",
      "LICENSE",
      "",
      "This plugin has no LICENSE file and plugin.json has no `license`.",
      "License missing",
      "Add a LICENSE file or set license (an SPDX id) in plugin.json.",
    );
  const icon =
    typeof manifest.icon === "string"
      ? manifest.icon
      : [
          ".claude-plugin/icon.png",
          ".claude-plugin/icon.svg",
          "assets/icon.png",
          "assets/icon.svg",
          "icon.png",
          "icon.svg",
        ].find((path) => regular(root, join(root, path)));
  if (!icon)
    add("ICON_MISSING", "warning", MANIFEST, "icon", "No icon found in the plugin.", "No icon");
  else if (!/^https:\/\//.test(icon)) {
    const path = join(root, icon);
    if (icon.includes("..") || !isWithinRoot(root, path))
      add("PATH_TRAVERSAL", "error", MANIFEST, "icon", "Icon path climbs out of the plugin");
    else if (!regular(root, path))
      add(
        "ICON_INVALID",
        "warning",
        MANIFEST,
        "icon",
        "Icon is not a regular file in the plugin",
        "Icon can't be used",
      );
    else {
      const bytes = readFileSync(path);
      const png =
        bytes.length >= 24 &&
        bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const square =
        png &&
        bytes.readUInt32BE(16) === bytes.readUInt32BE(20) &&
        bytes.readUInt32BE(16) >= 512 &&
        bytes.readUInt32BE(16) <= 2048;
      if (!square || bytes.length > MAX_BYTES)
        add(
          "ICON_INVALID",
          "warning",
          icon,
          "",
          "Use a square PNG or JPEG, 512 to 2048 px on each side, under 2 MB.",
          "Icon can't be used",
        );
    }
  }
  for (const key of [
    "homepage",
    "repository",
    "privacyPolicyUrl",
    "supportUrl",
    "termsOfServiceUrl",
  ])
    if (typeof manifest[key] === "string" && !/^https:\/\//.test(manifest[key]))
      add(
        "LISTING_URL_SCHEME",
        "warning",
        MANIFEST,
        key,
        `${key} is not https://; it was dropped from the listing preview.`,
      );
  let remote = false;
  function inspect(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }
    if (!isRecord(value)) return;
    if (
      (value.type === "http" || value.type === "sse" || typeof value.url === "string") &&
      typeof value.url === "string"
    )
      remote = true;
    for (const item of Object.values(value)) inspect(item);
  }
  for (const [field, fallback] of [
    ["mcpServers", ".mcp.json"],
    ["hooks", "hooks/hooks.json"],
  ] as const) {
    inspect(manifest[field]);
    const references = Array.isArray(manifest[field]) ? manifest[field] : [manifest[field]];
    const listed = references.filter((value): value is string => typeof value === "string");
    if (regular(root, join(root, fallback))) listed.unshift(fallback);
    if (listed.length > MAX_REFERENCED_FILES) {
      result.undecided.push(field === "hooks" ? "HOOKS_FILE_UNREAD" : "MCP_FILE_UNREAD");
      result.incomplete = true;
      result.notes.push(
        `These checks read at most ${MAX_REFERENCED_FILES} files listed for ${field}.`,
      );
    }
    for (const file of [...new Set(listed)].slice(0, MAX_REFERENCED_FILES)) {
      const path = join(root, file);
      const code = field === "hooks" ? "HOOKS_FILE_UNREAD" : "MCP_FILE_UNREAD";
      if (!isWithinRoot(root, path) || file.split(/[\\/]/).includes("..")) {
        add("PATH_TRAVERSAL", "error", file, field, "Path climbs out of the plugin");
        continue;
      }
      if (!regular(root, path) || lstatSync(path).size > MAX_BYTES) {
        add(
          code,
          "error",
          file,
          field,
          "Referenced file could not be read as an ordinary JSON file",
        );
        result.incomplete = true;
        continue;
      }
      try {
        const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (field === "hooks" && (!isRecord(raw) || !isRecord(raw.hooks)))
          add(
            "HOOKS_MISSING_WRAPPER",
            "error",
            file,
            "hooks",
            "Hooks JSON must contain a hooks object",
          );
        inspect(raw);
      } catch {
        add(
          field === "hooks" ? "HOOKS_JSON_INVALID" : "MCPJSON_UNPARSEABLE",
          "error",
          file,
          field,
          "Invalid JSON syntax",
        );
      }
    }
  }
  if (
    remote &&
    !(
      typeof manifest.privacyPolicyUrl === "string" &&
      manifest.privacyPolicyUrl.startsWith("https://")
    ) &&
    !/\[privacy[^\]]*\]\(https:\/\//i.test(readmeText)
  )
    add(
      "PRIVACY_URL_MISSING",
      "warning",
      MANIFEST,
      "privacyPolicyUrl",
      "This plugin connects to a remote MCP server or HTTP hook but declares no privacy policy URL.",
      "No privacy policy URL",
    );
  function scan(path: string, depth = 0): void {
    if (depth > 16) {
      result.incomplete = true;
      return;
    }
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if ([".git", "node_modules"].includes(item.name)) continue;
      if ([".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX"].includes(item.name))
        add(
          "ARCHIVE_OS_METADATA_FILE",
          "warning",
          relative(root, join(path, item.name)),
          "",
          "Remove operating-system metadata files from the plugin.",
          "macOS or Windows system file in the plugin",
        );
      if (item.isDirectory()) scan(join(path, item.name), depth + 1);
    }
  }
  scan(root);
  result.findings.sort((a, b) => Number(b.blocking) - Number(a.blocking));
  if (
    options.profile &&
    (result.undecided.length ||
      result.findings.some(
        (finding) => finding.blocking || (options.strict && finding.severity === "warning"),
      ))
  )
    result.failure = "--profile directory: the plugin directory would refuse this submission";
  return result;
}
