import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Builds native/audio-capture: the Opus addon the cli loads in-process
// (src/engine/voice/native/audio-capture.node) and the audio process the compiled cli embeds and
// starts as a child for every device call (src/engine/voice/native/audio-process.bin).
// Optional argument: the Rust target triple; the host otherwise.

const root = join(import.meta.dir, "..");
const crate = join(root, "native", "audio-capture");
const target = process.argv[2]?.trim();
const command = [
  "cargo",
  "build",
  "--manifest-path",
  join(crate, "Cargo.toml"),
  "--release",
  "--locked",
];
if (target) command.push("--target", target);
const result = Bun.spawnSync(command, { cwd: root, stdout: "inherit", stderr: "inherit" });
if (result.exitCode !== 0) process.exit(result.exitCode);

const platform = target?.includes("windows")
  ? "windows"
  : target?.includes("linux")
    ? "linux"
    : target?.includes("apple")
      ? "darwin"
      : process.platform === "win32"
        ? "windows"
        : process.platform;
const addonFile =
  platform === "windows"
    ? "otherside_audio_capture.dll"
    : platform === "linux"
      ? "libotherside_audio_capture.so"
      : "libotherside_audio_capture.dylib";
const processFile = platform === "windows" ? "audio-process.exe" : "audio-process";
const built = join(crate, "target", ...(target ? [target] : []), "release");
const destination = join(root, "src", "engine", "voice", "native");
mkdirSync(destination, { recursive: true });
copyFileSync(join(built, addonFile), join(destination, "audio-capture.node"));
const helper = join(destination, "audio-process.bin");
copyFileSync(join(built, processFile), helper);

if (platform === "darwin") {
  // The audio process opens the microphone: its signature carries the audio-input entitlement,
  // and its embedded Info.plist the usage string macOS shows when it asks.
  const sign = Bun.spawnSync(
    [
      "codesign",
      "--force",
      "--sign",
      "-",
      "--identifier",
      "com.otherside.audio-process",
      "--entitlements",
      join(crate, "audio-process.entitlements"),
      helper,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (sign.exitCode !== 0) process.exit(sign.exitCode);
}
