import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  loadInlineRead,
  outputShowsRead,
  parseEmbeddedReadCommands,
} from "../inline-read-prefetch.ts";

describe("parseEmbeddedReadCommands", () => {
  it("extracts line windows from sed, head, and tail commands", () => {
    expect(parseEmbeddedReadCommands("sed -n '4,7p' notes.txt")).toEqual([
      {
        filePath: "notes.txt",
        selection: { kind: "range", firstLine: 4, lastLine: 7 },
      },
    ]);
    expect(parseEmbeddedReadCommands("sed --quiet '3p' notes.txt")).toEqual([
      {
        filePath: "notes.txt",
        selection: { kind: "range", firstLine: 3, lastLine: 3 },
      },
    ]);
    expect(parseEmbeddedReadCommands("head notes.txt")).toEqual([
      {
        filePath: "notes.txt",
        selection: { kind: "range", firstLine: 1, lastLine: 10 },
      },
    ]);
    expect(parseEmbeddedReadCommands("head --lines=6 notes.txt")).toEqual([
      {
        filePath: "notes.txt",
        selection: { kind: "range", firstLine: 1, lastLine: 6 },
      },
    ]);
    expect(parseEmbeddedReadCommands("tail -4 notes.txt")).toEqual([
      { filePath: "notes.txt", selection: { kind: "tail", count: 4 } },
    ]);
  });

  it("marks search reads as conditional on a successful command", () => {
    expect(parseEmbeddedReadCommands("grep -A 2 needle notes.txt")).toEqual([
      { filePath: "notes.txt", onlyOnSuccess: true, notInContext: true },
    ]);
    expect(parseEmbeddedReadCommands("rg --context=2 needle notes.txt")).toEqual([
      { filePath: "notes.txt", onlyOnSuccess: true, notInContext: true },
    ]);
  });

  it("marks viewers that print line numbers", () => {
    expect(parseEmbeddedReadCommands("cat -n notes.txt")).toEqual([
      { filePath: "notes.txt", numbered: true },
    ]);
    expect(parseEmbeddedReadCommands("nl notes.txt")).toEqual([
      { filePath: "notes.txt", numbered: true },
    ]);
    expect(parseEmbeddedReadCommands("cat notes.txt")).toEqual([{ filePath: "notes.txt" }]);
  });

  it("reads each command of a list split by newlines or a lone ampersand", () => {
    expect(parseEmbeddedReadCommands("cat a.txt\ncat b.txt")).toEqual([
      { filePath: "a.txt" },
      { filePath: "b.txt" },
    ]);
    expect(parseEmbeddedReadCommands("cat a.txt & cat b.txt")).toEqual([
      { filePath: "a.txt" },
      { filePath: "b.txt" },
    ]);
    expect(parseEmbeddedReadCommands("cat a.txt &")).toEqual([{ filePath: "a.txt" }]);
  });

  it("ignores a trailing comment", () => {
    expect(parseEmbeddedReadCommands("cat notes.txt # look at the notes")).toEqual([
      { filePath: "notes.txt" },
    ]);
    expect(parseEmbeddedReadCommands("cat 'a #b.txt'")).toEqual([{ filePath: "a #b.txt" }]);
  });

  it("reads nothing from a list holding any other command", () => {
    const rejected = ["cd src && cat notes.txt", "cat notes.txt; ls", "cat a.txt\nmake"];
    for (const command of rejected) expect(parseEmbeddedReadCommands(command)).toEqual([]);
  });

  it("rejects writes, streams, globs, and ambiguous line limits", () => {
    const rejected = [
      "cat notes.txt > copy.txt",
      "cat notes.txt | head -2",
      "grep needle '*.txt'",
      "head -n 0 notes.txt",
      "head -n nope notes.txt",
      "sed -i -n '3p' notes.txt",
    ];
    for (const command of rejected) expect(parseEmbeddedReadCommands(command)).toEqual([]);
  });
});

describe("loadInlineRead", () => {
  it("loads complete files and selected line windows", async () => {
    const directory = mkdtempSync(join(tmpdir(), "otherside-inline-read-"));
    const filePath = join(directory, "notes.txt");
    writeFileSync(filePath, "alpha\nbeta\ngamma\ndelta\n");

    try {
      await expect(loadInlineRead(filePath, { filePath }, undefined)).resolves.toEqual({
        content: "alpha\nbeta\ngamma\ndelta\n",
      });
      await expect(
        loadInlineRead(
          filePath,
          { filePath, selection: { kind: "range", firstLine: 2, lastLine: 3 } },
          undefined,
        ),
      ).resolves.toEqual({ content: "beta\ngamma", startLine: 2, limit: 2 });
      await expect(
        loadInlineRead(filePath, { filePath, selection: { kind: "tail", count: 2 } }, undefined),
      ).resolves.toEqual({
        content: "gamma\ndelta",
        startLine: 3,
        limit: 2,
      });
    } finally {
      removeScratch(directory);
    }
  });

  it("returns null for a blank stretch of a file that has text", async () => {
    const directory = mkdtempSync(join(tmpdir(), "otherside-inline-read-"));
    const filePath = join(directory, "gaps.txt");
    writeFileSync(filePath, "alpha\n\n\nbeta\n");

    try {
      await expect(
        loadInlineRead(
          filePath,
          { filePath, selection: { kind: "range", firstLine: 2, lastLine: 3 } },
          undefined,
        ),
      ).resolves.toBeNull();
    } finally {
      removeScratch(directory);
    }
  });

  it("returns null for a directory", async () => {
    await expect(loadInlineRead(tmpdir(), { filePath: tmpdir() }, undefined)).resolves.toBeNull();
  });

  it("returns null when a read cannot be prefetched", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      loadInlineRead(join(tmpdir(), "missing-inline-read.txt"), { filePath: "unused" }, undefined),
    ).resolves.toBeNull();
    await expect(
      loadInlineRead(import.meta.path, { filePath: "unused" }, controller.signal),
    ).resolves.toBeNull();
  });
});

describe("outputShowsRead", () => {
  it("finds the view's text in the printed output", () => {
    expect(outputShowsRead("beta\ngamma\n", "beta\ngamma", false)).toBe(true);
  });

  it("ignores line-ending and blank-edge differences", () => {
    expect(outputShowsRead("beta\r\ngamma\r\n", "\nbeta\ngamma\n\n", false)).toBe(true);
  });

  it("refuses output that does not carry the view's text", () => {
    expect(outputShowsRead("something else\n", "beta\ngamma", false)).toBe(false);
  });

  it("looks past line numbers only for a viewer that prints them", () => {
    const printed = "     1\tbeta\n     2\tgamma\n";
    expect(outputShowsRead(printed, "beta\ngamma", true)).toBe(true);
    expect(outputShowsRead(printed, "beta\ngamma", false)).toBe(false);
  });
});
