export type ProtocolVersion = 1 | 2;
export type ProtocolObject = Record<string, unknown>;
export type RequestId = number | string;

export interface ProtocolReply {
  result: unknown;
  afterResponse?: () => void;
}

export interface ProtocolHandler {
  request(method: string, params: unknown, signal?: AbortSignal): Promise<ProtocolReply>;
  notification(method: string, params: unknown): void;
}

export interface ProtocolClient {
  notify(method: string, params: ProtocolObject): Promise<void>;
  request(method: string, params: ProtocolObject, signal: AbortSignal): Promise<unknown>;
}
