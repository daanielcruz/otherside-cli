import { describe, expect, test } from "bun:test";
import { jsonByteLength } from "@/kernel/std/text/json-byte-length.ts";

function serializedBytes(value: unknown): number | undefined {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : Buffer.byteLength(text, "utf8");
}

// The runtime serializes raw JSON values, which the bundled JSON typing does not declare yet.
const { rawJSON } = JSON as JSON & { rawJSON: (text: string) => unknown };

class Point {
  constructor(
    readonly x = 1,
    readonly y = 2,
  ) {}
}

const STRINGS = [
  "",
  "plain",
  'a "quoted" word',
  "back\\slash",
  "\b\f\n\r\t",
  "\u0001\u001f\u007f",
  "acentuação",
  "日本語",
  "😀",
  "\ud800",
  "\udc00 after",
  "\ud800\udc00",
  "\u2028\u2029",
];

const VALUES: ReadonlyArray<readonly [string, unknown]> = [
  ["null", null],
  ["booleans", [true, false]],
  ["numbers", [0, -0, 1.5, 1e21, 1e-7, Number.MAX_SAFE_INTEGER]],
  ["non-finite numbers", [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]],
  ["escaped and multibyte strings", STRINGS],
  ["strings as keys", Object.fromEntries(STRINGS.map((text, index) => [text, index]))],
  ["empty containers", [[], {}, [[]], { a: {} }]],
  ["skipped members", { a: undefined, b: () => 1, c: Symbol("s"), d: 1 }],
  ["nulled elements", [undefined, () => 1, Symbol("s")]],
  // biome-ignore lint/suspicious/noSparseArray: a hole serializes as null
  ["holes", [1, , 3]],
  ["dates and buffers", [new Date(0), Buffer.from("bytes")]],
  ["typed arrays, maps and sets", [new Uint8Array([1, 2]), new Map([[1, 2]]), new Set([1])]],
  [
    "class instances and null prototypes",
    [new Point(), Object.assign(Object.create(null), { k: 1 })],
  ],
  ["boxed primitives", [new Number(3), new String("boxed"), new Boolean(false)]],
  ["toJSON with its key", { member: { toJSON: (key: string) => `${key}!` } }],
  ["toJSON on an element", [{ toJSON: (key: string) => ({ key }) }]],
  ["raw JSON", { raw: rawJSON('"verbatim"'), number: rawJSON("12.50") }],
  [
    "a media request body",
    {
      contents: [
        {
          role: "user",
          parts: [
            { text: "Transcreva — integralmente." },
            { inlineData: { mimeType: "audio/mpeg", data: "QUJD".repeat(4096) } },
          ],
        },
      ],
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: false } },
    },
  ],
];

// A fixed seed keeps every generated shape reproducible.
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
}

function randomValue(next: () => number, depth: number): unknown {
  const pick = Math.floor(next() * (depth > 3 ? 5 : 7));
  switch (pick) {
    case 0:
      return null;
    case 1:
      return next() < 0.5;
    case 2:
      return (next() - 0.5) * 10 ** Math.floor(next() * 25);
    case 3:
    case 4:
      return STRINGS[Math.floor(next() * STRINGS.length)];
    case 5:
      return Array.from({ length: Math.floor(next() * 4) }, () => randomValue(next, depth + 1));
    default:
      return Object.fromEntries(
        Array.from({ length: Math.floor(next() * 4) }, (_, index) => [
          `${STRINGS[index] ?? ""}${index}`,
          next() < 0.1 ? undefined : randomValue(next, depth + 1),
        ]),
      );
  }
}

describe("jsonByteLength", () => {
  test.each(VALUES)("measures %s exactly as serialized", (_name, value) => {
    expect(jsonByteLength(value)).toBe(serializedBytes(value));
  });

  test("measures generated nested values exactly as serialized", () => {
    const next = generator(20_261_024);
    for (let sample = 0; sample < 500; sample++) {
      const value = randomValue(next, 0);
      expect(jsonByteLength(value)).toBe(serializedBytes(value));
    }
  });

  test.each([
    ["undefined", undefined],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
  ])("is undefined for %s, which serializes to nothing", (_name, value) => {
    expect(jsonByteLength(value)).toBeUndefined();
  });

  test("throws on a circular value", () => {
    const circular: Record<string, unknown> = {};
    circular.self = { back: circular };
    expect(() => jsonByteLength(circular)).toThrow(TypeError);
  });

  test("throws on a BigInt", () => {
    expect(() => jsonByteLength({ count: 1n })).toThrow(TypeError);
  });

  test("measures a repeated, non-circular reference each time it appears", () => {
    const shared = { text: "shared" };
    const value = { first: shared, second: [shared, shared] };
    expect(jsonByteLength(value)).toBe(serializedBytes(value));
  });
});
