import { spawnOwnedShell } from "@/kernel/std/proc/process-groups/spawn.ts";

// Run inside a sandbox, where the setuid process lister cannot start: an owned shell must still run.
const child = spawnOwnedShell("echo owned-shell-ran", (script) => ["/bin/sh", "-c", script], {
  stdin: "ignore",
  stdout: "pipe",
  stderr: "inherit",
});
process.stdout.write(await new Response(child.stdout).text());
process.exit(await child.exited);
