import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

// The stdio fixture server that also records each start, one line per process, in the file it is
// given. With `hold-tools` after the file, it never answers `tools/list`; with `slow-<ms>`, it
// starts answering only after that long.
const [marker, mode] = process.argv.slice(2);
if (marker) appendFileSync(marker, `${process.pid}\n`);
if (mode === "hold-tools") {
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line) as { id?: unknown; method?: string };
    if (frame.method !== "initialize") continue;
    const result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
    };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
  }
} else {
  const slowMs = mode?.startsWith("slow-") ? Number(mode.slice("slow-".length)) : 0;
  if (slowMs > 0) await Bun.sleep(slowMs);
  await import("./mcp-fixture.ts");
}
