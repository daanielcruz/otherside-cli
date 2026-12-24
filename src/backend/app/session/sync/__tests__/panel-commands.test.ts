import { describe, expect, it } from "bun:test";
import { compilePanelCommands } from "@/backend/app/session/sync/rails/snapshot.ts";

describe("panel commands sent to the app", () => {
  const byName = new Map(compilePanelCommands().map((command) => [command.name, command]));

  it("marks a command that opens a panel whatever its arguments", () => {
    expect(byName.get("config")).toEqual({ name: "config", opens: "always" });
    expect(byName.get("rewind")).toEqual({
      name: "rewind",
      aliases: ["checkpoint"],
      opens: "always",
    });
  });

  it("marks a command that opens one only bare, with the subcommands that also open it", () => {
    expect(byName.get("model")).toEqual({ name: "model", opens: "bare" });
    expect(byName.get("plugins")).toEqual({
      name: "plugins",
      aliases: ["plugin"],
      opens: "bare",
      subcommands: ["install", "update", "enable", "disable", "uninstall", "remove"],
    });
  });

  it("leaves out a command that never opens one", () => {
    expect(byName.has("btw")).toBe(false);
    expect(byName.has("logout")).toBe(false);
    expect(byName.has("compact")).toBe(false);
  });
});
