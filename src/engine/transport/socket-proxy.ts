import { HttpsProxyAgent } from "https-proxy-agent";

/** The agent that carries a WebSocket through the HTTPS proxy the environment names, if any. */
export function socketProxyAgent(): HttpsProxyAgent<string> | undefined {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  return proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
}

export function socketProxyOptions(): { agent?: HttpsProxyAgent<string> } {
  const agent = socketProxyAgent();
  return agent ? { agent } : {};
}
