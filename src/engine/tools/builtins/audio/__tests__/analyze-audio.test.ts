import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioAnalysisInput } from "@/engine/contract/audio-analysis.ts";
import {
  getProviderConfig,
  registerProviderConfig,
  unregisterProviderConfig,
} from "@/engine/contract/registry.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { AnalyzeAudio } from "@/engine/tools/builtins/audio/analyze-audio.ts";
import { loadAudio } from "@/engine/tools/builtins/audio/load-audio.ts";
import {
  AUDIO_HEADER_BYTES,
  FRAME_PAIR_BYTES,
  sniffAudioMediaType,
} from "@/engine/tools/builtins/audio/media-type.ts";
import type { RegularFile } from "@/kernel/std/fs/read-regular-file.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx: RequestContext = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: "medium",
  sessionId: "audio-tool-test",
  cwd: "/workspace",
  permissionMode: "default",
};
let root: string;
let previous: ReturnType<typeof getProviderConfig>;
const analyze = mock(async (_input: AudioAnalysisInput, _ctx: RequestContext) => ({
  text: "Audio analysis text.",
}));
function mp3(): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0]);
  return Buffer.concat([frame, frame]);
}
// MPEG-1 Layer III at 320 kbps over 32 kHz with padding: the longest frame.
function longestFrames(): Buffer {
  const frame = Buffer.alloc(1441);
  frame.set([0xff, 0xfb, 0xea, 0]);
  return Buffer.concat([frame, frame]);
}
function id3Tag(size: number): Buffer {
  const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
  for (let index = 9, rest = size; index >= 6; index--, rest >>= 7) header[index] = rest & 0x7f;
  return Buffer.concat([header, Buffer.alloc(size)]);
}
/** The largest file whose base64 still fits this runtime's longest string, plus one byte. */
const OVER_STRING_LIMIT_BYTES = 1_610_612_734;
function sparseFile(path: string, start: Uint8Array, size: number): void {
  writeFileSync(path, start);
  truncateSync(path, size);
}
function fakeFile(bytes: Buffer, readAll = async () => bytes): RegularFile & { reads: number[] } {
  const reads: number[] = [];
  return {
    size: bytes.length,
    reads,
    async readAt(position, length) {
      reads.push(length);
      return bytes.subarray(position, position + length);
    },
    readAll,
  };
}
const SIGNATURES = [
  ["MP4/M4A/MOV", Buffer.from([0, 0, 0, 0x20, ...Buffer.from("ftypM4A ")])],
  ["WAV", Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1")],
  ["Ogg", Buffer.from("OggS\x00\x02", "latin1")],
  ["FLAC", Buffer.from("fLaC\x00\x00\x00\x22", "latin1")],
  ["WebM/Matroska", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])],
] as const;
function run(file_path: string, context = ctx, prompt = "Transcribe.") {
  return AnalyzeAudio.run(
    { id: "audio-call", name: "AnalyzeAudio", input: { file_path, prompt } },
    context,
  );
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "audio-tool-"));
  previous = getProviderConfig("antigravity");
  analyze.mockClear();
  registerProviderConfig({
    ...config,
    audioAnalysis: { models: config.audioAnalysis?.models ?? [], analyze },
  });
});
afterEach(() => {
  if (previous) registerProviderConfig(previous);
  else unregisterProviderConfig("antigravity");
  removeScratch(root);
});

