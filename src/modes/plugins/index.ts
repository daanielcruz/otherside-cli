import { createInterface } from "node:readline/promises";
import { planDependencyPrune } from "@/engine/plugins/dependency-prune.ts";
import type { PluginInstallScope } from "@/engine/plugins/identity.ts";
import { addMarketplace, refreshMarketplace } from "@/engine/plugins/marketplace.ts";
import {
  listKnownMarketplaces,
  marketplaceSource,
  removeKnownMarketplace,
} from "@/engine/plugins/marketplaces-store.ts";
import {
  availablePluginRows,
  changePluginEnabled,
  disableAllPlugins,
  installedPluginRows,
  installFromMarketplace,
  installFromNpm,
  type PluginOperationResult,
  uninstallAndPrune,
  uninstallAtScope,
  updateAtScope,
} from "@/engine/plugins/operations.ts";
import { scaffoldPlugin } from "@/engine/plugins/scaffold.ts";
import { EDITABLE_PLUGIN_SCOPES } from "@/engine/plugins/settings.ts";
import { type ValidationEntry, validatePluginTarget } from "@/engine/plugins/validation.ts";
import type { PluginTerminalCommand } from "./types.ts";

export type { PluginTerminalCommand } from "./types.ts";

function textOption(command: PluginTerminalCommand, key: string): string | undefined {
  const value = command.options[key];
  return typeof value === "string" ? value : undefined;
}
function listOption(command: PluginTerminalCommand, key: string): string[] | undefined {
  const value = command.options[key];
  return Array.isArray(value) ? value : typeof value === "string" ? [value] : undefined;
}
function clean(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}
function out(text: string): void {
  process.stdout.write(`${clean(text)}\n`);
}
function json(value: unknown, pretty = false): void {
  process.stdout.write(
    `${JSON.stringify(value, null, pretty ? 2 : undefined).replace(/[\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`,
  );
}
function error(text: string): number {
  process.stderr.write(`${clean(text)}\n`);
  return 1;
}

function scopeOption(
  command: PluginTerminalCommand,
  defaultScope?: PluginInstallScope,
): PluginInstallScope | undefined {
  const scope = textOption(command, "scope");
  if (scope === undefined) return defaultScope;
  const editableScope = EDITABLE_PLUGIN_SCOPES.find((candidate) => candidate === scope);
  if (scope === "managed" && command.action === "update" && !command.marketplace)
    throw new Error(
      "Managed plugin payloads are controlled by your administrator and cannot be updated by Otherside. Ask your administrator to update the managed installation.",
    );
  if (editableScope === undefined) {
    if (command.marketplace)
      throw new Error(`Invalid scope '${scope}'. Use: user, project, or local`);
    if (command.action === "install" || command.action === "uninstall")
      throw new Error(`Invalid scope: ${scope}. Must be one of: user, project, local.`);
    throw new Error(
      `Invalid scope "${scope}". Valid scopes: user, project, local${command.action === "update" ? ", managed" : ""}`,
    );
  }
  return editableScope;
}
function emitOperation(
  command: PluginTerminalCommand,
  result: PluginOperationResult,
  target?: string,
): number {
  const { success, ...fields } = result;
  if (command.options.json)
    json({
      command: command.action,
      outcome: success ? "ok" : "failed",
      ...(target ? { plugin: target } : {}),
      ...(command.options.all ? { all: true } : {}),
      ...fields,
    });
  else if (success) out(`✔ ${result.message}`);
  else
    error(
      `✖ Failed to ${command.action}${target ? ` plugin "${target}"` : " plugins"}: ${result.message}`,
    );
  return success ? 0 : 1;
}
async function withCommandConsent(
  command: PluginTerminalCommand,
  operate: (accepted?: string) => PluginOperationResult | Promise<PluginOperationResult>,
): Promise<PluginOperationResult> {
  const accepted = textOption(command, "acceptCommand");
  const result = await operate(accepted);
  if (!result.shownCommand) return result;
  process.stderr.write(
    `Marketplace-declared command for ${clean(result.shownCommand.pluginId)}:\n  ${clean(result.shownCommand.command)}\n`,
  );
  if (accepted) return result;
  if (command.options.yes) return operate(result.shownCommand.sha256);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return result;
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question("Run this command now? [y/N] ");
    if (/^y(?:es)?$/i.test(answer.trim())) return operate(result.shownCommand.sha256);
    return { ...result, message: "Aborted.", failureCode: "command_source_declined" };
  } finally {
    prompt.close();
  }
}

