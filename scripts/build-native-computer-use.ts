import { mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

if (process.platform !== "darwin") {
  console.log("Computer Use helper: not needed outside macOS");
  process.exit(0);
}

const arch = process.argv[2] ?? process.arch;
if (arch !== "arm64" && arch !== "x64") {
  console.error("Computer Use helper: expected architecture arm64 or x64");
  process.exit(1);
}
const cpu = arch === "arm64" ? "arm64" : "x86_64";
// The oldest macOS the helper runs on, whatever the machine that builds it runs.
const target = `${cpu}-apple-macosx14.0`;
const root = join(import.meta.dir, "..");
const source = join(root, "native", "computer-use");
const destination = join(root, "src", "platform", "computer-use", "native", "computer-use.bin");

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) process.exit(result.exitCode);
}

const swiftFiles = readdirSync(source, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
  .map((entry) => join(source, entry.name))
  .sort();
if (!swiftFiles.length) throw new Error("No Swift sources in native/computer-use");

mkdirSync(dirname(destination), { recursive: true });
run([
  "swiftc",
  "-parse-as-library",
  "-O",
  "-swift-version",
  "5",
  "-target",
  target,
  "-module-name",
  "ComputerUse",
  ...swiftFiles,
  "-o",
  destination,
]);
run(["codesign", "--force", "--sign", "-", destination]);
