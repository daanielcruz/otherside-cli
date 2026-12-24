import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { namedStreamOffer } from "../realtime-offer.ts";
import { createRealtimePeer, type RealtimePeer } from "../realtime-peer.ts";

let peer: RealtimePeer;
let offer: string[];

beforeAll(async () => {
  peer = createRealtimePeer();
  offer = (await peer.createOffer()).split("\r\n");
});
afterAll(async () => {
  await peer.close();
});

/** The lines of one media section, from its m= line up to the next. */
function section(kind: "audio" | "video" | "application"): string[] {
  const start = offer.findIndex((line) => line.startsWith(`m=${kind} `));
  const end = offer.findIndex((line, index) => index > start && line.startsWith("m="));
  return offer.slice(start, end === -1 ? undefined : end);
}
function matching(lines: string[], prefix: string): string[] {
  return lines.filter((line) => line.startsWith(prefix));
}

describe("offer", () => {
  test("names the media stream in the session", () => {
    expect(offer).toContain("a=msid-semantic: WMS skydive");
  });

  test("audio is Opus 111 with transport-cc feedback", () => {
    const audio = section("audio");
    expect(audio[0]).toMatch(/^m=audio \d+ UDP\/TLS\/RTP\/SAVPF 111$/);
    expect(matching(audio, "a=rtpmap:")).toEqual(["a=rtpmap:111 opus/48000/2"]);
    expect(matching(audio, "a=rtcp-fb:")).toEqual(["a=rtcp-fb:111 transport-cc"]);
    expect(matching(audio, "a=fmtp:")).toEqual(["a=fmtp:111 minptime=10;useinbandfec=1"]);
  });

  test("audio declares its four header extensions with their ids", () => {
    expect(matching(section("audio"), "a=extmap:")).toEqual([
      "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
      "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
      "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
      "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
    ]);
  });

  test("video is H.264 98 with its feedback set and rtx 99", () => {
    const video = section("video");
    expect(video[0]).toMatch(/^m=video \d+ UDP\/TLS\/RTP\/SAVPF 98 99$/);
    expect(matching(video, "a=rtpmap:")).toEqual([
      "a=rtpmap:98 H264/90000",
      "a=rtpmap:99 rtx/90000",
    ]);
    expect(matching(video, "a=rtcp-fb:")).toEqual([
      "a=rtcp-fb:98 goog-remb",
      "a=rtcp-fb:98 transport-cc",
      "a=rtcp-fb:98 ccm fir",
      "a=rtcp-fb:98 nack",
      "a=rtcp-fb:98 nack pli",
    ]);
    expect(matching(video, "a=fmtp:")).toEqual([
      "a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "a=fmtp:99 apt=98",
    ]);
  });

  test("video declares its eleven header extensions with their ids, in order", () => {
    expect(matching(section("video"), "a=extmap:").map((line) => line.split(" ")[0])).toEqual([
      "a=extmap:14",
      "a=extmap:2",
      "a=extmap:13",
      "a=extmap:3",
      "a=extmap:5",
      "a=extmap:6",
      "a=extmap:7",
      "a=extmap:8",
      "a=extmap:4",
      "a=extmap:10",
      "a=extmap:11",
    ]);
  });

  test("the video source and its retransmission source are one FID group", () => {
    const video = section("video");
    const [group] = matching(video, "a=ssrc-group:FID ");
    const [main, rtx] = group?.split(" ").slice(1) ?? [];
    expect(matching(video, `a=ssrc:${main} msid:`)).toEqual([`a=ssrc:${main} msid:skydive screen`]);
    expect(matching(video, `a=ssrc:${rtx} msid:`)).toEqual([`a=ssrc:${rtx} msid:skydive screen`]);
  });

  test("each track names the stream and its own id", () => {
    expect(matching(section("audio"), "a=msid:")).toEqual(["a=msid:skydive audio"]);
    expect(matching(section("video"), "a=msid:")).toEqual(["a=msid:skydive screen"]);
    expect(matching(section("audio"), "a=ssrc:").filter((line) => line.includes(" msid:"))).toEqual(
      [expect.stringMatching(/^a=ssrc:\d+ msid:skydive audio$/)],
    );
  });

  test("the data channel accepts 256 KiB messages", () => {
    expect(matching(section("application"), "a=max-message-size:")).toEqual([
      "a=max-message-size:262144",
    ]);
  });
});

describe("stream naming", () => {
  test("adds the msid to every cname line of a source and leaves other lines alone", () => {
    const named = namedStreamOffer(
      [
        "a=msid-semantic:WMS *",
        "m=video 9 UDP/TLS/RTP/SAVPF 98 99",
        "a=msid:skydive screen",
        "a=ssrc:1 cname:c",
        "a=ssrc:2 cname:c",
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
        "a=ssrc:3 cname:c",
      ].join("\r\n"),
    );
    expect(named.split("\r\n")).toEqual([
      "a=msid-semantic: WMS skydive",
      "m=video 9 UDP/TLS/RTP/SAVPF 98 99",
      "a=msid:skydive screen",
      "a=ssrc:1 cname:c",
      "a=ssrc:1 msid:skydive screen",
      "a=ssrc:2 cname:c",
      "a=ssrc:2 msid:skydive screen",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=ssrc:3 cname:c",
    ]);
  });
});
