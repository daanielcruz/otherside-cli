export async function readMcpClientSecret(): Promise<string> {
  if (process.env.MCP_CLIENT_SECRET) return process.env.MCP_CLIENT_SECRET;
  const input = process.stdin;
  if (!input.isTTY) {
    throw new Error(
      "No TTY available to prompt for client secret. Set MCP_CLIENT_SECRET env var instead.",
    );
  }
  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  process.stderr.write("Enter OAuth client secret: ");
  return new Promise((resolve, reject) => {
    let secret = "";
    const finish = (error?: Error): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      input.setRawMode(wasRaw);
      if (wasPaused) input.pause();
      process.stderr.write("\n");
      if (error) reject(error);
      else resolve(secret);
    };
    const onEnd = (): void => finish(new Error("Cancelled"));
    const onError = (): void => finish(new Error("Unable to read client secret"));
    const onData = (chunk: Buffer): void => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u0003" || character === "\u0004") {
          finish(new Error("Cancelled"));
          return;
        }
        if (character === "\u007f" || character === "\b") secret = secret.slice(0, -1);
        else if (character >= " ") secret += character;
      }
    };
    input.setRawMode(true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    input.resume();
  });
}
