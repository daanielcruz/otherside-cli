// A language server that answers workspace/symbol with one symbol named after the query.
let buffer = Buffer.alloc(0);

function reply(id: number, result: unknown): void {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function handle(message: { id?: number; method?: string; params?: { query?: string } }): void {
  if (message.id === undefined) return;
  if (message.method === "initialize") reply(message.id, { capabilities: {} });
  else if (message.method === "workspace/symbol") {
    reply(message.id, [{ name: message.params?.query ?? null, kind: 12 }]);
  } else reply(message.id, null);
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const length = Number(
      /Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString())?.[1],
    );
    const start = headerEnd + 4;
    if (buffer.length < start + length) return;
    handle(JSON.parse(buffer.subarray(start, start + length).toString()));
    buffer = buffer.subarray(start + length);
  }
});