describe("AnalyzeAudio file input", () => {
  test("returns only text from a separate capability call and preserves the caller route", async () => {
    const path = join(root, "audio.data");
    writeFileSync(path, mp3());
    const result = await run(path);
    expect(result).toEqual({ tool_use_id: "audio-call", content: "Audio analysis text." });
    expect(analyze).toHaveBeenCalledTimes(1);
    const call = analyze.mock.calls[0];
    expect(call?.[0]).toEqual({
      data: mp3().toString("base64"),
      mediaType: "audio/mpeg",
      prompt: "Transcribe.",
    });
    expect(call?.[1]).toBe(ctx);
    expect(AnalyzeAudio.isPermissionFree).toBeUndefined();
    expect(AnalyzeAudio.render?.summarizeArgSegments?.({ file_path: path })[0]).toMatchObject({
      kind: "path",
      path,
    });
  });
  test.each([
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-argon",
    "claude-opus-5-5",
    "gemini-4-carbon-invalid",
  ])("revalidates %s before touching even a nonexistent file", async (model) => {
    const result = await run(join(root, "missing.mp3"), { ...ctx, model });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("unavailable");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("never switches providers for an identical model id", async () => {
    const result = await run(join(root, "missing.mp3"), { ...ctx, provider: "codex" });
    expect(result.content).toContain("unavailable");
    expect(analyze).not.toHaveBeenCalled();
  });
  test.each([
    "relative.mp3",
    "//server/share/audio.mp3",
    "\\\\server\\share\\audio.mp3",
  ])("rejects unsafe path %s", async (path) => {
    expect((await run(path)).is_error).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
  });
  test("rejects empty files, renamed nonaudio, tags without frames, and directories", async () => {
    const path = join(root, "invalid.mp3");
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from("<html>not audio</html>"),
      Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]),
    ]) {
      writeFileSync(path, bytes);
      expect((await run(path)).is_error).toBe(true);
    }
    expect((await run(root)).content).toContain("regular file");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("rejects a FIFO without waiting for a writer", async () => {
    if (process.platform === "win32") return;
    const path = join(root, "audio.pipe");
    const processResult = Bun.spawnSync(["mkfifo", path]);
    expect(processResult.exitCode).toBe(0);
    expect((await run(path)).content).toContain("regular file");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("rejects devices before reading", async () => {
    if (process.platform === "win32") return;
    expect((await run("/dev/zero")).content).toContain("regular file");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("honors preexisting cancellation without reading or calling the provider", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      (await run(join(root, "missing.mp3"), { ...ctx, abortSignal: controller.signal })).is_error,
    ).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
  });
  test("honors cancellation while the file is opening", async () => {
    const path = join(root, "audio.mp3");
    writeFileSync(path, mp3());
    const controller = new AbortController();
    const pending = run(path, { ...ctx, abortSignal: controller.signal });
    controller.abort();
    expect((await pending).is_error).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
  });
  test("does not publish a result after cancellation during analysis", async () => {
    const path = join(root, "audio.mp3");
    writeFileSync(path, mp3());
    const controller = new AbortController();
    analyze.mockImplementationOnce(async () => {
      controller.abort();
      return { text: "Too late." };
    });
    expect((await run(path, { ...ctx, abortSignal: controller.signal })).is_error).toBe(true);
    expect(analyze).toHaveBeenCalledTimes(1);
  });
  test("rejects an empty prompt", async () => {
    expect((await run(join(root, "missing.mp3"), ctx, " ")).content).toContain("prompt");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("does not publish an analysis without text", async () => {
    const path = join(root, "audio.mp3");
    writeFileSync(path, mp3());
    analyze.mockImplementationOnce(async () => ({ text: " \n" }));
    expect(await run(path)).toMatchObject({
      is_error: true,
      content: expect.stringContaining("empty"),
    });
  });
});

describe("AnalyzeAudio format and size checks", () => {
  test.each(SIGNATURES)("names a %s file and asks for MP3 instead", async (format, start) => {
    const path = join(root, "audio.mp3");
    writeFileSync(path, Buffer.concat([start, Buffer.alloc(4096)]));
    const result = await run(path);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain(`detected ${format}`);
    expect(result.content).toContain("Only MP3 (audio/mpeg) is accepted for now");
    expect(result.content).toContain("extract the audio to an MP3 file");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("keeps a RIFF file of another form type an unrecognized input", async () => {
    const path = join(root, "audio.mp3");
    writeFileSync(path, Buffer.from("RIFF\x24\x00\x00\x00AVI LIST", "latin1"));
    expect((await run(path)).content).toContain("expected an MP3 file");
  });
  test("names the format of an unsupported file too large to encode, from its header alone", async () => {
    const path = join(root, "large.mp4");
    sparseFile(path, SIGNATURES[0][1], OVER_STRING_LIMIT_BYTES);
    expect((await run(path)).content).toContain("detected MP4/M4A/MOV");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("refuses MP3 whose base64 exceeds the runtime string limit as a local limit", async () => {
    const path = join(root, "large.mp3");
    sparseFile(path, mp3(), OVER_STRING_LIMIT_BYTES);
    const result = await run(path);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("2,147,483,648 base64 characters");
    expect(result.content).toContain("at most 2,147,483,647");
    expect(result.content).toContain("local platform limit, not an API limit");
    expect(analyze).not.toHaveBeenCalled();
  });
  test("finds the longest frames behind a large tag", async () => {
    const path = join(root, "tagged.mp3");
    const audio = Buffer.concat([id3Tag(256 * 1024), longestFrames()]);
    writeFileSync(path, audio);
    expect((await run(path)).is_error).toBeUndefined();
    expect(analyze.mock.calls[0]?.[0].data).toBe(audio.toString("base64"));
  });
});

describe("loading audio", () => {
  test("reads only bounded windows before accepting the file", async () => {
    const file = fakeFile(Buffer.concat([id3Tag(64), mp3()]));
    expect(await loadAudio(file)).toMatchObject({ mediaType: "audio/mpeg" });
    expect(file.reads).toEqual([AUDIO_HEADER_BYTES, FRAME_PAIR_BYTES]);
  });
  test.each(SIGNATURES)("never reads a whole %s file", async (_format, start) => {
    const file = fakeFile(Buffer.concat([start, Buffer.alloc(4096)]), async () => {
      throw new Error("read whole");
    });
    await expect(loadAudio(file)).rejects.toThrow("Unsupported audio format");
  });
  test("never reads a whole file whose encoding cannot fit a string", async () => {
    const file = {
      ...fakeFile(mp3(), async () => {
        throw new Error("read whole");
      }),
      size: OVER_STRING_LIMIT_BYTES,
    };
    await expect(loadAudio(file)).rejects.toThrow("local platform limit");
  });
  test("checks the bytes it sends when the file changed after its header was read", async () => {
    const file = fakeFile(mp3(), async () => Buffer.from("<html>not audio</html>"));
    await expect(loadAudio(file)).rejects.toThrow("expected an MP3 file");
  });
});

describe("MP3 byte detection", () => {
  test("accepts MPEG Layer III frames, including after a syncsafe ID3 tag", () => {
    expect(sniffAudioMediaType(mp3())).toBe("audio/mpeg");
    const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 1, 2, 3]);
    expect(sniffAudioMediaType(Buffer.concat([tag, mp3()]))).toBe("audio/mpeg");
  });
  test("rejects frames that do not start where the tag ends", () => {
    expect(sniffAudioMediaType(Buffer.concat([id3Tag(64).subarray(0, 40), mp3()]))).toBeUndefined();
  });
  test("rejects frame-header lookalikes and truncated frames", () => {
    expect(sniffAudioMediaType(mp3().subarray(0, 500))).toBeUndefined();
    const invalid = mp3();
    invalid[2] = 0xfc;
    expect(sniffAudioMediaType(invalid)).toBeUndefined();
    expect(sniffAudioMediaType(Buffer.from([0xff, 0xfb, 0x90, 0]))).toBeUndefined();
  });
});
