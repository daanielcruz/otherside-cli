import { describe, expect, it } from "bun:test";
import { readZipEntries } from "@/engine/plugins/zip-archive.ts";
import { buildZip } from "./zip-fixture.ts";

describe("readZipEntries", () => {
  it("reads deflated and stored entries with their unix modes", async () => {
    const entries = await readZipEntries(
      buildZip([
        { name: "a/run.sh", data: "#!/bin/sh\necho hi\n", mode: 0o100755 },
        { name: "a/readme.txt", data: "plain", stored: true },
      ]),
    );
    expect(new TextDecoder().decode(entries.get("a/run.sh")?.data)).toBe("#!/bin/sh\necho hi\n");
    expect(entries.get("a/run.sh")?.mode).toBe(0o100755);
    expect(new TextDecoder().decode(entries.get("a/readme.txt")?.data)).toBe("plain");
  });

  it("refuses an entry that climbs out of the archive", async () => {
    await expect(readZipEntries(buildZip([{ name: "../escape.txt", data: "x" }]))).rejects.toThrow(
      "unsafe path",
    );
  });

  it("refuses an archive whose declared sizes look like a decompression bomb", async () => {
    const zeros = new Uint8Array(4 * 1024 * 1024);
    await expect(readZipEntries(buildZip([{ name: "bomb.bin", data: zeros }]))).rejects.toThrow(
      "suspicious compression ratio",
    );
  });

  it("refuses an entry whose CRC-32 does not match its contents", async () => {
    await expect(
      readZipEntries(buildZip([{ name: "a.txt", data: "hello", crc: 0xdeadbeef }])),
    ).rejects.toThrow("entry checksum mismatch");
  });

  it("refuses an entry that inflates shorter than its declared size", async () => {
    await expect(
      readZipEntries(buildZip([{ name: "a.txt", data: "abc", declaredBytes: 50 }])),
    ).rejects.toThrow("entry size mismatch");
  });

  it("refuses bytes that are not a zip", async () => {
    await expect(
      readZipEntries(new TextEncoder().encode("<html>not found</html>")),
    ).rejects.toThrow("invalid zip");
  });
});
