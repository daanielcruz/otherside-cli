import { isIPv4 } from "node:net";
import {
  MediaStreamTrack,
  type PeerConfig,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
  useOPUS,
} from "werift";
import { type AudioPacket, OPUS_FRAME_SAMPLES } from "./format.ts";

const OPUS_FORMAT_PARAMETERS = "minptime=10;useinbandfec=1";
const ENDED_STATES: ReadonlySet<string> = new Set(["failed", "closed"]);

export interface VoicePeerOptions {
  dataChannelLabel?: string;
  /** The one local address to bind and offer; omitted, every non-loopback interface. */
  hostAddress?: string;
}

export interface VoicePeer {
  /** The offer SDP, with one send-and-receive Opus track and an optional data channel, after gathering. */
  createOffer(): Promise<string>;
  applyAnswer(sdp: string): Promise<void>;
  /** Resolves once media can flow; rejects if the connection fails, closes or times out. */
  connected(timeoutMilliseconds: number): Promise<void>;
  /** One Opus packet of 20 ms; dropped until connected. */
  sendAudio(packet: Uint8Array): void;
  onAudio(listener: (packet: AudioPacket) => void): () => void;
  onText(listener: (text: string) => void): () => void;
  /** After a connection was made, it failed or was closed. */
  onEnded(listener: () => void): () => void;
  close(): Promise<void>;
}

function peerConfig(options: VoicePeerOptions): Partial<PeerConfig> {
  const base: Partial<PeerConfig> = {
    codecs: { audio: [useOPUS({ parameters: OPUS_FORMAT_PARAMETERS })] },
    iceServers: [],
    bundlePolicy: "max-bundle",
  };
  if (!options.hostAddress) return base;
  return {
    ...base,
    iceUseIpv4: false,
    iceUseIpv6: false,
    iceAdditionalHostAddresses: [options.hostAddress],
    iceInterfaceAddresses: { [isIPv4(options.hostAddress) ? "udp4" : "udp6"]: options.hostAddress },
  };
}

function subscribe<Value>(
  listeners: Set<(value: Value) => void>,
  listener: (value: Value) => void,
) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

class WebRtcVoicePeer implements VoicePeer {
  private readonly connection: RTCPeerConnection;
  private readonly outgoing = new MediaStreamTrack({ kind: "audio" });
  private readonly audioListeners = new Set<(packet: AudioPacket) => void>();
  private readonly textListeners = new Set<(text: string) => void>();
  private readonly endedListeners = new Set<() => void>();
  private sequence = 0;
  private wasConnected = false;

  constructor(options: VoicePeerOptions) {
    this.connection = new RTCPeerConnection(peerConfig(options));
    this.connection.addTransceiver(this.outgoing, { direction: "sendrecv" });
    if (options.dataChannelLabel !== undefined) {
      const channel = this.connection.createDataChannel(options.dataChannelLabel);
      channel.onMessage.subscribe((message) => {
        if (typeof message !== "string") return;
        for (const listener of this.textListeners) listener(message);
      });
    }
    this.connection.onTrack.subscribe((track: MediaStreamTrack) => {
      track.onReceiveRtp.subscribe((rtp) => {
        const packet = {
          sequence: rtp.header.sequenceNumber,
          timestamp: rtp.header.timestamp,
          payload: rtp.payload,
        };
        for (const listener of this.audioListeners) listener(packet);
      });
    });
    this.connection.connectionStateChange.subscribe((state) => {
      if (state === "connected") this.wasConnected = true;
      if (this.wasConnected && ENDED_STATES.has(state)) {
        for (const listener of this.endedListeners) listener();
      }
    });
  }

  async createOffer(): Promise<string> {
    const offer = await this.connection.createOffer();
    // With no server configured, the library would otherwise ask a public STUN host.
    for (const transport of this.connection.iceTransports) delete transport.connection.stunServer;
    await this.connection.setLocalDescription(offer);
    if (this.connection.iceGatheringState !== "complete") {
      await this.connection.iceGatheringStateChange.watch((state) => state === "complete");
    }
    const sdp = this.connection.localDescription?.sdp;
    if (!sdp) throw new Error("the peer connection produced no offer");
    return sdp;
  }

  async applyAnswer(sdp: string): Promise<void> {
    await this.connection.setRemoteDescription({ type: "answer", sdp });
  }

  async connected(timeoutMilliseconds: number): Promise<void> {
    const state = this.connection.connectionState;
    if (state === "connected") return;
    if (ENDED_STATES.has(state)) throw new Error(`the peer connection ${state}`);
    const settled = await this.connection.connectionStateChange
      .watch((next) => next === "connected" || ENDED_STATES.has(next), timeoutMilliseconds)
      .catch(() => null);
    if (!settled) throw new Error("the peer connection did not connect in time");
    const [next] = settled;
    if (next !== "connected") throw new Error(`the peer connection ${next}`);
  }

  sendAudio(packet: Uint8Array): void {
    const header = new RtpHeader({
      sequenceNumber: this.sequence % 0x1_0000,
      timestamp: (this.sequence * OPUS_FRAME_SAMPLES) % 0x1_0000_0000,
      marker: this.sequence === 0,
    });
    this.sequence += 1;
    this.outgoing.writeRtp(new RtpPacket(header, Buffer.from(packet)));
  }

  onAudio(listener: (packet: AudioPacket) => void): () => void {
    return subscribe(this.audioListeners, listener);
  }

  onText(listener: (text: string) => void): () => void {
    return subscribe(this.textListeners, listener);
  }

  onEnded(listener: () => void): () => void {
    return subscribe(this.endedListeners, listener);
  }

  async close(): Promise<void> {
    this.outgoing.stop();
    await this.connection.close();
  }
}

export function createVoicePeer(options: VoicePeerOptions = {}): VoicePeer {
  return new WebRtcVoicePeer(options);
}