function requiredTarget(command: PluginTerminalCommand): string {
  const target = command.positionals[0];
  if (!target)
    throw new Error(
      `Missing required argument '${command.action === "validate" ? "path" : "plugin"}'`,
    );
  return target;
}

function formatValidationEntry(entry: ValidationEntry): string[] {
  const lines: string[] = [];
  for (const [kind, issues] of [
    ["error", entry.errors],
    ["warning", entry.warnings],
  ] as const) {
    if (!issues.length) continue;
    lines.push(
      `${kind === "error" ? "✖" : "!"} Found ${issues.length} ${kind}${issues.length === 1 ? "" : "s"}:`,
      "",
      ...issues.map((issue) => `  ❯ ${issue.path}: ${issue.message}`),
      "",
    );
  }
  lines.push(...entry.notes.map((note) => `  ❯ ${note}`));
  return lines;
}
function validate(command: PluginTerminalCommand): number {
  try {
    const report = validatePluginTarget(requiredTarget(command), {
      strict: command.options.strict === true,
      profile: textOption(command, "profile"),
    });
    if (command.options.json) json(report, true);
    else {
      const lines = report.manifest
        ? [
            `Validating ${report.manifest.type} manifest: ${report.manifest.file}`,
            "",
            ...formatValidationEntry(report.manifest),
          ]
        : [`Validating components in: ${report.target}`, ""];
      for (const entry of report.contents)
        lines.push(`Validating ${entry.type}: ${entry.file}`, "", ...formatValidationEntry(entry));
      const entries = [...(report.manifest ? [report.manifest] : []), ...report.contents];
      if (report.directory) {
        lines.push(
          "Plugin directory checks:",
          "",
          ...report.directory.findings.map(
            (finding) =>
              `  ❯ ${finding.file}: ${finding.title ?? finding.code} (${finding.code}). ${finding.message}`,
          ),
          ...report.directory.notes,
          "",
        );
        if (report.directory.failure) lines.push(report.directory.failure);
      }
      const warnings = entries.some((entry) => entry.warnings.length > 0);
      lines.push(
        report.success
          ? `✔ Validation passed${warnings ? " with warnings" : ""}`
          : entries.every((entry) => !entry.errors.length) && warnings
            ? "✖ Validation failed (--strict treats warnings as errors)"
            : "✖ Validation failed",
      );
      out(lines.join("\n"));
    }
    return report.success ? 0 : 1;
  } catch (cause) {
    error(
      `✖ Unexpected error during validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return 2;
  }
}

async function marketplaceCommand(command: PluginTerminalCommand): Promise<number> {
  const target = command.positionals[0];
  const scope = scopeOption(command);
  if (command.action === "list") {
    const entries = listKnownMarketplaces();
    if (command.options.json)
      json(
        entries.map((entry) => ({
          name: entry.name,
          ...marketplaceSource(entry),
          installLocation: entry.installLocation,
        })),
        true,
      );
    else
      out(
        entries.length
          ? [
              "Configured marketplaces:",
              "",
              ...entries.flatMap((entry) => [
                `  ❯ ${entry.name}`,
                `    Source: ${entry.sourceType === "github" ? "GitHub" : entry.sourceType === "git" ? "Git" : entry.sourceType === "url" ? "URL" : "Directory"} (${entry.source})`,
                "",
              ]),
            ].join("\n")
          : "No marketplaces configured",
      );
    return 0;
  }
  if (command.action === "add") {
    if (!target) throw new Error("Missing required argument 'source'");
    const result = await addMarketplace(target, undefined, {
      scope: scope ?? "user",
      sparsePaths: listOption(command, "sparse"),
    });
    const message = result.ok
      ? `Successfully added marketplace: ${result.name} (declared in ${scope ?? "user"} settings)`
      : `Failed to add marketplace: ${result.error}`;
    if (command.options.json)
      json({
        command: "marketplace-add",
        outcome: result.ok ? "ok" : "failed",
        ...(result.name ? { name: result.name } : {}),
        message,
        ...(!result.ok ? { failureCode: "invalid_source" } : {}),
      });
    else if (result.ok) out(`✔ ${message}`);
    else error(`✖ ${message}`);
    return result.ok ? 0 : 1;
  }
  if (command.action === "remove") {
    if (!target) throw new Error("Missing required argument 'name'");
    const removed = removeKnownMarketplace(target, scope);
    const message = removed
      ? `Successfully removed marketplace: ${target}${scope ? ` (from ${scope} settings)` : ""}`
      : `Marketplace '${target}' not found`;
    if (command.options.json)
      json({
        command: "marketplace-remove",
        outcome: removed ? "ok" : "failed",
        name: target,
        ...(scope ? { scope } : {}),
        message,
        ...(!removed ? { failureCode: "op_failed" } : {}),
      });
    else if (removed) out(`✔ ${message}`);
    else error(`✖ Failed to remove marketplace: ${message}`);
    return removed ? 0 : 1;
  }
  if (command.action === "update") {
    const entries = listKnownMarketplaces().filter((entry) => !target || entry.name === target);
    if (!entries.length) {
      if (target)
        throw new Error(
          `Marketplace '${target}' not found. Available marketplaces: ${listKnownMarketplaces()
            .map((entry) => entry.name)
            .join(", ")}`,
        );
      if (command.options.json)
        json({
          command: "marketplace-update",
          outcome: "ok",
          message: "No marketplaces configured",
        });
      else out("No marketplaces configured");
      return 0;
    }
    const failed: string[] = [];
    for (const entry of entries) {
      const result = await refreshMarketplace(entry);
      if (!result.ok) failed.push(`${entry.name}: ${result.error}`);
    }
    const message = target
      ? failed.length
        ? `Failed to update marketplace(s): ${failed.join("; ")}`
        : `Successfully updated marketplace: ${target}`
      : failed.length
        ? `Failed to update ${failed.length} marketplace${failed.length === 1 ? "" : "s"}: ${failed.join("; ")}`
        : `Successfully updated ${entries.length} marketplace${entries.length === 1 ? "" : "s"}`;
    if (command.options.json)
      json({
        command: "marketplace-update",
        outcome: failed.length ? "failed" : "ok",
        ...(target ? { name: target } : {}),
        message,
      });
    else if (failed.length) error(`✖ ${message}`);
    else out(`✔ ${message}`);
    return failed.length ? 1 : 0;
  }
  throw new Error(`Unknown marketplace command: ${command.action}`);
}

async function pluginCommand(command: PluginTerminalCommand): Promise<number> {
  if (command.action === "validate") return validate(command);
  if (command.action === "init") {
    const result = scaffoldPlugin(requiredTarget(command), {
      description: textOption(command, "description"),
      author: textOption(command, "author"),
      authorEmail: textOption(command, "authorEmail"),
      with: listOption(command, "with"),
      force: command.options.force === true,
    });
    out(`${result.success ? "✔" : "✖"} ${result.message}`);
    return result.success ? 0 : 1;
  }
  if (command.action === "list") {
    const rows = installedPluginRows();
    if (command.options.json)
      json(
        command.options.available ? { installed: rows, available: availablePluginRows() } : rows,
        true,
      );
    else
      out(
        rows.length
          ? [
              "Installed plugins:",
              "",
              ...rows.flatMap((row) => [
                `  ❯ ${row.id}`,
                `    Version: ${row.version}`,
                `    Scope: ${row.scope}`,
                `    Status: ${row.errors ? "✖ failed to load" : row.enabled ? "✔ enabled" : "✖ disabled"}`,
                ...(row.errors?.map((message) => `    Error: ${message}`) ?? []),
                "",
              ]),
            ].join("\n")
          : "No plugins installed. Use `otherside plugin install` to install a plugin.",
      );
    return 0;
  }
  if (command.action === "disable") {
    if (command.options.all && command.positionals[0])
      throw new Error("Cannot use --all with a specific plugin");
    if (!command.options.all && !command.positionals[0])
      throw new Error("Please specify a plugin name or use --all to disable all plugins");
    if (command.options.all && command.options.scope)
      throw new Error("Cannot use --scope with --all");
    if (command.options.all) return emitOperation(command, await disableAllPlugins());
  }
  const target = requiredTarget(command);
  const scope = scopeOption(
    command,
    command.action === "install" || command.action === "uninstall" ? "user" : undefined,
  );
  if (command.options.yes && command.options.acceptCommand)
    throw new Error("--accept-command cannot be used with --yes");
  if (command.action === "install") {
    const source = textOption(command, "marketplace");
    let installTarget = target;
    if (source) {
      if (target.includes("@")) throw new Error("--marketplace requires a bare plugin name");
      const result = await addMarketplace(source);
      if (!result.ok)
        return emitOperation(
          command,
          {
            success: false,
            failureCode: "op_failed",
            scope,
            message: result.error ?? "Failed to add marketplace",
          },
          target,
        );
      installTarget = `${target}@${result.name}`;
    }
    if (target.endsWith("@npm"))
      return emitOperation(
        command,
        await installFromNpm(target, scope!, {
          registry: textOption(command, "registry"),
          config: listOption(command, "config"),
        }),
        target,
      );
    if (command.options.registry)
      throw new Error("--registry can only be used with a <package>@npm install");
    return emitOperation(
      command,
      await withCommandConsent(command, (accepted) =>
        installFromMarketplace(installTarget, scope!, listOption(command, "config"), accepted),
      ),
      target,
    );
  }
  if (command.action === "uninstall") {
    if (command.options.json && command.options.prune)
      throw new Error("--json cannot be used with --prune");
    if (command.options.prune) {
      if (!command.options.yes && (!process.stdin.isTTY || !process.stdout.isTTY))
        throw new Error("--prune requires --yes in non-interactive contexts");
      const plan = planDependencyPrune(target, scope!);
      out(
        `Uninstall ${plan.target.identity} (scope: ${scope})${plan.orphaned.length ? ` and prune ${plan.orphaned.length} orphaned auto-installed dependencies:\n${plan.orphaned.map((entry) => `  ${entry.identity}`).join("\n")}` : "; no orphaned auto-installed dependencies found."}`,
      );
      if (!command.options.yes) {
        const prompt = createInterface({ input: process.stdin, output: process.stderr });
        try {
          if (!/^y(?:es)?$/i.test((await prompt.question("Continue? [y/N] ")).trim())) {
            out("Aborted.");
            return 1;
          }
        } finally {
          prompt.close();
        }
      }
      return emitOperation(
        command,
        await uninstallAndPrune(plan, command.options.keepData === true),
        target,
      );
    }
    const result = await uninstallAtScope(target, scope!, command.options.keepData === true);
    return emitOperation(command, result, target);
  }
  if (command.action === "enable" || command.action === "disable")
    return emitOperation(
      command,
      await changePluginEnabled(target, command.action === "enable", scope),
      target,
    );
  if (command.action === "update")
    return emitOperation(
      command,
      await withCommandConsent(command, (accepted) => updateAtScope(target, scope, accepted)),
      target,
    );
  throw new Error(`Unknown plugin command: ${command.action}`);
}

export async function runPluginCommand(command: PluginTerminalCommand): Promise<number> {
  try {
    return command.marketplace ? await marketplaceCommand(command) : await pluginCommand(command);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (command.options.json && !["init", "validate", "list"].includes(command.action)) {
      json({
        command: command.marketplace ? `marketplace-${command.action}` : command.action,
        outcome: "failed",
        ...(!command.marketplace && command.positionals[0]
          ? { plugin: command.positionals[0] }
          : {}),
        ...(textOption(command, "scope") ? { scope: textOption(command, "scope") } : {}),
        message,
        failureCode: "op_failed",
      });
      return 1;
    }
    return error(message);
  }
}
