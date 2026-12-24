// Reflect metadata must exist before the media dependency graph is loaded.
import "reflect-metadata";
import "@/devtools/bootstrap.ts";

export async function main(): Promise<void> {
  if (Bun.argv[2] === "acp") {
    const { runAcpEntrypoint } = await import("@/modes/acp/index.ts");
    await runAcpEntrypoint();
    return;
  }
  const { runCliEntrypoint } = await import("@/boot/entrypoint.ts");
  await runCliEntrypoint();
}

if (import.meta.main) {
  main().catch(async (error: unknown) => {
    process.stderr.write(`fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    const { requestProcessExit } = await import("@/kernel/std/proc/process-shutdown.ts");
    await requestProcessExit(1);
  });
}
