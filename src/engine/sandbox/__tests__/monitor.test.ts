import { afterEach, describe, expect, test } from "bun:test";
import {
  __clearViolationsForTests,
  handleStreamLine,
  takeViolationsForLogTag,
} from "../monitor.ts";

const LOG_TAG = "CMD64_cHdk_END__abc123_SBX";

function denied(details: string): string[] {
  handleStreamLine(
    `2026-01-01 00:00:00.000 E  kernel[0:1] (Sandbox) Sandbox: ${details}\n${LOG_TAG}`,
  );
  return takeViolationsForLogTag(LOG_TAG).map((violation) => violation.line);
}

describe("denied operations reported to the model", () => {
  afterEach(__clearViolationsForTests);

  test("the disk space a shell asks for as it starts is left out", () => {
    expect(denied("zsh(81785) deny(1) system-info vfs.disk-space")).toEqual([]);
    expect(denied("bash(42) deny(1) system-info vfs.disk-space")).toEqual([]);
  });

  test("the same refusal to a command, and any other to the shell, is reported", () => {
    const command = "df(81790) deny(1) system-info vfs.disk-space";
    const write = "zsh(81785) deny(1) file-write-create /private/etc/placeholder";
    expect(denied(command)).toEqual([command]);
    expect(denied(write)).toEqual([write]);
  });
});
