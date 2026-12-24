import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { runLogout } from "@/engine/contract/login.ts";
import { AGENT_STORE_LABEL } from "@/engine/import/source.ts";
import { type CliMode, terminalCommandHelp } from "@/modes/args.ts";

/**
 * Runs the modes that answer on the terminal and leave (version, help, logout,
 * statusline) or reject the launch outright (error, piped). Returns false when
 * the mode carries a real session (interactive/print) for the caller to boot.
 */
export async function maybeRunTerminalMode(mode: CliMode): Promise<boolean> {
  if (mode.kind === "error") {
    process.stderr.write(`${mode.message}\n`);
    process.exit(mode.code);
  }
  if (mode.kind === "version") {
    process.stdout.write(`otherside ${OTHERSIDE_VERSION}\n`);
    return true;
  }
  if (mode.kind === "mcp" || mode.kind === "plugin") {
    const code =
      mode.kind === "mcp"
        ? await (await import("@/modes/mcp/index.ts")).runMcpCommand(mode.command)
        : await (await import("@/modes/plugins/index.ts")).runPluginCommand(mode.command);
    process.exitCode = code;
    return true;
  }
  if (mode.kind === "import") {
    if (mode.command === null) {
      const { IMPORT_HELP } = await import("@/modes/import/command.ts");
      process.stdout.write(IMPORT_HELP);
      return true;
    }
    const { runImportCommand } = await import("@/modes/import/index.ts");
    process.exitCode = await runImportCommand(mode.command);
    return true;
  }
  if (mode.kind === "help") {
    if (mode.topic) {
      process.stdout.write(terminalCommandHelp(mode.topic));
      return true;
    }
    process.stdout.write(
      [
        `otherside ${OTHERSIDE_VERSION} — multi-provider coding agent`,
        "",
        "usage:",
        "  otherside              interactive TUI",
        "  otherside --yolo       skip permission prompts",
        "  otherside --permission-mode <default|accept-edits|plan|yolo>",
        "  otherside --resume <id> resume a saved session",
        "  otherside -c | --continue resume the most recent session for the current cwd",
        "  otherside --provider antigravity --model gemini-4-carbon",
        "  otherside -w | --worktree [name]  Create a new git worktree for this session (name, #<pr>, or a PR URL)",
        "  otherside --worktree [name] --tmux  also create a companion tmux session in the worktree",
        "  otherside logout --provider antigravity",
        "  otherside mcp <command>                 configure and manage MCP servers",
        "  otherside plugin <command>              manage plugins (alias: plugins)",
        "  otherside plugin marketplace <command>  manage plugin marketplaces",
        `  otherside import <command>              bring sessions in from ${AGENT_STORE_LABEL}, project by project`,
        "  otherside <command> --help               display command-specific help",
        "  otherside -p | --print <prompt>                 run in non-interactive print mode (useful for scripts/pipes)",
        "  otherside -p <prompt> --output-format <format>  output format: text (default), json, or stream-json",
        "  otherside -p <prompt> --include-partial-messages include partial message chunks (requires stream-json format)",
        "  otherside -p <prompt> --max-turns <number>      limit maximum execution turns",
        "  otherside -p <prompt> --max-budget-usd <usd>    limit maximum USD budget for API calls",
        "  otherside -p <prompt> --json-schema <schema>    validate structured output via JSON schema",
        "  otherside --version",
        "",
      ].join("\n"),
    );
    return true;
  }
  if (mode.kind === "logout") {
    const lines = await runLogout(mode.provider);
    process.stdout.write(`${lines.join("\n")}\n`);
    return true;
  }
  if (mode.kind === "statusline") {
    const { runStatuslineMode } = await import("@/modes/statusline/index.ts");
    await runStatuslineMode();
    return true;
  }
  if (mode.kind === "piped") {
    process.stdout.write(`piped mode — Phase 12\n`);
    process.exit(1);
  }
  return false;
}
