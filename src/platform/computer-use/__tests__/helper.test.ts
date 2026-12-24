import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { computerUseHelper } from "@/platform/computer-use/helper.ts";

const fixture = Buffer.from("fixture");
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "computer-use-"));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function bundledAssets() {
  const entry = join(root, "helper.ts");
  await copyFile(join(import.meta.dir, "..", "helper.ts"), entry);
  const build = await Bun.build({ entrypoints: [entry], target: "bun", external: ["@/*"] });
  expect(build.success).toBe(true);
  return build.outputs.filter((output) => output.kind === "asset");
}

test("Bun can bundle a clean checkout without the Apple helper", async () => {
  expect(await bundledAssets()).toHaveLength(0);
});

test("Bun embeds exactly one copy of the built helper", async () => {
  await mkdir(join(root, "native"));
  await writeFile(join(root, "native", "computer-use.bin"), fixture);
  const assets = await bundledAssets();
  expect(assets).toHaveLength(1);
  expect(await assets[0]?.text()).toBe(fixture.toString());
});

const builtHelper = join(import.meta.dir, "..", "native", "computer-use.bin");
test.skipIf(process.platform !== "darwin" || !existsSync(builtHelper))(
  "each cli process runs its own helper copy and removes the copies of exited processes",
  async () => {
    const config = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const exited = join(root, "native", "computer-use-process-999999999");
      const shared = join(root, "native", "computer-use-0123");
      await mkdir(exited, { recursive: true, mode: 0o700 });
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const executable = await computerUseHelper();
      expect(dirname(dirname(executable))).toBe(
        join(root, "native", `computer-use-process-${process.pid}`),
      );
      expect(await computerUseHelper()).toBe(executable);
      expect(existsSync(exited)).toBeFalse();
      expect(existsSync(shared)).toBeTrue();
    } finally {
      if (config === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = config;
    }
  },
);
