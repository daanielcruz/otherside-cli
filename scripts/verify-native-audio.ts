import { hasFunctions, loadAudioAddon } from "@/engine/voice/addon.ts";
import { embeddedAudioProcess } from "@/engine/voice/audio-process/launch.ts";
import { CODEC_EXPORTS, codecFrom } from "@/engine/voice/conversation/component.ts";
import { OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE } from "@/engine/voice/conversation/format.ts";

// Checks the built audio without opening any device: the addon's codec exports and one Opus frame
// through its encoder and decoder, and the audio process the cli embeds for every device call.
const addon = loadAudioAddon();
const missing = CODEC_EXPORTS.filter((name) => !hasFunctions(addon, [name]));
if (missing.length > 0) {
  console.error(`Missing audio exports: ${missing.join(", ")}`);
  process.exit(1);
}
const codec = codecFrom(addon);
if (!codec) {
  console.error("The audio addon does not provide the Opus codec");
  process.exit(1);
}
const frame = Float32Array.from(
  { length: OPUS_FRAME_SAMPLES },
  (_, index) => 0.5 * Math.sin((2 * Math.PI * 440 * index) / OPUS_SAMPLE_RATE),
);
const packet = codec.createOpusEncoder().encode(frame);
const decoded = codec.createOpusDecoder().decode(packet);
if (packet.byteLength === 0 || decoded.length !== OPUS_FRAME_SAMPLES) {
  console.error(`Opus round trip failed: ${packet.byteLength} bytes, ${decoded.length} samples`);
  process.exit(1);
}
if ((await embeddedAudioProcess()) === null) {
  console.error("The audio process is not built (src/engine/voice/native/audio-process.bin)");
  process.exit(1);
}
console.log("Audio addon and audio process verified");
