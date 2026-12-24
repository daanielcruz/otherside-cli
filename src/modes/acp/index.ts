import { Console } from "node:console";

export async function runAcpEntrypoint(): Promise<void> {
  Object.assign(console, new Console({ stdout: process.stderr, stderr: process.stderr }));
  console.write = (...chunks) => {
    let bytes = 0;
    for (const chunk of chunks) {
      const data = diagnosticBytes(chunk);
      process.stderr.write(data);
      bytes += data.byteLength;
    }
    return bytes;
  };
  const { runAcpRuntime } = await import("./startup.ts");
  await runAcpRuntime();
}

function diagnosticBytes(chunk: string | ArrayBufferView | ArrayBuffer): Uint8Array {
  if (typeof chunk === "string") return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return new Uint8Array(chunk);
}
