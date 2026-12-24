import { describe, expect, it } from "bun:test";
import { capUtf8ToBytes, clipWellFormed, clipWithCount } from "../text.ts";

describe("capUtf8ToBytes", () => {
  it("returns the string unchanged when within the byte cap", () => {
    expect(capUtf8ToBytes("hello", 64)).toBe("hello");
  });

  it("returns the string unchanged when exactly at the byte cap", () => {
    expect(capUtf8ToBytes("hello", 5)).toBe("hello");
  });

  it("truncates oversized ASCII content to exactly the byte cap", () => {
    const result = capUtf8ToBytes("a".repeat(100), 10);
    expect(Buffer.isBuffer(result)).toBe(true);
    expect((result as Buffer).length).toBe(10);
  });

  it("caps by bytes, not characters, for multibyte content", () => {
    const fourBytes = "𝄞"; // U+1D11E — 4 UTF-8 bytes
    const result = capUtf8ToBytes(fourBytes.repeat(10), 10);
    expect(Buffer.isBuffer(result)).toBe(true);
    expect((result as Buffer).length).toBe(10);
  });
});

describe("clipWithCount", () => {
  it("returns short text unchanged", () => {
    expect(clipWithCount("short", 10)).toBe("short");
  });

  it("keeps the prefix and counts what it hid", () => {
    expect(clipWithCount("abcdefghij", 4)).toBe("abcd… [+6 chars]");
  });

  it("never splits a surrogate pair at the cut", () => {
    expect(clipWithCount("abc𝄞def", 4)).toBe("abc… [+5 chars]");
  });
});

describe("clipWellFormed", () => {
  it("keeps short text as it is", () => {
    expect(clipWellFormed("harbor", 10)).toBe("harbor");
  });

  it("never ends on half of a pair", () => {
    expect(clipWellFormed("ab\u{1F600}cd", 3)).toBe("ab…");
  });

  it("drops a surrogate that has no partner", () => {
    expect(clipWellFormed("a\uDC00b\uD83D", 10)).toBe("ab");
  });
});
