import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installNativeHelper } from "@/kernel/std/fs/native-helper.ts";
import type { WindowCommand } from "../protocol.ts";

export const observe = { action: "observe", scope: "screen" } satisfies WindowCommand;
export const identity = { display: 456, frame: "a".repeat(64) };
export const mutation: WindowCommand = {
  ...observe,
  ...identity,
  action: "key",
  key: "tab",
};

export async function helperFixture(onMutation = `printf '%s\\n' '{"acted":true}'`) {
  const root = await mkdtemp(join(tmpdir(), "window-channel-"));
  const bytes = Buffer.from(`#!/bin/sh
set -eu
[ "$#" = 0 ] || exit 1
cd "$(dirname "$0")/.."
export HOME="$PWD"
printf '%s\\n' "$$" >> starts
while IFS= read -r line; do
  printf '%s\\n' "$line" >> commands
  case "$line" in
    *'"action":"observe"'*)
      printf '{"app":{"name":"Editor","pid":123,"bundleId":""},"display":${identity.display},"frame":"${identity.frame}",'
      printf '"width":1,"height":1,"jpeg":"/9j/2Q==","elements":"%s"}\\n' "$$"
      ;;
    *) ${onMutation} ;;
  esac
done
printf '%s\\n' "$$" >> eof
`);
  function lines(name: string): string[] {
    const path = join(root, name);
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
  }
  return {
    root,
    install: () => installNativeHelper("computer-use", bytes, root),
    starts: () => lines("starts").map(Number),
    commands: () => lines("commands").map((line): unknown => JSON.parse(line)),
    eof: () => lines("eof").map(Number),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

export async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the fixture.");
    await Bun.sleep(5);
  }
}

export function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}
