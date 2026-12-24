import type { SlashCommand } from "@/commands/catalog.ts";
import { lookup } from "@/commands/dispatch.ts";
import type { SlashResult } from "@/commands/types.ts";
import { exitBackgroundItems } from "@/ui/panels/exit/items.ts";

function opensPanelWith(command: SlashCommand, args: string): boolean {
  if (command.panel === "always") return true;
  if (command.panel !== "bare") return false;
  const first = args.split(/\s+/)[0]?.toLowerCase() ?? "";
  return first === "" || (command.panelSubcommands?.includes(first) ?? false);
}

/** The command `text` runs when, with its arguments, it opens a panel only the terminal can show. */
export function terminalPanelCommand(text: string): SlashCommand | null {
  const tail = text.trim().slice(1).trim();
  const name = tail.split(/\s+/)[0] ?? "";
  const command = name === "" ? undefined : lookup(name);
  // /exit asks on this screen first while leaving would stop background work.
  if (command?.name === "exit") return exitBackgroundItems("command").length > 0 ? command : null;
  if (!command?.panel) return null;
  return opensPanelWith(command, tail.slice(name.length).trim()) ? command : null;
}

export function pairedDevicePanelRefusal(command: SlashCommand): SlashResult {
  return {
    kind: "refused",
    command,
    feedback:
      command.name === "computer-use"
        ? "/computer-use is available only in the local macOS terminal."
        : `/${command.name} opens a panel on the computer; it can't be opened from the phone`,
  };
}
