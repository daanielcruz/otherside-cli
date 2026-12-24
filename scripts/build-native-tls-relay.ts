import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Builds the TLS relay the compiled cli embeds (src/engine/transport/native/tls-relay.bin).
// Optional argument: the target as <goos>/<goarch> (for example windows/amd64);
// the host platform otherwise.
// The relay always builds with the exact toolchain its go.mod names: the handshake it
// offers comes from that version's crypto/tls, with the one change handshakeOverlay makes. Any installed Go 1.21 or newer downloads
// it once into the module cache, leaving the installed Go untouched.

const GO_PLATFORMS: Record<string, string> = { darwin: "darwin", linux: "linux", win32: "windows" };
const GO_ARCHITECTURES: Record<string, string> = { arm64: "arm64", x64: "amd64" };

const root = join(import.meta.dir, "..");
const source = join(root, "native", "tls-relay");
const destination = join(root, "src", "engine", "transport", "native", "tls-relay.bin");

const toolchain = /^toolchain (go\S+)$/m.exec(readFileSync(join(source, "go.mod"), "utf8"))?.[1];
if (!toolchain) {
  console.error("tls relay: native/tls-relay/go.mod names no toolchain");
  process.exit(1);
}

const go = Bun.which("go");
if (!go) {
  console.error(
    `tls relay: a Go toolchain (1.21 or newer) is required to build the cli; it fetches ${toolchain} itself. Install Go from https://go.dev/dl and run the build again`,
  );
  process.exit(1);
}

const [goos, goarch] = (
  process.argv[2] ??
  `${GO_PLATFORMS[process.platform] ?? process.platform}/${GO_ARCHITECTURES[process.arch] ?? process.arch}`
).split("/");
if (!goos || !goarch) {
  console.error("tls relay: expected the target as <goos>/<goarch>");
  process.exit(1);
}

const goEnvironment = { ...process.env, CGO_ENABLED: "0", GOTOOLCHAIN: toolchain };

// This toolchain's crypto/tls leaves the three ML-DSA schemes out of the hello's
// signature_algorithms_cert, and only there. The relay offers them in both lists, so it
// builds against that one file with the exclusion taken out. A toolchain whose file no
// longer carries the exclusion, or carries it in another form, stops the build.
const CERT_LIST_EXCLUSION = /\n\t\t\/\/ Omit ML-DSA from signature_algorithms_cert[^\n]*\n(?:\t\t\/\/[^\n]*\n)*\t\tif isCert \{\n\t\t\treturn true\n\t\t\}\n/g;

/** The toolchain's own go command, its root, and the overlay that swaps the one file. */
function handshakeBuild(): { command: string; workspace: string; overlay: string } {
  const located = Bun.spawnSync([go as string, "env", "GOROOT"], { cwd: source, env: goEnvironment });
  const goRoot = located.stdout.toString().trim();
  if (located.exitCode !== 0 || !goRoot) {
    console.error(`tls relay: cannot locate ${toolchain}`);
    process.exit(1);
  }
  const original = join(goRoot, "src", "crypto", "tls", "common.go");
  const text = readFileSync(original, "utf8");
  if ((text.match(CERT_LIST_EXCLUSION) ?? []).length !== 1) {
    console.error(
      `tls relay: ${toolchain} does not carry the signature_algorithms_cert exclusion this build takes out; check what its hello offers and update scripts/build-native-tls-relay.ts`,
    );
    process.exit(1);
  }
  const workspace = mkdtempSync(join(tmpdir(), "tls-relay-build-"));
  const replacement = join(workspace, "common.go");
  writeFileSync(replacement, text.replace(CERT_LIST_EXCLUSION, "\n"));
  const overlay = join(workspace, "overlay.json");
  writeFileSync(overlay, JSON.stringify({ Replace: { [original]: replacement } }));
  return {
    command: join(goRoot, "bin", process.platform === "win32" ? "go.exe" : "go"),
    workspace,
    overlay,
  };
}

mkdirSync(dirname(destination), { recursive: true });
// Built and signed beside the destination, then moved over it: a second build running at
// the same time, or a reader, never meets a missing or half-written relay.
const staged = `${destination}.${process.pid}`;
const { command, workspace, overlay } = handshakeBuild();
// The downloaded toolchain lives in the module cache, where go refuses an overlay. The
// relay has no dependencies, so the build runs that toolchain's own go command with an
// empty module cache of its own.
const build = Bun.spawnSync(
  [
    command,
    "build",
    "-trimpath",
    "-buildvcs=false",
    `-overlay=${overlay}`,
    "-ldflags=-s -w",
    "-o",
    staged,
    ".",
  ],
  {
    cwd: source,
    env: {
      ...goEnvironment,
      GOTOOLCHAIN: "local",
      GOMODCACHE: join(workspace, "modcache"),
      GOFLAGS: "-mod=mod",
      GOOS: goos,
      GOARCH: goarch,
    },
    stdout: "inherit",
    stderr: "inherit",
  },
);
rmSync(workspace, { recursive: true, force: true });
if (build.exitCode !== 0) {
  console.error(`tls relay: go build with ${toolchain} failed`);
  process.exit(build.exitCode);
}

if (goos === "darwin") {
  const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", staged], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (sign.exitCode !== 0) {
    rmSync(staged, { force: true });
    process.exit(sign.exitCode);
  }
}
renameSync(staged, destination);
