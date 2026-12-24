//! Dictation capture: one microphone stream at the device's own rate, mono. One thread owns it
//! and takes the cli's requests in order.

use crate::devices::{self, Direction};
use crate::outbox::Outbox;
use crate::protocol;
use crate::streams;
use crate::watchdog::Busy;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::Stream;
use serde_json::json;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

pub enum Command {
    Start {
        id: u64,
        session: u32,
        device: Option<String>,
    },
    Stop {
        id: u64,
        session: u32,
    },
}

fn capture_device(device_id: Option<&str>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let Some(id) = device_id else {
        return host
            .default_input_device()
            .ok_or_else(|| "no default microphone is available".into());
    };
    // A saved microphone that is away gives way to the system default.
    devices::open(&host, Direction::Input, Some(id)).map(|opened| opened.device)
}

fn open(outbox: &Outbox, session: u32, device_id: Option<&str>) -> Result<(Stream, u32), String> {
    let device = capture_device(device_id)?;
    let supported = device
        .default_input_config()
        .map_err(|error| error.to_string())?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let samples = outbox.clone();
    let failures = outbox.clone();
    let stream = streams::build_input(
        &device,
        &config,
        format,
        config.sample_rate,
        move |mono| samples.offer(protocol::samples_frame(protocol::CAPTURE, session, mono)),
        move |error| {
            failures.send_json(
                protocol::EVENT,
                &json!({ "event": "captureError", "session": session, "message": error.to_string() }),
            )
        },
    )?;
    stream.play().map_err(|error| error.to_string())?;
    Ok((stream, config.sample_rate))
}

fn run(outbox: Outbox, busy: Busy, commands: Receiver<Command>) {
    let mut active: Option<(u32, Stream)> = None;
    for command in commands {
        match command {
            Command::Start {
                id,
                session,
                device,
            } => busy.during(|| {
                active = None;
                let opened = open(&outbox, session, device.as_deref()).map(|(stream, rate)| {
                    active = Some((session, stream));
                    json!({ "sampleRate": rate })
                });
                outbox.answer(id, opened);
            }),
            Command::Stop { id, session } => busy.during(|| {
                if active.as_ref().map(|(current, _)| *current) == Some(session) {
                    active = None;
                }
                outbox.answer(id, Ok(serde_json::Value::Null));
            }),
        }
    }
}

/// Starts the capture thread; what it is sent runs there, in order.
pub fn start(outbox: Outbox, busy: Busy) -> Sender<Command> {
    let (commands, received) = mpsc::channel();
    thread::Builder::new()
        .name("otherside-audio-capture".into())
        .spawn(move || run(outbox, busy, received))
        .expect("the capture thread starts");
    commands
}
