import { launchAudioProcess } from "./launch.ts";
import { AudioProcess } from "./supervisor.ts";

let shared: AudioProcess | null = null;

/**
 * The cli's one audio process: started on the first request, ended when it hangs, fails or stays
 * idle, and started again on the next request. Every device the cli uses goes through it.
 */
export function sharedAudioProcess(): AudioProcess {
  shared ??= new AudioProcess(launchAudioProcess);
  return shared;
}
