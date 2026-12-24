import { describe, expect, it } from "bun:test";
import {
  commandForkPrompt,
  commandInvocationHeader,
  localCommandEcho,
  readCommandInvocation,
  readLocalCommandEcho,
  slashCommandLine,
  withSlashCommandLine,
} from "@/engine/session/command-invocation.ts";
import { stripCommandMarkup } from "@/engine/session/index.ts";

const WITH_ARGS = { name: "dream", args: "keep short and updated, remova useless and outdated" };
const NO_ARGS = { name: "dream", args: "" };
const PLUGIN = { name: "toolkit:ship", args: "the release branch" };

describe("command invocation envelope", () => {
  it("writes the line the user typed", () => {
    expect(slashCommandLine(WITH_ARGS)).toBe(
      "/dream keep short and updated, remova useless and outdated",
    );
    expect(slashCommandLine(NO_ARGS)).toBe("/dream");
    expect(slashCommandLine({ name: "/effort", args: "high" })).toBe("/effort high");
  });

  for (const invocation of [WITH_ARGS, NO_ARGS, PLUGIN]) {
    const line = slashCommandLine(invocation);

    it(`reads a command agent's opening message back as ${line}`, () => {
      const prompt = commandForkPrompt(invocation);
      expect(prompt).not.toEndWith("\n");
      expect(readCommandInvocation(prompt)).toEqual(invocation);
    });

    it(`reads a local command's echo back as ${line}`, () => {
      const echo = localCommandEcho(invocation);
      expect(readLocalCommandEcho(echo)).toEqual(invocation);
      expect(readCommandInvocation(echo)).toEqual(invocation);
      expect(stripCommandMarkup(echo)).toBe(line);
    });
  }

  it("reads loaded instructions back as their command, the instructions left to the model", () => {
    for (const invocation of [WITH_ARGS, PLUGIN]) {
      const loaded = `${commandInvocationHeader(invocation)}Consolidate memories.\n\n## Steps`;
      expect(readCommandInvocation(loaded)).toEqual(invocation);
    }
  });

  it("keeps the bytes loaded instructions and local commands have always carried", () => {
    expect(commandInvocationHeader(WITH_ARGS)).toBe(
      `<command-name>dream</command-name>\n<command-args>${WITH_ARGS.args}</command-args>\n`,
    );
    expect(commandInvocationHeader(NO_ARGS)).toBe("<command-name>dream</command-name>\n");
    expect(localCommandEcho({ name: "effort", args: "medium" })).toBe(
      "<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args>medium</command-args>",
    );
  });

  it("asks a command agent with no arguments for a plain run", () => {
    expect(commandForkPrompt(NO_ARGS)).toBe(
      "<command-name>dream</command-name>\nRun the dream skill.",
    );
  });

  it("reads a command agent's opening message written before arguments had their own tag", () => {
    expect(readCommandInvocation(`<command-name>dream</command-name>\n${WITH_ARGS.args}`)).toEqual(
      WITH_ARGS,
    );
    expect(
      readCommandInvocation("<command-name>dream</command-name>\nRun the dream skill."),
    ).toEqual(NO_ARGS);
  });

  it("reads an imported session's invocation, whose message comes first", () => {
    const imported =
      "<command-message>dream</command-message>\n<command-name>/dream</command-name>\n<command-args>the last week</command-args>";
    expect(readCommandInvocation(imported)).toEqual({ name: "dream", args: "the last week" });
    expect(stripCommandMarkup(imported)).toBe("/dream the last week");
  });

  it("leaves ordinary text alone", () => {
    expect(readCommandInvocation("please run the dream skill")).toBeNull();
    expect(readCommandInvocation("see <command-name>dream</command-name>")).toBeNull();
    expect(readCommandInvocation("<command-name>two words</command-name>")).toBeNull();
    expect(withSlashCommandLine("no tags here")).toBe("no tags here");
  });

  it("refuses an echo that is not a local command's", () => {
    expect(readLocalCommandEcho(commandForkPrompt(WITH_ARGS))).toBeNull();
    expect(readLocalCommandEcho(`${localCommandEcho(WITH_ARGS)}\ntrailing`)).toBeNull();
    expect(
      readLocalCommandEcho(
        "<command-name>/effort</command-name>\n<command-message>model</command-message>\n<command-args>high</command-args>",
      ),
    ).toBeNull();
  });
});
