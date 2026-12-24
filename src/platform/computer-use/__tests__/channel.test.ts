import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWindowChannel } from "../channel.ts";
import { exited, helperFixture, identity, mutation, observe, waitFor } from "./fixture.ts";

describe.skipIf(process.platform === "win32")("persistent window helper", () => {
  test("one command per line, one live helper across calls and no mutation on a new channel", async () => {
    await using fixture = await helperFixture();
    const channel = createWindowChannel(fixture.install);
    try {
      await expect(channel.run(mutation)).rejects.toThrow("Observe again");
      expect(fixture.starts()).toEqual([]);
      const first = await channel.run(observe);
      const [pid] = fixture.starts();
      if (!pid) throw new Error("Missing fixture process");
      expect(first).toMatchObject({ elements: String(pid) });
      expect(exited(pid)).toBe(false);
      const type = {
        ...observe,
        ...identity,
        action: "type",
        text: 'one "two"',
      } as const;
      expect(await channel.run(type)).toEqual({ acted: true });
      expect(await channel.run(observe)).toEqual(first);
      expect(fixture.starts()).toEqual([pid]);
      expect(fixture.commands()).toEqual([observe, type, observe]);
      channel.close();
      await waitFor(() => exited(pid));
    } finally {
      channel.close();
    }
  });

  for (const [failure, script, error] of [
    ["timeout", ":", "timed out"],
    ["nonzero exit", "exit 17", "closed"],
    ["stdout closure", "exec 1>&-", "closed"],
    ["truncated reply", `printf '{'; exit 0`, "closed"],
    ["invalid JSON", `printf 'broken\\n'`, "invalid JSON"],
    ["wrong reply", `printf '{}\\n'`, "Invalid Computer Use helper response"],
    ["malformed refusal", `printf '{"error":"   "}\\n'`, "helper failed"],
    ["oversized line", `dd if=/dev/zero bs=1048576 count=9`, "too large"],
  ] as const) {
    test(`${failure} disconnects and never replays the mutation`, async () => {
      await using fixture = await helperFixture(script);
      const channel = createWindowChannel(fixture.install, 2_000);
      try {
        await channel.run(observe);
        await expect(channel.run(mutation)).rejects.toThrow(error);
        await waitFor(() => fixture.starts().every(exited));
        await expect(channel.run(mutation)).rejects.toThrow("Observe again");
        expect(fixture.starts()).toHaveLength(1);
        await channel.run({ ...observe, ...identity });
        expect(fixture.starts()).toHaveLength(2);
        expect(fixture.commands()).toEqual([observe, mutation, { ...observe, ...identity }]);
      } finally {
        channel.close();
      }
    }, 10_000);
  }

  test("an unsolicited line disconnects even if it arrives after a complete response", async () => {
    await using fixture = await helperFixture(`printf '{"acted":true}\\n{}\\n'`);
    const channel = createWindowChannel(fixture.install);
    try {
      await channel.run(observe);
      // Pipe reads may split at the first newline, delivering a complete first reply.
      const [result] = await Promise.allSettled([channel.run(mutation)]);
      if (result.status === "fulfilled") expect(result.value).toEqual({ acted: true });
      else
        expect(result.reason).toMatchObject({ message: "Unexpected Computer Use helper output." });
      await waitFor(() => fixture.starts().every(exited));
      await expect(channel.run(mutation)).rejects.toThrow("Observe again");
      expect(fixture.commands()).toEqual([observe, mutation]);
    } finally {
      channel.close();
    }
  });

  test("shutdown during verification prevents a late spawn", async () => {
    await using fixture = await helperFixture();
    const verified = Promise.withResolvers<string>();
    const channel = createWindowChannel(() => verified.promise);
    const result = channel.run(observe);
    channel.close();
    await expect(result).rejects.toThrow("closed");
    verified.resolve(await fixture.install());
    await verified.promise;
    expect(fixture.starts()).toEqual([]);
  });

  test("reconnection checks executable integrity again", async () => {
    await using fixture = await helperFixture();
    const channel = createWindowChannel(fixture.install);
    const path = await fixture.install();
    await channel.run(observe);
    channel.close();
    await writeFile(path, "changed");
    await expect(channel.run(observe)).rejects.toThrow("integrity");
    expect(fixture.starts()).toHaveLength(1);
  });

  test("the parent can exit naturally and the idle helper receives EOF", async () => {
    await using fixture = await helperFixture();
    const executable = await fixture.install();
    const parent = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      import { createWindowChannel } from ${JSON.stringify(import.meta.resolve("../channel.ts"))};
      const channel = createWindowChannel(async () => process.env.FIXTURE);
      await channel.run(JSON.parse(await Bun.stdin.text()));
    `,
      ],
      {
        cwd: fixture.root,
        env: {
          HOME: fixture.root,
          OTHERSIDE_CONFIG_DIR: join(fixture.root, ".otherside"),
          OTHERSIDE_REMOTE_HOME: join(fixture.root, ".otherside"),
          TMPDIR: fixture.root,
          FIXTURE: executable,
        },
        stdin: Buffer.from(JSON.stringify(observe)),
        stdout: "ignore",
        stderr: "pipe",
        timeout: 2_000,
      },
    );
    expect(await parent.exited).toBe(0);
    expect(await new Response(parent.stderr).text()).toBe("");
    await waitFor(() => fixture.eof().length === 1 && fixture.starts().every(exited));
    expect(fixture.eof()).toEqual(fixture.starts());
    expect(fixture.commands()).toEqual([observe]);
  });

  test("a live stream needs no observation, delivers frames and survives a refused input", async () => {
    await using fixture = await helperFixture(`case "$line" in
      *'"action":"stream"'*) printf 'frame' >&3; printf '%s\\n' '{"stream":{"width":2,"height":2}}' ;;
      *'"text":"no"'*) printf '%s\\n' '{"error":"Secure keyboard input is active."}' ;;
      *) printf '%s\\n' '{"acted":true}' ;;
    esac`);
    const channel = createWindowChannel(fixture.install);
    const received: string[] = [];
    const stop = channel.watchFrames((chunk) => received.push(Buffer.from(chunk).toString()));
    try {
      const live = { scope: "screen", stream: true } as const;
      expect(await channel.run({ scope: "screen", action: "stream" })).toEqual({
        stream: { width: 2, height: 2 },
      });
      await waitFor(() => received.join("") === "frame");
      await expect(channel.run({ ...live, action: "type", text: "no" })).rejects.toThrow("Secure");
      expect(await channel.run({ ...live, action: "click", x: 1, y: 1 })).toEqual({ acted: true });
    } finally {
      stop();
      channel.close();
    }
  });
});
