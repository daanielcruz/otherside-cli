import { z } from "zod";

export class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export function invalidParams(message: string, data?: unknown): never {
  throw new ProtocolError(-32602, message, data);
}

export function parseParams<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalidParams(z.prettifyError(parsed.error));
  return parsed.data;
}

export function protocolFailure(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof ProtocolError)
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    };
  return { code: -32603, message: error instanceof Error ? error.message : "Internal error" };
}
