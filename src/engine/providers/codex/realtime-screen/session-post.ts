import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http2";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { connectHttp2 } from "@/engine/transport/http2-session.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface PostedResponse {
  status: number;
  text: string;
}

/** The pseudo-headers of a POST, in the order they go out before the request's own headers. */
export function postPseudoHeaders(url: URL): Record<string, string> {
  return {
    ":method": "POST",
    ":scheme": url.protocol.slice(0, -1),
    ":path": `${url.pathname}${url.search}`,
    ":authority": url.host,
  };
}

function decoded(body: Buffer, encoding: string | undefined): Buffer {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return body;
    case "gzip":
      return gunzipSync(body);
    case "deflate":
      return inflateSync(body);
    case "br":
      return brotliDecompressSync(body);
    default:
      throw new Error(`Unsupported response encoding ${encoding}.`);
  }
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(",") : value;
}

/**
 * One POST on its own HTTP/2 connection, with `headers` sent exactly as given: lowercase,
 * in order, after the pseudo-headers. The body is decoded as the response's encoding says.
 */
export async function postOverHttp2(
  url: URL,
  headers: ReadonlyArray<readonly [string, string]>,
  body: string,
  signal: AbortSignal,
): Promise<PostedResponse> {
  const session = await connectHttp2(url.origin, { signal });
  try {
    const stream = session.request(
      { ...postPseudoHeaders(url), ...Object.fromEntries(headers) },
      { endStream: false, signal },
    );
    session.on("error", (error: Error) => stream.destroy(error));
    stream.end(body);
    const [response] = (await once(stream, "response", { signal })) as [IncomingHttpHeaders];
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += bytes.length;
      if (size > MAX_RESPONSE_BYTES) throw new Error("The response is too large.");
      chunks.push(bytes);
    }
    const encoding = headerText(response["content-encoding"]);
    return {
      status: Number(response[":status"]),
      text: decoded(Buffer.concat(chunks), encoding).toString("utf8"),
    };
  } finally {
    session.close();
  }
}
