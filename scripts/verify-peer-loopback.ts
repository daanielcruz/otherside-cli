import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Builds the conversation peer loopback into a single-file binary and runs it: the WebRTC
// stack has to work compiled, not only under `bun test`.
const root = join(import.meta.dir, "..");
const entry = join(root, "src/engine/voice/conversation/__tests__/peer-loopback.ts");
const binaryName = process.platform === "win32" ? "peer-loopback.exe" : "peer-loopback";
const binary = join(root, "dist", binaryName);
const target = process.argv[2]?.trim();

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) process.exit(result.exitCode ?? 1);
}

mkdirSync(join(root, "dist"), { recursive: true });
run([
  "bun",
  "build",
  "--compile",
  ...(target ? [`--target=${target}`] : []),
  "--define",
  'process.env.NODE_ENV="production"',
  `--outfile=${binary}`,
  entry,
]);
if (process.platform === "darwin") {
  Bun.spawnSync(["codesign", "--remove-signature", binary]);
  run(["codesign", "-s", "-", binary]);
}
console.log(`peer loopback binary: ${statSync(binary).size} bytes`);
run([binary]);
