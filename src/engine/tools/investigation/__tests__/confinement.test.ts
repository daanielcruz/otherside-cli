import { describe, expect, test } from "bun:test";
import { linuxSandboxArgs } from "@/engine/sandbox/linux/bwrap.ts";
import { linuxConfinement } from "@/engine/tools/investigation/confinement.ts";

describe("the Linux read-only sandbox", () => {
  test("binds the filesystem read-only with no network and nothing writable", () => {
    const args = linuxSandboxArgs({
      writeConfig: { allowOnly: [] },
      needsNetworkRestriction: true,
      mandatoryDenySearchDepth: 0,
      projectDir: "/",
    });
    expect(args.slice(0, 6)).toEqual([
      "--new-session",
      "--die-with-parent",
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
    ]);
    expect(args.slice(-5)).toEqual(["--dev", "/dev", "--unshare-pid", "--proc", "/proc"]);
    expect(args).not.toContain("--bind");
  });
});

describe("the Linux sandbox probe", () => {
  const git = ["/usr/bin/git", "--version"];

  test("wraps every command once the sandbox starts, probing only once", () => {
    const probes: string[][] = [];
    const confine = linuxConfinement("/usr/bin/bwrap", (argv) => {
      probes.push(argv);
      return true;
    });
    const first = confine(git);
    expect(confine(git)).toEqual(first);
    expect(first[0]).toBe("/usr/bin/bwrap");
    expect(first.slice(-3)).toEqual(["--", ...git]);
    expect(probes).toHaveLength(1);
    expect(probes[0]?.slice(0, -1)).toEqual(first.slice(0, -2));
  });

  test("runs on the first layer alone when the sandbox cannot start, and remembers it", () => {
    let probes = 0;
    const confine = linuxConfinement("/usr/bin/bwrap", () => {
      probes++;
      return false;
    });
    expect(confine(git)).toEqual(git);
    expect(confine(git)).toEqual(git);
    expect(probes).toBe(1);
  });

  test("never probes when bwrap is not installed", () => {
    const confine = linuxConfinement(null, () => {
      throw new Error("probed");
    });
    expect(confine(git)).toEqual(git);
  });
});
