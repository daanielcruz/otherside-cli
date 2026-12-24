import {
  MediaStreamTrack,
  type RTCDataChannel,
  RTCPeerConnection,
  type RTCRtpSender,
  type RTCRtpTransceiver,
  RtpHeader,
  RtpPacket,
} from "werift";
import { EVENT_CHANNEL_ID } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import {
  AUDIO_EXTENSIONS,
  AUDIO_TRACK_ID,
  headerExtensions,
  MEDIA_STREAM_ID,
  namedStreamOffer,
  offerConfig,
  VIDEO_EXTENSIONS,
  VIDEO_TRACK_ID,
} from "./realtime-offer.ts";
import {
  type AccessUnit,
  isKeyFrame,
  ntpFromMicros,
  packetizeAccessUnit,
  videoTimestamp,
} from "./realtime-video.ts";

const SILENT_OPUS_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const OPUS_FRAME_MS = 20;
const OPUS_FRAME_SAMPLES = 960;
const SEQUENCE_MODULUS = 0x1_0000;
const RTP_TIMESTAMP_MODULUS = 0x1_0000_0000;
const ENDED_STATES: ReadonlySet<string> = new Set(["failed", "closed"]);

export interface RealtimePeer {
  /** The offer SDP after gathering: Opus and H.264 send-and-receive plus the event channel. */
  createOffer(): Promise<string>;
  applyAnswer(sdp: string): Promise<void>;
  /** Resolves when the event channel opens; rejects if the connection ends or the time runs out. */
  opened(timeoutMilliseconds: number): Promise<void>;
  sendText(text: string): void;
  onText(listener: (text: string) => void): void;
  /** After the channel opened, the connection failed or closed. */
  onEnded(listener: () => void): void;
  /** One encoded picture; pictures from the latest key frame on wait until the channel opens. */
  sendAccessUnit(unit: AccessUnit): void;
  close(): Promise<void>;
}

// werift stamps its sender reports with send time and writes the decimal digits of the second as
// the NTP fraction. The report must map the RTP timestamp to the capture instant instead.
function stampCaptureTime(sender: RTCRtpSender, captureMicros: bigint): void {
  Reflect.set(sender, "ntpTimestamp", ntpFromMicros(captureMicros));
}

// The library types a sender's track id as read-only but reads it only when it writes the
// offer's msid; the extensions set here keep their declared ids, which the library's own
// configuration would renumber across both media lines.
function nameTrack(
  transceiver: RTCRtpTransceiver,
  trackId: string,
  extensions: ReadonlyArray<readonly [number, string]>,
): void {
  transceiver.sender.streamId = MEDIA_STREAM_ID;
  Reflect.set(transceiver.sender, "trackId", trackId);
  transceiver.headerExtensions = headerExtensions(extensions);
}

class WebRtcRealtimePeer implements RealtimePeer {
  private readonly connection = new RTCPeerConnection({
    ...offerConfig(),
    iceServers: [],
    bundlePolicy: "max-bundle",
  });
  private readonly audio = new MediaStreamTrack({ kind: "audio" });
  private readonly video = new MediaStreamTrack({ kind: "video" });
  private readonly videoSender: RTCRtpSender;
  private readonly channel: RTCDataChannel;
  private readonly endedListeners = new Set<() => void>();
  private silence: ReturnType<typeof setInterval> | undefined;
  private waiting: AccessUnit[] = [];
  private origin: bigint | undefined;
  private videoSequence = 0;
  private audioSequence = 0;
  private open = false;

  constructor() {
    const audio = this.connection.addTransceiver(this.audio, { direction: "sendrecv" });
    const video = this.connection.addTransceiver(this.video, { direction: "sendrecv" });
    nameTrack(audio, AUDIO_TRACK_ID, AUDIO_EXTENSIONS);
    nameTrack(video, VIDEO_TRACK_ID, VIDEO_EXTENSIONS);
    this.videoSender = video.sender;
    this.channel = this.connection.createDataChannel("", {
      negotiated: true,
      id: EVENT_CHANNEL_ID,
    });
    this.channel.stateChanged.subscribe((state) => {
      if (state === "open") this.start();
    });
    this.connection.connectionStateChange.subscribe((state) => {
      if (this.open && ENDED_STATES.has(state)) this.end();
    });
  }

  async createOffer(): Promise<string> {
    const offer = await this.connection.createOffer();
    // With no server configured, the library would otherwise ask a public STUN host.
    for (const transport of this.connection.iceTransports) delete transport.connection.stunServer;
    await this.connection.setLocalDescription({ ...offer, sdp: namedStreamOffer(offer.sdp) });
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

  async opened(timeoutMilliseconds: number): Promise<void> {
    if (this.open) return;
    const settled = await this.channel.stateChanged
      .watch((state) => state === "open" || state === "closed", timeoutMilliseconds)
      .catch(() => null);
    if (!settled || settled[0] !== "open") throw new Error("the event channel did not open");
  }

  sendText(text: string): void {
    if (this.open) this.channel.send(text);
  }

  onText(listener: (text: string) => void): void {
    this.channel.onMessage.subscribe((message) => {
      listener(typeof message === "string" ? message : Buffer.from(message).toString("utf8"));
    });
  }

  onEnded(listener: () => void): void {
    this.endedListeners.add(listener);
  }

  sendAccessUnit(unit: AccessUnit): void {
    if (this.open) {
      this.writeVideo(unit);
      return;
    }
    if (isKeyFrame(unit.bytes)) this.waiting = [];
    this.waiting.push(unit);
  }

  private start(): void {
    this.open = true;
    for (const unit of this.waiting) this.writeVideo(unit);
    this.waiting = [];
    this.silence = setInterval(() => this.writeSilence(), OPUS_FRAME_MS);
  }

  private writeVideo({ captureMicros, bytes }: AccessUnit): void {
    this.origin ??= captureMicros;
    const timestamp = videoTimestamp(captureMicros, this.origin);
    for (const { payload, marker } of packetizeAccessUnit(bytes)) {
      const header = new RtpHeader({ sequenceNumber: this.videoSequence, timestamp, marker });
      this.videoSequence = (this.videoSequence + 1) % SEQUENCE_MODULUS;
      this.video.writeRtp(new RtpPacket(header, Buffer.from(payload)));
    }
    stampCaptureTime(this.videoSender, captureMicros);
  }

  private writeSilence(): void {
    const header = new RtpHeader({
      sequenceNumber: this.audioSequence % SEQUENCE_MODULUS,
      timestamp: (this.audioSequence * OPUS_FRAME_SAMPLES) % RTP_TIMESTAMP_MODULUS,
      marker: this.audioSequence === 0,
    });
    this.audioSequence += 1;
    this.audio.writeRtp(new RtpPacket(header, SILENT_OPUS_FRAME));
  }

  private end(): void {
    clearInterval(this.silence);
    const listeners = [...this.endedListeners];
    this.endedListeners.clear();
    for (const listener of listeners) listener();
  }

  async close(): Promise<void> {
    this.endedListeners.clear();
    clearInterval(this.silence);
    this.open = false;
    this.audio.stop();
    this.video.stop();
    await this.connection.close();
  }
}

export function createRealtimePeer(): RealtimePeer {
  return new WebRtcRealtimePeer();
}
