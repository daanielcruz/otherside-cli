import {
  type PeerConfig,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  useFIR,
  useNACK,
  usePLI,
  useREMB,
  useTWCC,
} from "werift";

/** The media stream both tracks belong to, and each track's id, as the offer names them. */
export const MEDIA_STREAM_ID = "skydive";
export const AUDIO_TRACK_ID = "audio";
export const VIDEO_TRACK_ID = "screen";
/** The largest data channel message this side accepts. */
export const MAX_MESSAGE_SIZE = 262_144;

const OPUS_PAYLOAD_TYPE = 111;
const H264_PAYLOAD_TYPE = 98;
const RTX_PAYLOAD_TYPE = 99;

const AUDIO_LEVEL = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";
const ABS_SEND_TIME = "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time";
const TRANSPORT_WIDE_CC =
  "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";
const SDES_MID = "urn:ietf:params:rtp-hdrext:sdes:mid";

/**
 * Header extensions per media line, with their ids. The library writes abs-send-time,
 * transport-wide-cc and sdes:mid into every packet; the others are declared only, which is
 * harmless: every one of them is optional per packet and a receiver handles its absence.
 */
export const AUDIO_EXTENSIONS: ReadonlyArray<readonly [number, string]> = [
  [1, AUDIO_LEVEL],
  [2, ABS_SEND_TIME],
  [3, TRANSPORT_WIDE_CC],
  [4, SDES_MID],
];
export const VIDEO_EXTENSIONS: ReadonlyArray<readonly [number, string]> = [
  [14, "urn:ietf:params:rtp-hdrext:toffset"],
  [2, ABS_SEND_TIME],
  [13, "urn:3gpp:video-orientation"],
  [3, TRANSPORT_WIDE_CC],
  [5, "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"],
  [6, "http://www.webrtc.org/experiments/rtp-hdrext/video-content-type"],
  [7, "http://www.webrtc.org/experiments/rtp-hdrext/video-timing"],
  [8, "http://www.webrtc.org/experiments/rtp-hdrext/color-space"],
  [4, SDES_MID],
  [10, "urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id"],
  [11, "urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id"],
];

/** The extensions of one media line, carrying the ids the offer declares. */
export function headerExtensions(
  list: ReadonlyArray<readonly [number, string]>,
): RTCRtpHeaderExtensionParameters[] {
  return list.map(([id, uri]) => new RTCRtpHeaderExtensionParameters({ id, uri }));
}

/** Codecs, accepted extensions and the data channel limit of the peer connection. */
export function offerConfig(): Partial<PeerConfig> {
  return {
    codecs: {
      audio: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48_000,
          channels: 2,
          payloadType: OPUS_PAYLOAD_TYPE,
          rtcpFeedback: [useTWCC()],
          parameters: "minptime=10;useinbandfec=1",
        }),
      ],
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/H264",
          clockRate: 90_000,
          payloadType: H264_PAYLOAD_TYPE,
          rtcpFeedback: [useREMB(), useTWCC(), useFIR(), useNACK(), usePLI()],
          parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
        }),
        new RTCRtpCodecParameters({
          mimeType: "video/rtx",
          clockRate: 90_000,
          payloadType: RTX_PAYLOAD_TYPE,
          rtcpFeedback: [],
          parameters: `apt=${H264_PAYLOAD_TYPE}`,
        }),
      ],
    },
    // The library renumbers these; they only decide which answered extensions are kept.
    headerExtensions: {
      audio: headerExtensions(AUDIO_EXTENSIONS),
      video: headerExtensions(VIDEO_EXTENSIONS),
    },
    maxMessageSize: MAX_MESSAGE_SIZE,
  };
}

/**
 * The offer's stream naming, which the library's description model cannot set itself: the
 * session's `msid-semantic` names the media stream, and each source's ssrc lines repeat its
 * `msid`. Both survive the library's own parse of the local description.
 */
export function namedStreamOffer(sdp: string): string {
  const lines = sdp.split("\r\n");
  const named: string[] = [];
  let msid: string | undefined;
  for (const line of lines) {
    if (line.startsWith("m=")) msid = undefined;
    if (line.startsWith("a=msid-semantic:")) {
      named.push(`a=msid-semantic: WMS ${MEDIA_STREAM_ID}`);
      continue;
    }
    if (line.startsWith("a=msid:")) msid = line.slice("a=msid:".length);
    named.push(line);
    const cname = /^a=ssrc:(\d+) cname:/.exec(line);
    if (cname && msid) named.push(`a=ssrc:${cname[1]} msid:${msid}`);
  }
  return named.join("\r\n");
}
