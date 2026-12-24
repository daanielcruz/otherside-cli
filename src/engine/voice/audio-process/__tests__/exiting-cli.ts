// A cli that opens a conversation's devices in a fake audio process that ignores its stdin
// closing, prints the process's pid, and exits without closing anything.
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { AudioProcess } from "../supervisor.ts";
import { openVoiceIo } from "../voice-io.ts";

const fake = process.argv[2] ?? "";
let pid = 0;
const audio = new AudioProcess(async () => {
  const child = spawnOwnedProcess(
    [process.execPath, fake, "answers", "keeps-running"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    { kind: "service" },
  );
  pid = child.pid;
  return child;
});
await openVoiceIo(
  audio,
  { echoCancellation: true, queueLimitMilliseconds: 1_000 },
  { onInput: () => {}, onDeviceFallback: () => {}, onError: () => {}, onLost: () => {} },
);
process.stdout.write(`${pid}\n`);
process.exit(0);
