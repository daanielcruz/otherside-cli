//! The frames between the cli and the audio process, both ways over the child's stdin and
//! stdout: `u32 LE length | u8 kind | payload`, where the length covers the kind and the payload.
//! Requests, replies and events are JSON; audio and status are little-endian binary.

use std::io::{self, Read};

/// cli → audio process: `{ id, method, params }`.
pub const REQUEST: u8 = 1;
/// cli → audio process: `u32 session | u8 flags | f32…` for the speaker.
/// `flags`: bit 0 = continuesReply, bit 1 = localTimeScaled.
pub const PLAY: u8 = 2;
/// cli → audio process: `u32 session` marking end of a reply stream so tails play immediately.
pub const FLUSH: u8 = 3;

pub const PLAY_FLAG_CONTINUES_REPLY: u8 = 1 << 0;
pub const PLAY_FLAG_LOCAL_TIME_SCALED: u8 = 1 << 1;

/// Status flags carried in `Status.flags`.
pub const STATUS_FLAG_REBUFFERING: u16 = 1 << 0;

/// audio process → cli: `{ id, ok, result?, error? }`.
pub const REPLY: u8 = 1;
/// audio process → cli: `{ event, session, … }`.
pub const EVENT: u8 = 2;
/// audio process → cli: `u32 session | f32…` from a conversation's microphone.
pub const MICROPHONE: u8 = 3;
/// audio process → cli: `u32 session | f32…` from a dictation capture.
pub const CAPTURE: u8 = 4;
/// audio process → cli, the heartbeat (42 bytes):
/// `u32 session | u32 clears | f64 received | u32 queued | f32 level | u32 stalled |
/// u32 underruns | u16 target_ms | u16 period_samples | u16 flags | u32 listing_stalled_ms`.
pub const STATUS: u8 = 5;

/// Longer than any frame the cli sends: one second of 48 kHz audio is 192 kB.
const LONGEST_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub struct Frame {
    pub kind: u8,
    pub payload: Vec<u8>,
}

/// The next whole frame, or an error once the cli has gone or sent something unreadable.
pub fn read_frame(input: &mut impl Read) -> io::Result<Frame> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    if length == 0 || length > LONGEST_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("a frame of {length} bytes"),
        ));
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    let payload = body.split_off(1);
    Ok(Frame {
        kind: body[0],
        payload,
    })
}

/// One frame, ready to write.
pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(5 + payload.len());
    bytes.extend_from_slice(&((payload.len() + 1) as u32).to_le_bytes());
    bytes.push(kind);
    bytes.extend_from_slice(payload);
    bytes
}

/// A frame of samples for one session: `u32 session | f32…`.
pub fn samples_frame(kind: u8, session: u32, samples: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(9 + samples.len() * 4);
    bytes.extend_from_slice(&((samples.len() * 4 + 5) as u32).to_le_bytes());
    bytes.push(kind);
    bytes.extend_from_slice(&session.to_le_bytes());
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    bytes
}

pub fn session_of(payload: &[u8]) -> Option<u32> {
    let bytes: [u8; 4] = payload.get(..4)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

pub fn samples_of(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// What the speaker's queue holds, as the status frame carries it.
pub struct Status {
    pub session: u32,
    pub clears: u32,
    /// Samples ever received for the session's speaker, whether they fit or not.
    pub received: u64,
    pub queued: u32,
    pub level: f32,
    pub stalled_ms: u32,
    pub underruns: u32,
    pub target_ms: u16,
    pub period_samples: u16,
    pub flags: u16,
    pub listing_stalled_ms: u32,
}

pub fn status_frame(status: &Status) -> Vec<u8> {
    let mut payload = Vec::with_capacity(42);
    payload.extend_from_slice(&status.session.to_le_bytes());
    payload.extend_from_slice(&status.clears.to_le_bytes());
    payload.extend_from_slice(&(status.received as f64).to_le_bytes());
    payload.extend_from_slice(&status.queued.to_le_bytes());
    payload.extend_from_slice(&status.level.to_le_bytes());
    payload.extend_from_slice(&status.stalled_ms.to_le_bytes());
    payload.extend_from_slice(&status.underruns.to_le_bytes());
    payload.extend_from_slice(&status.target_ms.to_le_bytes());
    payload.extend_from_slice(&status.period_samples.to_le_bytes());
    payload.extend_from_slice(&status.flags.to_le_bytes());
    payload.extend_from_slice(&status.listing_stalled_ms.to_le_bytes());
    frame(STATUS, &payload)
}

#[cfg(test)]
mod tests {
    use super::{
        frame, read_frame, samples_frame, samples_of, session_of, status_frame, Status, MICROPHONE,
        REQUEST, STATUS, STATUS_FLAG_REBUFFERING,
    };

    #[test]
    fn a_status_frame_encodes_all_42_bytes() {
        let bytes = status_frame(&Status {
            session: 3,
            clears: 2,
            received: 4_800,
            queued: 960,
            level: 0.25,
            stalled_ms: 12,
            underruns: 4,
            target_ms: 180,
            period_samples: 512,
            flags: STATUS_FLAG_REBUFFERING,
            listing_stalled_ms: 9_500,
        });
        let read = read_frame(&mut bytes.as_slice()).unwrap();
        assert_eq!(read.kind, STATUS);
        assert_eq!(read.payload.len(), 42);
        assert_eq!(u32::from_le_bytes(read.payload[28..32].try_into().unwrap()), 4);
        assert_eq!(u16::from_le_bytes(read.payload[32..34].try_into().unwrap()), 180);
        assert_eq!(u16::from_le_bytes(read.payload[34..36].try_into().unwrap()), 512);
        assert_eq!(
            u16::from_le_bytes(read.payload[36..38].try_into().unwrap()),
            STATUS_FLAG_REBUFFERING
        );
        assert_eq!(
            u32::from_le_bytes(read.payload[38..42].try_into().unwrap()),
            9_500
        );
    }

    #[test]
    fn a_written_frame_reads_back_whole() {
        let bytes = frame(REQUEST, b"{\"id\":1}");
        let read = read_frame(&mut bytes.as_slice()).unwrap();
        assert_eq!(read.kind, REQUEST);
        assert_eq!(read.payload, b"{\"id\":1}");
    }

    #[test]
    fn a_samples_frame_carries_its_session_then_its_samples() {
        let bytes = samples_frame(MICROPHONE, 7, &[0.5, -0.25]);
        let read = read_frame(&mut bytes.as_slice()).unwrap();
        assert_eq!(read.kind, MICROPHONE);
        assert_eq!(session_of(&read.payload), Some(7));
        assert_eq!(samples_of(&read.payload[4..]), vec![0.5, -0.25]);
    }

    #[test]
    fn refuses_an_empty_or_oversized_frame() {
        assert!(read_frame(&mut [0u8, 0, 0, 0].as_slice()).is_err());
        assert!(read_frame(&mut [0xffu8, 0xff, 0xff, 0x7f, 1].as_slice()).is_err());
    }

    #[test]
    fn a_cut_frame_is_an_error() {
        let bytes = frame(REQUEST, b"{\"id\":1}");
        assert!(read_frame(&mut &bytes[..bytes.len() - 1]).is_err());
    }
}
