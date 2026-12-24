import { resolve } from "node:path";
import { installNativeHelper } from "@/kernel/std/fs/native-helper.ts";
import { nativeHelpersRoot } from "@/kernel/std/fs/paths.ts";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import type { AudioChild } from "./supervisor.ts";

// Windows runs only a file whose name says it is an executable.
const HELPER_NAME = process.platform === "win32" ? "audio-process.exe" : "audio-process";

/** Why this build cannot reach the microphone or speaker at all. */
export const AUDIO_PROCESS_MISSING = "This build does not include the audio process.";

let embedded: Promise<Uint8Array | null> | null = null;

/**
 * The audio process the compiled cli carries (built by scripts/build-native-audio.ts), or null in
 * a build without it. Read once.
 */
export function embeddedAudioProcess(): Promise<Uint8Array | null> {
  embedded ??= (async () => {
    try {
      const { default: path } = await import("../native/audio-process.bin", {
        with: { type: "file" },
      });
      const bytes = await Bun.file(path).bytes();
      return bytes.length > 0 ? bytes : null;
    } catch {
      return null;
    }
  })();
  return embedded;
}

/**
 * Installs the embedded audio process and starts it as a process group the runtime owns, so the
 * session's end, the shutdown sweep and a later start after a crash all stop it.
 */
export async function launchAudioProcess(): Promise<AudioChild> {
  const bytes = await embeddedAudioProcess();
  if (bytes === null) throw new Error(AUDIO_PROCESS_MISSING);
  const executable = await installNativeHelper(HELPER_NAME, bytes, resolve(nativeHelpersRoot()));
  return spawnOwnedProcess(
    [executable],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    { kind: "service", command: HELPER_NAME },
  );
}
