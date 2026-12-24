import type { Readable, Writable } from "node:stream";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { MAX_FRAME_BYTES } from "./constants.ts";
import { ProtocolError, protocolFailure } from "./errors.ts";
import type { ProtocolClient, ProtocolHandler, ProtocolObject, RequestId } from "./types.ts";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export class ProtocolConnection implements ProtocolClient {
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly incoming = new Map<RequestId, AbortController>();
  private readonly handling = new Set<Promise<void>>();
  private nextId = 0;
  private outgoing = Promise.resolve();
  private closed = false;

  constructor(private readonly output: Writable) {}

  async listen(input: Readable, handler: ProtocolHandler): Promise<void> {
    const decoder = new TextDecoder();
    let carry = "";
    let bufferedBytes = 0;
    for await (const bytes of input) {
      if (!(bytes instanceof Uint8Array)) throw new ProtocolError(-32600, "Expected input bytes");
      const chunk = decoder.decode(bytes, { stream: true });
      const newline = chunk.lastIndexOf("\n");
      if (newline < 0) {
        carry += chunk;
        bufferedBytes += bytes.byteLength;
      } else {
        for (const line of (carry + chunk.slice(0, newline)).split("\n")) {
          if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
            throw new ProtocolError(-32600, "Frame too large");
          if (line.trim()) this.receive(line, handler);
        }
        carry = chunk.slice(newline + 1);
        bufferedBytes = Buffer.byteLength(carry);
      }
      if (bufferedBytes > MAX_FRAME_BYTES) throw new ProtocolError(-32600, "Frame too large");
    }
    carry += decoder.decode();
    if (carry.trim()) this.receive(carry, handler);
  }

  private receive(line: string, handler: ProtocolHandler): void {
    const work = this.dispatch(line, handler).catch((error: unknown) => {
      process.stderr.write(`ACP connection: ${protocolFailure(error).message}\n`);
    });
    this.handling.add(work);
    void work.finally(() => this.handling.delete(work));
  }

  private async dispatch(line: string, handler: ProtocolHandler): Promise<void> {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      await this.send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!isRecord(frame) || frame.jsonrpc !== "2.0") {
      await this.send({ id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const id = frame.id;
    const validId = typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
    if (typeof frame.method !== "string") {
      if ("method" in frame || (!("result" in frame) && !("error" in frame))) {
        await this.send({
          id: validId ? id : null,
          error: { code: -32600, message: "Invalid request" },
        });
        return;
      }
      if (!validId) return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if ("error" in frame) pending.reject(new ProtocolError(-32603, "Client request failed"));
      else if ("result" in frame) pending.resolve(frame.result);
      else pending.reject(new ProtocolError(-32600, "Invalid client response"));
      return;
    }
    if (!("id" in frame)) {
      if (frame.method === "$/cancel_request") {
        const requestId = isRecord(frame.params) ? frame.params.requestId : undefined;
        if (typeof requestId === "string" || typeof requestId === "number")
          this.incoming.get(requestId)?.abort();
      } else handler.notification(frame.method, frame.params);
      return;
    }
    if (!validId) {
      await this.send({ id: null, error: { code: -32600, message: "Invalid request id" } });
      return;
    }
    if (this.incoming.has(id)) {
      await this.send({ id, error: { code: -32600, message: "Request id is already active" } });
      return;
    }
    const controller = new AbortController();
    this.incoming.set(id, controller);
    try {
      const reply = await handler.request(frame.method, frame.params, controller.signal);
      await this.send({ id, result: reply.result });
      if (!this.closed) reply.afterResponse?.();
    } catch (error) {
      await this.send({ id, error: protocolFailure(error) });
    } finally {
      this.incoming.delete(id);
    }
  }

  notify(method: string, params: ProtocolObject): Promise<void> {
    return this.send({ method, params });
  }

  request(method: string, params: ProtocolObject, signal: AbortSignal): Promise<unknown> {
    if (this.closed || signal.aborted) return Promise.reject(new Error("Request cancelled"));
    const id = `otherside:${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        this.pending.delete(id);
        reject(new Error("Request cancelled"));
      };
      const cleanup = (): void => signal.removeEventListener("abort", abort);
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      void this.send({ id, method, params }).catch((error: unknown) => {
        this.pending.get(id)?.reject(error);
        this.pending.delete(id);
      });
    });
  }

  private send(frame: ProtocolObject): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Connection closed"));
    const bytes = `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
    const next = this.outgoing.then(
      () =>
        new Promise<void>((resolve, reject) => {
          this.output.write(bytes, (error) => (error ? reject(error) : resolve()));
        }),
    );
    this.outgoing = next.catch((error: unknown) => {
      process.stderr.write(`ACP output: ${protocolFailure(error).message}\n`);
      this.disconnect();
    });
    return next;
  }

  cancelRequests(): void {
    for (const controller of this.incoming.values()) controller.abort();
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelRequests();
    for (const request of this.pending.values()) request.reject(new Error("Connection closed"));
    this.pending.clear();
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.handling]);
    await this.outgoing;
  }
}
