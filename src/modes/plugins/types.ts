export interface PluginTerminalCommand {
  action: string;
  marketplace: boolean;
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
}
