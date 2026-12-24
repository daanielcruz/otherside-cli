//! Everything the audio process says goes through one writer thread, so an audio callback never
//! waits on the pipe: audio and status are offered and dropped when the cli is not reading,
//! replies and events wait for room.

use crate::protocol;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::Write;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::thread;

/// Frames waiting for the pipe: about two seconds of microphone audio.
const WAITING_FRAMES: usize = 256;

#[derive(Clone)]
pub struct Outbox {
    frames: SyncSender<Vec<u8>>,
}

impl Outbox {
    /// Starts the writer; the process ends at once when the cli stops reading for good.
    pub fn start(output: impl Write + Send + 'static) -> Self {
        let (frames, waiting) = mpsc::sync_channel(WAITING_FRAMES);
        thread::Builder::new()
            .name("otherside-audio-outbox".into())
            .spawn(move || write_all(output, waiting))
            .expect("the outbox thread starts");
        Self { frames }
    }

    /// For audio and status: dropped when the pipe is backed up, never waited for.
    pub fn offer(&self, frame: Vec<u8>) {
        if let Err(TrySendError::Disconnected(_)) = self.frames.try_send(frame) {
            crate::leave()
        }
    }

    /// For replies and events, which must arrive.
    pub fn send(&self, frame: Vec<u8>) {
        if self.frames.send(frame).is_err() {
            crate::leave()
        }
    }

    /// The reply to request `id`.
    pub fn answer(&self, id: u64, result: Result<Value, String>) {
        let reply = match result {
            Ok(value) => json!({ "id": id, "ok": true, "result": value }),
            Err(error) => json!({ "id": id, "ok": false, "error": error }),
        };
        self.send_json(protocol::REPLY, &reply);
    }

    pub fn send_json(&self, kind: u8, value: &impl Serialize) {
        match serde_json::to_vec(value) {
            Ok(payload) => self.send(protocol::frame(kind, &payload)),
            Err(error) => eprintln!("audio process: unwritable frame: {error}"),
        }
    }
}

fn write_all(mut output: impl Write, waiting: Receiver<Vec<u8>>) {
    for frame in waiting {
        if output
            .write_all(&frame)
            .and_then(|()| output.flush())
            .is_err()
        {
            crate::leave()
        }
    }
}
