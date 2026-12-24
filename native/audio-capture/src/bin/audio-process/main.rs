//! The audio process: every call into the system's audio (devices, streams, the echo canceller)
//! runs here, in a child of the cli, never in the cli itself. A call that hangs inside the audio
//! system hangs this process alone; the cli sees the missed reply or the stalled heartbeat, kills
//! it and starts another. It reads frames on stdin and writes frames on stdout (`protocol.rs`),
//! and leaves at once when stdin closes: the cli has gone.

mod canceller;
mod capture;
mod capture_dsp;
mod devices;
mod outbox;
mod playout;
mod protocol;
mod queue;
mod streams;
mod voice_io;
mod watchdog;
mod wsola;

use outbox::Outbox;
use serde::Deserialize;
use serde_json::json;
use std::io::{self, BufReader};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;
use voice_io::{OpenRequest, SpeakerSlot};
use watchdog::{Busy, Watchdog};

/// The heartbeat while a conversation plays: often enough that the cli's view of the speaker
/// queue is never more than a few milliseconds old.
const SPEAKING_HEARTBEAT: Duration = Duration::from_millis(5);
const IDLE_HEARTBEAT: Duration = Duration::from_millis(250);

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "camelCase")]
enum Method {
    Open(OpenRequest),
    Microphone {
        session: u32,
        open: bool,
    },
    Close {
        session: u32,
    },
    Clear {
        session: u32,
    },
    List {},
    StartCapture {
        session: u32,
        device: Option<String>,
    },
    StopCapture {
        session: u32,
    },
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    method: Method,
}

/// Ends the process now, whatever any thread is inside: nothing here is worth waiting for once
/// the cli has gone, and a thread stuck in the audio system would never let a clean exit finish.
pub fn leave() -> ! {
    // SAFETY: `_exit` only ends the process; it runs no handler that could take a lock.
    unsafe { libc::_exit(0) }
}

struct Threads {
    outbox: Outbox,
    speaker: SpeakerSlot,
    voice: Sender<voice_io::Command>,
    capture: Sender<capture::Command>,
    listing: Sender<u64>,
}

impl Threads {
    fn dispatch(&self, request: Request) {
        let id = request.id;
        let sent = match request.method {
            Method::Open(open) => self.voice.send(voice_io::Command::Open(id, open)).is_ok(),
            Method::Microphone { session, open } => self
                .voice
                .send(voice_io::Command::SetMicrophone { id, session, open })
                .is_ok(),
            Method::Close { session } => self
                .voice
                .send(voice_io::Command::Close { id, session })
                .is_ok(),
            Method::Clear { session } => {
                // Answered here, at once: a clear must never wait behind a device opening.
                let dropped = self.speaker.clear(session);
                self.outbox.answer(id, Ok(json!({ "dropped": dropped })));
                true
            }
            Method::List {} => self.listing.send(id).is_ok(),
            Method::StartCapture { session, device } => self
                .capture
                .send(capture::Command::Start {
                    id,
                    session,
                    device,
                })
                .is_ok(),
            Method::StopCapture { session } => self
                .capture
                .send(capture::Command::Stop { id, session })
                .is_ok(),
        };
        if !sent {
            self.outbox
                .answer(id, Err("the audio process is stopping".into()));
        }
    }

    fn receive(&self, frame: protocol::Frame) {
        match frame.kind {
            protocol::PLAY => self.speaker.play(&frame.payload),
            protocol::FLUSH => {
                if let Some(session) = protocol::session_of(&frame.payload) {
                    self.speaker.flush(session);
                }
            }
            protocol::REQUEST => match serde_json::from_slice::<Request>(&frame.payload) {
                Ok(request) => self.dispatch(request),
                Err(error) => eprintln!("audio process: unreadable request: {error}"),
            },
            kind => eprintln!("audio process: unknown frame kind {kind}"),
        }
    }
}

fn start_listing(outbox: Outbox, busy: Busy) -> Sender<u64> {
    let (requests, received) = mpsc::channel::<u64>();
    thread::Builder::new()
        .name("otherside-audio-listing".into())
        .spawn(move || {
            for id in received {
                let devices = busy.during(devices::list);
                outbox.answer(id, serde_json::to_value(devices).map_err(|e| e.to_string()));
            }
        })
        .expect("the listing thread starts");
    requests
}

fn start_heartbeat(outbox: Outbox, speaker: SpeakerSlot, watchdog: Watchdog, listing_busy: Busy) {
    thread::Builder::new()
        .name("otherside-audio-heartbeat".into())
        .spawn(move || loop {
            let mut status = speaker.status();
            status.stalled_ms = watchdog.stalled_ms();
            status.listing_stalled_ms = listing_busy.stalled_ms();
            let interval = if status.session == 0 {
                IDLE_HEARTBEAT
            } else {
                SPEAKING_HEARTBEAT
            };
            outbox.offer(protocol::status_frame(&status));
            thread::sleep(interval);
        })
        .expect("the heartbeat thread starts");
}

fn main() {
    std::panic::set_hook(Box::new(|panic| {
        eprintln!("audio process: {panic}");
        // SAFETY: as in `leave`; a panicked device thread leaves nothing worth unwinding for.
        unsafe { libc::_exit(70) }
    }));
    let outbox = Outbox::start(io::stdout());
    let speaker = SpeakerSlot::default();
    let mut watchdog = Watchdog::default();
    // Track device listing stalls separately so a slow enumeration never kills an active call.
    let listing_busy = Busy::default();
    let threads = Threads {
        voice: voice_io::start(outbox.clone(), watchdog.watch(), speaker.clone()),
        capture: capture::start(outbox.clone(), watchdog.watch()),
        listing: start_listing(outbox.clone(), listing_busy.clone()),
        outbox: outbox.clone(),
        speaker: speaker.clone(),
    };
    start_heartbeat(outbox, speaker, watchdog, listing_busy);
    let mut input = BufReader::new(io::stdin().lock());
    while let Ok(frame) = protocol::read_frame(&mut input) {
        threads.receive(frame);
    }
    leave();
}
