// A stand-in for the audio process, run as a child: it speaks the frame protocol on stdin and
// stdout and opens no device. Its behaviour is named by its first argument.
//   answers     answers every request, sends the heartbeat
//   hangs-open  answers everything but `open`, and keeps sending the heartbeat
//   silent      reads, answers nothing, sends no heartbeat
//   stalls      answers, and reports a device thread stuck for a minute
//   dies-open   exits with 3 when asked to open
// With a second argument `keeps-running` it ignores its stdin closing, like a process whose
// threads are stuck inside the system's audio.

const behaviour = process.argv[2] ?? "answers";
const keepsRunning = process.argv[3] === "keeps-running";

const REQUEST = 1;
const PLAY = 2;
const FLUSH = 3;
const REPLY = 1;
const MICROPHONE = 3;
const STATUS = 5;

let openSession = 0;
let received = 0;
let listCalls = 0;

function frame(kind: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(5 + payload.length);
  new DataView(bytes.buffer).setUint32(0, payload.length + 1, true);
  bytes[4] = kind;
  bytes.set(payload, 5);
  return bytes;
}

function send(bytes: Uint8Array): void {
  process.stdout.write(bytes);
}

function reply(id: number, result: unknown): void {
  send(frame(REPLY, new TextEncoder().encode(JSON.stringify({ id, ok: true, result }))));
}

function status(): void {
  const payload = new Uint8Array(42);
  const view = new DataView(payload.buffer);
  view.setUint32(0, openSession, true);
  view.setFloat64(8, received, true);
  view.setUint32(24, behaviour === "stalls" ? 60_000 : 0, true);
  view.setUint16(32, openSession === 0 ? 0 : 100, true);
  view.setUint16(34, openSession === 0 ? 0 : 512, true);
  view.setUint32(38, behaviour === "stalls-list" ? 60_000 : 0, true);
  send(frame(STATUS, payload));
}

function microphone(session: number): void {
  const payload = new Uint8Array(4 + 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, session, true);
  view.setFloat32(4, 0.5, true);
  view.setFloat32(8, -0.5, true);
  send(frame(MICROPHONE, payload));
}

const DEVICES = {
  inputs: [{ id: "fake:mic", name: "Fake Microphone", isDefault: true }],
  outputs: [{ id: "fake:speaker", name: "Fake Speaker", isDefault: true }],
};

function answer(request: { id: number; method: string; params: Record<string, unknown> }): void {
  if (behaviour === "silent") return;
  const session = typeof request.params.session === "number" ? request.params.session : 0;
  switch (request.method) {
    case "open":
      if (behaviour === "hangs-open") return;
      if (behaviour === "dies-open") {
        process.stderr.write("fake audio process: the device went away\n");
        process.exit(3);
      }
      openSession = session;
      reply(request.id, { inputRate: 48_000, outputRate: 48_000, echoCancellation: true });
      return;
    case "microphone":
      if (behaviour === "late-input" && !request.params.open) microphone(session);
      reply(request.id, null);
      if (request.params.open && behaviour !== "late-input") microphone(session);
      return;
    case "close":
      openSession = 0;
      reply(request.id, null);
      return;
    case "clear":
      reply(request.id, { dropped: listCalls });
      return;
    case "list":
      listCalls += 1;
      if (behaviour === "hangs-list" || behaviour === "stalls-list") return;
      reply(request.id, DEVICES);
      return;
    default:
      reply(request.id, null);
      return;
  }
}

let pending = new Uint8Array(0);

function receive(chunk: Uint8Array): void {
  const joined = new Uint8Array(pending.length + chunk.length);
  joined.set(pending);
  joined.set(chunk, pending.length);
  const view = new DataView(joined.buffer);
  let offset = 0;
  while (joined.length - offset >= 4) {
    const length = view.getUint32(offset, true);
    if (joined.length - offset - 4 < length) break;
    const kind = joined[offset + 4];
    const payload = joined.subarray(offset + 5, offset + 4 + length);
    if (kind === REQUEST) answer(JSON.parse(new TextDecoder().decode(payload)));
    if (kind === PLAY) received += (payload.length - 5) / 4;
    if (kind === FLUSH) {
      // Accepted cleanly with no reply.
    }
    offset += 4 + length;
  }
  pending = joined.slice(offset);
}

if (behaviour !== "silent") setInterval(status, 50);
process.stdin.on("data", receive);
process.stdin.on("end", () => {
  if (!keepsRunning) process.exit(0);
  setInterval(() => {}, 1_000);
});
