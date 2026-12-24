//! One conversation's microphone and speaker, opened together so a canceller sees both. One
//! thread owns them and takes the cli's requests in order; only it ever calls the audio system,
//! so a call that never returns stalls this thread alone, and the cli's timeout ends the process.

use crate::canceller::{self, Canceller};
use crate::capture_dsp::InputDsp;
use crate::devices::{self, AudioDeviceInfo, Direction};
use crate::outbox::Outbox;
use crate::playout::{PlayoutShared, FEEDER_WAIT_INTERVAL};
use crate::protocol::{
    self, Status, PLAY_FLAG_CONTINUES_REPLY, PLAY_FLAG_LOCAL_TIME_SCALED, STATUS_FLAG_REBUFFERING,
};
#[cfg(target_os = "macos")]
use crate::queue::OutputPath;
use crate::queue::{HwRing, LEVEL_WINDOW_MILLISECONDS};
use crate::streams;
use crate::watchdog::Busy;
use cpal::traits::StreamTrait;
use cpal::{Host, Stream, StreamError};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const VOICE_RATE: u32 = 48_000;
#[cfg(target_os = "windows")]
const CAPTURE_DSP_RATE: u32 = 16_000;
const DEVICE_CHECK_INTERVAL: Duration = Duration::from_secs(1);
#[cfg(target_os = "macos")]
const VPIO_START_GRACE: Duration = Duration::from_millis(1_500);
#[cfg(target_os = "macos")]
const MAX_VPIO_REBUILDS: u32 = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    pub session: u32,
    pub input: Option<String>,
    pub output: Option<String>,
    pub echo_cancellation: bool,
    pub queue_limit_milliseconds: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    input_rate: u32,
    output_rate: u32,
    echo_cancellation: bool,
}

pub enum Command {
    Open(u64, OpenRequest),
    SetMicrophone {
        id: u64,
        session: u32,
        open: bool,
    },
    Close {
        id: u64,
        session: u32,
    },
    DeviceLost {
        session: u32,
        direction: Direction,
        epoch: u64,
    },
}

/// The open session's speaker playout engine, where the reader puts what the cli plays.
pub struct Speaker {
    session: u32,
    playout: Arc<PlayoutShared>,
}

/// Shared by the reader (play, flush, clear), the voice thread (open, close) and the heartbeat.
#[derive(Clone, Default)]
pub struct SpeakerSlot(Arc<Mutex<Option<Arc<Speaker>>>>);

impl SpeakerSlot {
    fn held(&self) -> MutexGuard<'_, Option<Arc<Speaker>>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn current(&self, session: u32) -> Option<Arc<Speaker>> {
        self.held()
            .as_ref()
            .filter(|speaker| speaker.session == session)
            .cloned()
    }

    /// `u32 session | u8 flags | f32…`: queued when the session is the open one.
    pub fn play(&self, payload: &[u8]) {
        let (Some(session), Some(&flags)) = (protocol::session_of(payload), payload.get(4)) else {
            return;
        };
        if let Some(speaker) = self.current(session) {
            let samples = protocol::samples_of(&payload[5..]);
            let continues_reply = flags & PLAY_FLAG_CONTINUES_REPLY != 0;
            let local_time_scaled = flags & PLAY_FLAG_LOCAL_TIME_SCALED != 0;
            speaker
                .playout
                .push(&samples, continues_reply, local_time_scaled);
        }
    }

    /// Marks end of a reply stream so buffered tails play out without waiting for prefill.
    pub fn flush(&self, session: u32) {
        if let Some(speaker) = self.current(session) {
            speaker.playout.flush();
        }
    }

    /// Drops what the session's speaker has queued; returns input-equivalent unplayed samples.
    pub fn clear(&self, session: u32) -> usize {
        let Some(speaker) = self.current(session) else {
            return 0;
        };
        speaker.playout.clear()
    }

    /// The open speaker's state for the heartbeat; session 0 while none is open. The heartbeat
    /// adds how long a device thread has stalled.
    pub fn status(&self) -> Status {
        match self.held().as_ref() {
            Some(speaker) => {
                let snapshot = speaker.playout.status();
                Status {
                    session: speaker.session,
                    clears: snapshot.clears,
                    received: snapshot.received,
                    queued: snapshot.queued,
                    level: snapshot.level,
                    stalled_ms: 0,
                    underruns: snapshot.underruns,
                    target_ms: snapshot.target_ms,
                    period_samples: snapshot.period_samples,
                    flags: if snapshot.rebuffering {
                        STATUS_FLAG_REBUFFERING
                    } else {
                        0
                    },
                    listing_stalled_ms: 0,
                }
            }
            None => Status {
                session: 0,
                clears: 0,
                received: 0,
                queued: 0,
                level: 0.0,
                stalled_ms: 0,
                underruns: 0,
                target_ms: 0,
                period_samples: 0,
                flags: 0,
                listing_stalled_ms: 0,
            },
        }
    }

    fn set(&self, speaker: Option<Arc<Speaker>>) {
        *self.held() = speaker;
    }
}

struct Events {
    outbox: Outbox,
    session: u32,
}

impl Events {
    fn deliver(&self, samples: &[f32]) {
        self.outbox.offer(protocol::samples_frame(
            protocol::MICROPHONE,
            self.session,
            samples,
        ));
    }

    fn fell_back(&self, direction: Direction, device: &AudioDeviceInfo) {
        self.outbox.send_json(
            protocol::EVENT,
            &json!({
                "event": "fallback",
                "session": self.session,
                "direction": direction.label(),
                "device": device,
            }),
        );
    }

    fn failed(&self, message: String) {
        self.outbox.send_json(
            protocol::EVENT,
            &json!({ "event": "error", "session": self.session, "message": message }),
        );
    }
}

#[cfg(target_os = "macos")]
trait JoinedUnit: Send {
    fn set_muted(&mut self, muted: bool) -> Result<(), String>;
    fn is_running(&self) -> bool;
}

#[cfg(target_os = "macos")]
impl JoinedUnit for canceller::voice_processing::VoiceUnit {
    fn set_muted(&mut self, muted: bool) -> Result<(), String> {
        self.set_muted(muted)
    }

    fn is_running(&self) -> bool {
        self.is_running()
    }
}

// Each variant is held only to keep its device running; dropping it releases the device.
#[allow(dead_code)]
enum InputPath {
    Stream(Stream),
    #[cfg(target_os = "windows")]
    CaptureDsp(canceller::capture_dsp::CaptureDsp),
    #[cfg(target_os = "macos")]
    Joined(Box<dyn JoinedUnit>),
}

struct Media {
    input: Option<InputPath>,
    #[allow(dead_code)]
    output: Option<Stream>,
}

struct Engine {
    host: Host,
    canceller: Canceller,
    speaker: Arc<Speaker>,
    feeder: Option<JoinHandle<()>>,
    events: Arc<Events>,
    commands: Sender<Command>,
    input_rate: u32,
    output_rate: u32,
    /// The device each side uses now: the one named, or the default after a fallback or move.
    input: AudioDeviceInfo,
    output: AudioDeviceInfo,
    /// Explicit device selections; `None` tracks the system default silently.
    input_requested: Option<String>,
    output_requested: Option<String>,
    input_epoch: Arc<AtomicU64>,
    output_epoch: Arc<AtomicU64>,
    mic_muted: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    vpio_started_at: Option<Instant>,
    #[cfg(target_os = "macos")]
    vpio_rebuilds: u32,
    input_open: bool,
    media: Option<Media>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.speaker.playout.shutdown.store(true, Ordering::Release);
        self.speaker.playout.wake.notify_all();
        if let Some(feeder) = self.feeder.take() {
            let _ = feeder.join();
        }
    }
}

fn spawn_feeder(playout: Arc<PlayoutShared>) -> JoinHandle<()> {
    thread::Builder::new()
        .name("otherside-voice-playout".into())
        .spawn(move || {
            let mut controller = playout.lock();
            while !playout.shutdown.load(Ordering::Acquire) {
                controller.feeder_step(Instant::now());
                let (guard, _) = playout
                    .wake
                    .wait_timeout(controller, FEEDER_WAIT_INTERVAL)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                controller = guard;
            }
        })
        .expect("the playout feeder thread starts")
}

fn choose_canceller(host: &Host, request: &OpenRequest) -> Canceller {
    if !request.echo_cancellation {
        return Canceller::Off;
    }
    #[cfg(target_os = "macos")]
    if canceller::voice_processing::available() {
        return Canceller::VoiceProcessing;
    }
    #[cfg(target_os = "windows")]
    if canceller::capture_dsp::available() {
        return Canceller::CaptureDsp;
    }
    if cfg!(target_os = "linux") && request.input.is_none() && request.output.is_none() {
        let inputs = devices::list_direction(host, Direction::Input);
        let outputs = devices::list_direction(host, Direction::Output);
        if let Some((input, output)) = canceller::echo_cancel_pair(&inputs, &outputs) {
            return Canceller::SoundServerDevices { input, output };
        }
    }
    let _ = host;
    Canceller::Off
}

fn device_lost_reporter(
    commands: &Sender<Command>,
    session: u32,
    direction: Direction,
    epoch: u64,
    current_epoch: Arc<AtomicU64>,
) -> impl FnMut(StreamError) + Send + 'static {
    let commands = commands.clone();
    move |error| {
        if matches!(
            error,
            StreamError::DeviceNotAvailable | StreamError::StreamInvalidated
        ) && current_epoch.load(Ordering::Acquire) == epoch
        {
            let _ = commands.send(Command::DeviceLost {
                session,
                direction,
                epoch,
            });
        }
    }
}

fn deliver_conditioned(
    events: Arc<Events>,
    mic_muted: Arc<AtomicBool>,
    input_rate: u32,
    with_vpio: bool,
) -> impl FnMut(&[f32]) + Send + 'static {
    let mut dsp = InputDsp::new(input_rate, with_vpio);
    let mut processed = Vec::with_capacity(4_096);
    move |samples| {
        if mic_muted.load(Ordering::Acquire) {
            return;
        }
        dsp.process_into(samples, &mut processed);
        if !processed.is_empty() {
            events.deliver(&processed);
        }
    }
}

impl Engine {
    fn start(
        request: OpenRequest,
        outbox: &Outbox,
        commands: Sender<Command>,
    ) -> Result<(Self, Vec<(Direction, AudioDeviceInfo)>), String> {
        let host = cpal::default_host();
        let canceller = choose_canceller(&host, &request);
        let (input_request, output_request) = match &canceller {
            Canceller::SoundServerDevices { input, output } => {
                (Some(input.clone()), Some(output.clone()))
            }
            _ => (request.input.clone(), request.output.clone()),
        };
        let input = devices::open(&host, Direction::Input, input_request.as_deref())?;
        let output = devices::open(&host, Direction::Output, output_request.as_deref())?;
        let input_requested =
            (input_request.is_some() && !input.fell_back).then(|| input.info.id.clone());
        let output_requested =
            (output_request.is_some() && !output.fell_back).then(|| output.info.id.clone());
        let (output_config, _) =
            streams::config_near(&output.device, Direction::Output, VOICE_RATE)?;
        let input_rate = match &canceller {
            #[cfg(target_os = "macos")]
            Canceller::VoiceProcessing => VOICE_RATE,
            #[cfg(target_os = "windows")]
            Canceller::CaptureDsp => CAPTURE_DSP_RATE,
            _ => {
                streams::config_near(&input.device, Direction::Input, VOICE_RATE)?
                    .0
                    .sample_rate
            }
        };
        let output_rate = output_config.sample_rate;
        let capacity =
            (u64::from(request.queue_limit_milliseconds) * u64::from(output_rate) / 1000) as usize;
        let fallbacks = [(Direction::Input, &input), (Direction::Output, &output)]
            .into_iter()
            .filter(|(_, opened)| opened.fell_back)
            .map(|(direction, opened)| (direction, opened.info.clone()))
            .collect();
        let hw_ring = Arc::new(HwRing::new(
            output_rate,
            (output_rate * LEVEL_WINDOW_MILLISECONDS / 1000) as usize,
        ));
        let playout = Arc::new(PlayoutShared::new(hw_ring, capacity));
        let feeder = spawn_feeder(Arc::clone(&playout));
        let speaker = Arc::new(Speaker {
            session: request.session,
            playout,
        });
        let mut engine = Self {
            host,
            canceller,
            speaker,
            feeder: Some(feeder),
            events: Arc::new(Events {
                outbox: outbox.clone(),
                session: request.session,
            }),
            commands,
            input_rate,
            output_rate,
            input: input.info,
            output: output.info,
            input_requested,
            output_requested,
            input_epoch: Arc::new(AtomicU64::new(0)),
            output_epoch: Arc::new(AtomicU64::new(0)),
            mic_muted: Arc::new(AtomicBool::new(true)),
            #[cfg(target_os = "macos")]
            vpio_started_at: None,
            #[cfg(target_os = "macos")]
            vpio_rebuilds: 0,
            input_open: false,
            media: None,
        };
        engine.media = Some(engine.build_separate_media()?);
        Ok((engine, fallbacks))
    }

    fn session(&self) -> u32 {
        self.events.session
    }

    fn epoch_for(&self, direction: Direction) -> u64 {
        match direction {
            Direction::Input => self.input_epoch.load(Ordering::Acquire),
            Direction::Output => self.output_epoch.load(Ordering::Acquire),
        }
    }

    fn bump_media_epochs(&self) {
        self.input_epoch.fetch_add(1, Ordering::AcqRel);
        self.output_epoch.fetch_add(1, Ordering::AcqRel);
    }

    fn opened(&self) -> Opened {
        Opened {
            input_rate: self.input_rate,
            output_rate: self.output_rate,
            echo_cancellation: self.canceller != Canceller::Off,
        }
    }

    fn device(&self, direction: Direction) -> Result<cpal::Device, String> {
        let current = match direction {
            Direction::Input => &self.input,
            Direction::Output => &self.output,
        };
        let opened = devices::open(&self.host, direction, Some(&current.id))?;
        if opened.fell_back {
            return Err(format!("the {} device went away", direction.label()));
        }
        Ok(opened.device)
    }

    fn build_output(&self) -> Result<Stream, String> {
        let device = self.device(Direction::Output)?;
        let (config, format) = streams::config_near(&device, Direction::Output, self.output_rate)?;
        let epoch = self.output_epoch.load(Ordering::Acquire);
        let reporter = device_lost_reporter(
            &self.commands,
            self.session(),
            Direction::Output,
            epoch,
            Arc::clone(&self.output_epoch),
        );
        let queue = Arc::clone(&self.speaker.playout.hw_ring);
        let stream = streams::build_output(&device, &config, format, queue, reporter)?;
        stream.play().map_err(|error| error.to_string())?;
        Ok(stream)
    }

    fn build_separate_input(&self) -> Result<InputPath, String> {
        let events = Arc::clone(&self.events);
        #[cfg(target_os = "windows")]
        if self.canceller == Canceller::CaptureDsp {
            let failures = Arc::clone(&self.events);
            let deliver = deliver_conditioned(
                events,
                Arc::clone(&self.mic_muted),
                self.input_rate,
                false,
            );
            let dsp = canceller::capture_dsp::CaptureDsp::start(
                &self.input.id,
                &self.output.id,
                deliver,
                move |message| failures.failed(message),
            )?;
            return Ok(InputPath::CaptureDsp(dsp));
        }
        let device = self.device(Direction::Input)?;
        let (config, format) = streams::config_near(&device, Direction::Input, self.input_rate)?;
        let epoch = self.input_epoch.load(Ordering::Acquire);
        let reporter = device_lost_reporter(
            &self.commands,
            self.session(),
            Direction::Input,
            epoch,
            Arc::clone(&self.input_epoch),
        );
        let deliver = deliver_conditioned(
            events,
            Arc::clone(&self.mic_muted),
            self.input_rate,
            false,
        );
        let stream = streams::build_input(
            &device,
            &config,
            format,
            self.input_rate,
            deliver,
            reporter,
        )?;
        stream.play().map_err(|error| error.to_string())?;
        Ok(InputPath::Stream(stream))
    }

    #[cfg(target_os = "macos")]
    fn open_vpio(&self) -> Result<Box<dyn JoinedUnit>, String> {
        let deliver = deliver_conditioned(
            Arc::clone(&self.events),
            Arc::clone(&self.mic_muted),
            self.input_rate,
            true,
        );
        let unit = canceller::voice_processing::open(
            self.input_requested.as_deref(),
            self.output_requested.as_deref(),
            self.input_rate,
            self.output_rate,
            Arc::clone(&self.speaker.playout.hw_ring),
            Arc::clone(&self.mic_muted),
            deliver,
        )?;
        Ok(Box::new(unit))
    }

    fn build_separate_media(&self) -> Result<Media, String> {
        // The separate output plays whenever the duplex unit is not active.
        #[cfg(target_os = "macos")]
        self.speaker.playout.hw_ring.select_output(OutputPath::Separate);
        let output = self.build_output()?;
        let input = self
            .input_open
            .then(|| self.build_separate_input())
            .transpose()?;
        Ok(Media {
            input,
            output: Some(output),
        })
    }

    fn clear_media(&mut self) {
        self.bump_media_epochs();
        self.media = None;
    }

    #[cfg(target_os = "macos")]
    fn is_joined_active(&self) -> bool {
        matches!(
            self.media.as_ref().and_then(|media| media.input.as_ref()),
            Some(InputPath::Joined(_))
        )
    }

    #[cfg(not(target_os = "macos"))]
    fn is_joined_active(&self) -> bool {
        false
    }

    #[cfg(target_os = "macos")]
    fn build_joined_or_separate(
        &mut self,
        open_vpio: impl FnOnce(&Self) -> Result<Box<dyn JoinedUnit>, String>,
        build_separate: impl FnOnce(&Self) -> Result<Media, String>,
    ) -> Result<Media, String> {
        // Drop any separate output stream before opening VoiceProcessingIO so Bluetooth rate
        // transitions cannot leave a stale cpal stream running.
        self.clear_media();
        match open_vpio(self) {
            Ok(mut unit) => {
                if !self.input_open {
                    let _ = unit.set_muted(true);
                }
                self.speaker
                    .playout
                    .hw_ring
                    .select_output(OutputPath::Joined);
                self.vpio_started_at = Some(Instant::now());
                Ok(Media {
                    input: Some(InputPath::Joined(unit)),
                    output: None,
                })
            }
            Err(_) => {
                self.canceller = Canceller::Off;
                self.vpio_started_at = None;
                self.speaker
                    .playout
                    .hw_ring
                    .select_output(OutputPath::Separate);
                build_separate(self)
            }
        }
    }

    fn build_media(&mut self, keep_joined: bool) -> Result<Media, String> {
        #[cfg(target_os = "macos")]
        if self.canceller == Canceller::VoiceProcessing && (self.input_open || keep_joined) {
            return self.build_joined_or_separate(Self::open_vpio, Self::build_separate_media);
        }
        let _ = keep_joined;
        self.clear_media();
        self.build_separate_media()
    }

    #[cfg(target_os = "macos")]
    fn set_input_with(
        &mut self,
        open: bool,
        open_vpio: impl FnOnce(&Self) -> Result<Box<dyn JoinedUnit>, String>,
        build_separate: impl FnOnce(&Self) -> Result<Media, String>,
    ) -> Result<(), String> {
        if open == self.input_open {
            return Ok(());
        }
        if !open {
            self.mic_muted.store(true, Ordering::Release);
            self.input_open = false;
            if let Some(media) = &mut self.media {
                if let Some(InputPath::Joined(unit)) = &mut media.input {
                    let _ = unit.set_muted(true);
                } else {
                    self.input_epoch.fetch_add(1, Ordering::AcqRel);
                    media.input = None;
                }
            }
            return Ok(());
        }
        // Recovery must not reopen a microphone muted while the devices were unavailable.
        if self.media.is_none() {
            return Err("the audio devices are unavailable".into());
        }
        if let Some(InputPath::Joined(unit)) = self
            .media
            .as_mut()
            .and_then(|media| media.input.as_mut())
        {
            if unit.is_running() {
                let _ = unit.set_muted(false);
                self.mic_muted.store(false, Ordering::Release);
                self.input_open = true;
                return Ok(());
            }
            // Rebuild a halted unit before clearing mic_muted so unmute receives fresh frames.
            self.input_open = true;
            match self.build_joined_or_separate(open_vpio, build_separate) {
                Ok(media) => {
                    self.media = Some(media);
                    self.mic_muted.store(false, Ordering::Release);
                    return Ok(());
                }
                Err(error) => {
                    self.input_open = false;
                    self.mic_muted.store(true, Ordering::Release);
                    return Err(error);
                }
            }
        }
        if self.canceller == Canceller::VoiceProcessing {
            self.input_open = true;
            match self.build_joined_or_separate(open_vpio, build_separate) {
                Ok(media) => {
                    self.media = Some(media);
                    self.mic_muted.store(false, Ordering::Release);
                    return Ok(());
                }
                Err(error) => {
                    self.input_open = false;
                    self.mic_muted.store(true, Ordering::Release);
                    return Err(error);
                }
            }
        }
        self.input_epoch.fetch_add(1, Ordering::AcqRel);
        self.mic_muted.store(false, Ordering::Release);
        match self.build_separate_input() {
            Ok(input) => {
                if let Some(media) = &mut self.media {
                    media.input = Some(input);
                }
                self.input_open = true;
                Ok(())
            }
            Err(error) => {
                self.mic_muted.store(true, Ordering::Release);
                Err(error)
            }
        }
    }

    fn set_input(&mut self, open: bool) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            return self.set_input_with(open, Self::open_vpio, Self::build_separate_media);
        }
        #[cfg(not(target_os = "macos"))]
        {
            if open == self.input_open {
                return Ok(());
            }
            if !open {
                self.mic_muted.store(true, Ordering::Release);
                self.input_open = false;
                if let Some(media) = &mut self.media {
                    self.input_epoch.fetch_add(1, Ordering::AcqRel);
                    media.input = None;
                }
                return Ok(());
            }
            if self.media.is_none() {
                return Err("the audio devices are unavailable".into());
            }
            self.input_epoch.fetch_add(1, Ordering::AcqRel);
            self.mic_muted.store(false, Ordering::Release);
            match self.build_separate_input() {
                Ok(input) => {
                    if let Some(media) = &mut self.media {
                        media.input = Some(input);
                    }
                    self.input_open = true;
                    Ok(())
                }
                Err(error) => {
                    self.mic_muted.store(true, Ordering::Release);
                    Err(error)
                }
            }
        }
    }

    fn is_listening_device(&self, direction: Direction) -> bool {
        direction == Direction::Output || self.input_open || self.is_joined_active()
    }

    /// Moves a side whose device went away to the system default; notifies only if it was pinned.
    fn fall_back(&mut self, direction: Direction) {
        if !self.is_listening_device(direction) {
            return;
        }
        let was_pinned = match direction {
            Direction::Input => self.input_requested.is_some(),
            Direction::Output => self.output_requested.is_some(),
        };
        let default = match devices::open(&self.host, direction, None) {
            Ok(opened) => opened.info,
            Err(message) => {
                self.clear_media();
                self.events.failed(message);
                return;
            }
        };
        match direction {
            Direction::Input => {
                self.input = default.clone();
                self.input_requested = None;
            }
            Direction::Output => {
                self.output = default.clone();
                self.output_requested = None;
            }
        }
        let keep_joined = self.is_joined_active();
        self.clear_media();
        match self.build_media(keep_joined) {
            Ok(media) => {
                self.media = Some(media);
                if was_pinned {
                    self.events.fell_back(direction, &default);
                }
            }
            Err(message) => self.events.failed(message),
        }
    }

    #[cfg(target_os = "macos")]
    fn check_joined_running(
        &mut self,
        now: Instant,
        open_vpio: impl FnOnce(&Self) -> Result<Box<dyn JoinedUnit>, String>,
        build_separate: impl FnOnce(&Self) -> Result<Media, String>,
    ) {
        let halted = matches!(
            self.media.as_ref().and_then(|media| media.input.as_ref()),
            Some(InputPath::Joined(unit)) if !unit.is_running()
        );
        if !halted {
            return;
        }
        let past_grace = self
            .vpio_started_at
            .is_some_and(|started| now.saturating_duration_since(started) >= VPIO_START_GRACE);
        if !past_grace {
            return;
        }
        if self.vpio_rebuilds < MAX_VPIO_REBUILDS {
            self.vpio_rebuilds += 1;
            match self.build_joined_or_separate(open_vpio, build_separate) {
                Ok(media) => self.media = Some(media),
                Err(message) => self.events.failed(message),
            }
            return;
        }
        self.canceller = Canceller::Off;
        self.vpio_started_at = None;
        self.clear_media();
        self.speaker
            .playout
            .hw_ring
            .select_output(OutputPath::Separate);
        match build_separate(self) {
            Ok(media) => self.media = Some(media),
            Err(message) => self.events.failed(message),
        }
    }

    fn check_devices(&mut self) {
        let mut rebuild = false;
        let mut fallback_notices = Vec::new();
        for direction in [Direction::Output, Direction::Input] {
            if !self.is_listening_device(direction) {
                continue;
            }
            let (current_id, is_pinned) = match direction {
                Direction::Input => (self.input.id.clone(), self.input_requested.is_some()),
                Direction::Output => (self.output.id.clone(), self.output_requested.is_some()),
            };
            if !devices::is_connected(&self.host, direction, &current_id) {
                let default = match devices::open(&self.host, direction, None) {
                    Ok(opened) => opened.info,
                    Err(message) => {
                        self.clear_media();
                        self.events.failed(message);
                        return;
                    }
                };
                match direction {
                    Direction::Input => {
                        self.input = default.clone();
                        self.input_requested = None;
                    }
                    Direction::Output => {
                        self.output = default.clone();
                        self.output_requested = None;
                    }
                }
                if is_pinned {
                    fallback_notices.push((direction, default));
                }
                rebuild = true;
            } else if !is_pinned {
                if let Some(default_id) = devices::default_device_id(&self.host, direction) {
                    if default_id != current_id {
                        if let Ok(opened) = devices::open(&self.host, direction, None) {
                            match direction {
                                Direction::Input => self.input = opened.info,
                                Direction::Output => self.output = opened.info,
                            }
                            // Follow system default changes silently without a fallback event.
                            rebuild = true;
                        }
                    }
                }
            }
        }
        if rebuild {
            let keep_joined = self.is_joined_active();
            self.clear_media();
            match self.build_media(keep_joined) {
                Ok(media) => {
                    self.media = Some(media);
                    for (direction, device) in fallback_notices {
                        self.events.fell_back(direction, &device);
                    }
                }
                Err(message) => self.events.failed(message),
            }
            return;
        }
        #[cfg(target_os = "macos")]
        self.check_joined_running(Instant::now(), Self::open_vpio, Self::build_separate_media);
    }
}

/// The voice thread: at most one session open, requests answered in the order they came.
struct Voice {
    outbox: Outbox,
    busy: Busy,
    slot: SpeakerSlot,
    commands: Sender<Command>,
    engine: Option<Engine>,
}

impl Voice {
    fn open(&mut self, id: u64, request: OpenRequest) {
        self.close_engine();
        match Engine::start(request, &self.outbox, self.commands.clone()) {
            Ok((engine, fallbacks)) => {
                self.slot.set(Some(Arc::clone(&engine.speaker)));
                self.outbox.answer(id, Ok(json!(engine.opened())));
                for (direction, device) in fallbacks {
                    engine.events.fell_back(direction, &device);
                }
                self.engine = Some(engine);
            }
            Err(message) => self.outbox.answer(id, Err(message)),
        }
    }

    fn set_microphone(&mut self, id: u64, session: u32, open: bool) {
        let result = match self.engine.as_mut() {
            Some(engine) if engine.session() == session => engine
                .set_input(open)
                .map(|()| json!({ "echoCancellation": engine.canceller != Canceller::Off })),
            _ => Err("this voice audio is no longer open".into()),
        };
        self.outbox.answer(id, result);
    }

    fn close(&mut self, id: u64, session: u32) {
        if self.engine.as_ref().map(Engine::session) == Some(session) {
            self.close_engine();
        }
        self.outbox.answer(id, Ok(serde_json::Value::Null));
    }

    /// Silences the speaker at once, then releases both devices.
    fn close_engine(&mut self) {
        let Some(mut engine) = self.engine.take() else {
            return;
        };
        self.slot.set(None);
        engine.speaker.playout.clear();
        engine.clear_media();
    }

    fn device_lost(&mut self, session: u32, direction: Direction, epoch: u64) {
        if let Some(engine) = self
            .engine
            .as_mut()
            .filter(|engine| engine.session() == session && engine.epoch_for(direction) == epoch)
        {
            engine.fall_back(direction);
        }
    }

    fn handle(&mut self, command: Command) {
        match command {
            Command::Open(id, request) => self.open(id, request),
            Command::SetMicrophone { id, session, open } => self.set_microphone(id, session, open),
            Command::Close { id, session } => self.close(id, session),
            Command::DeviceLost {
                session,
                direction,
                epoch,
            } => self.device_lost(session, direction, epoch),
        }
    }

    fn run(mut self, commands: Receiver<Command>) {
        let busy = self.busy.clone();
        loop {
            match commands.recv_timeout(DEVICE_CHECK_INTERVAL) {
                Ok(command) => busy.during(|| self.handle(command)),
                Err(RecvTimeoutError::Timeout) => busy.during(|| {
                    if let Some(engine) = self.engine.as_mut() {
                        engine.check_devices();
                    }
                }),
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

/// Starts the voice thread; what it is sent runs there, in order.
pub fn start(outbox: Outbox, busy: Busy, slot: SpeakerSlot) -> Sender<Command> {
    let (commands, received) = mpsc::channel();
    let voice = Voice {
        outbox,
        busy,
        slot,
        commands: commands.clone(),
        engine: None,
    };
    thread::Builder::new()
        .name("otherside-voice-io".into())
        .spawn(move || voice.run(received))
        .expect("the voice thread starts");
    commands
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_engine(canceller: Canceller, commands: Sender<Command>) -> Engine {
        let device = AudioDeviceInfo {
            id: "fixture".into(),
            name: "Fixture".into(),
            is_default: false,
        };
        Engine {
            host: cpal::default_host(),
            canceller,
            speaker: Arc::new(Speaker {
                session: 1,
                playout: Arc::new(PlayoutShared::new(Arc::new(HwRing::new(VOICE_RATE, 1)), 1)),
            }),
            feeder: None,
            events: Arc::new(Events {
                outbox: Outbox::start(std::io::sink()),
                session: 1,
            }),
            commands,
            input_rate: VOICE_RATE,
            output_rate: VOICE_RATE,
            input: device.clone(),
            output: device,
            input_requested: None,
            output_requested: None,
            input_epoch: Arc::new(AtomicU64::new(0)),
            output_epoch: Arc::new(AtomicU64::new(0)),
            mic_muted: Arc::new(AtomicBool::new(true)),
            #[cfg(target_os = "macos")]
            vpio_started_at: None,
            #[cfg(target_os = "macos")]
            vpio_rebuilds: 0,
            input_open: false,
            media: None,
        }
    }

    #[test]
    fn muting_without_media_keeps_the_input_closed_for_recovery() {
        let mut engine = test_engine(Canceller::Off, mpsc::channel().0);
        engine.input_open = true;
        engine.set_input(false).unwrap();
        assert!(!engine.input_open);
        assert!(!engine.is_listening_device(Direction::Input));
        assert!(engine.set_input(true).is_err());
        assert!(!engine.input_open);
    }

    #[test]
    fn stale_stream_invalidated_is_ignored_after_epoch_advances() {
        let (tx, rx) = mpsc::channel();
        let engine = test_engine(Canceller::Off, tx.clone());
        let old_epoch = engine.epoch_for(Direction::Output);
        let mut reporter = device_lost_reporter(
            &tx,
            engine.session(),
            Direction::Output,
            old_epoch,
            Arc::clone(&engine.output_epoch),
        );
        engine.bump_media_epochs();
        reporter(StreamError::StreamInvalidated);
        assert!(rx.try_recv().is_err());
        assert_ne!(engine.epoch_for(Direction::Output), old_epoch);
    }

    #[cfg(target_os = "macos")]
    #[derive(Clone)]
    struct FakeJoined {
        running: Arc<AtomicBool>,
        muted: Arc<AtomicBool>,
    }

    #[cfg(target_os = "macos")]
    impl JoinedUnit for FakeJoined {
        fn set_muted(&mut self, muted: bool) -> Result<(), String> {
            self.muted.store(muted, Ordering::Release);
            Ok(())
        }

        fn is_running(&self) -> bool {
            self.running.load(Ordering::Acquire)
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn joined_unit_stays_listening_while_muted_degrades_on_failure_and_rebuilds_after_halt() {
        let running = Arc::new(AtomicBool::new(true));
        let muted = Arc::new(AtomicBool::new(false));
        let mut engine = test_engine(Canceller::VoiceProcessing, mpsc::channel().0);
        engine.media = Some(Media {
            input: Some(InputPath::Joined(Box::new(FakeJoined {
                running: Arc::clone(&running),
                muted: Arc::clone(&muted),
            }))),
            output: None,
        });
        engine.input_open = true;
        engine.mic_muted.store(false, Ordering::Release);

        // Muting keeps Joined alive, marks MuteOutput + mic_muted, and keeps Input listening.
        engine.set_input(false).unwrap();
        assert!(!engine.input_open);
        assert!(muted.load(Ordering::Acquire));
        assert!(engine.mic_muted.load(Ordering::Acquire));
        assert!(engine.is_listening_device(Direction::Input));

        // Halted unit is rebuilt before clearing mic_muted.
        running.store(false, Ordering::Release);
        let rebuilt = Arc::new(AtomicBool::new(true));
        let rebuilt_flag = Arc::clone(&rebuilt);
        let rebuilt_muted = Arc::new(AtomicBool::new(false));
        let rebuilt_muted_flag = Arc::clone(&rebuilt_muted);
        engine
            .set_input_with(
                true,
                |eng| {
                    assert!(eng.media.is_none());
                    assert!(eng.mic_muted.load(Ordering::Acquire));
                    Ok(Box::new(FakeJoined {
                        running: rebuilt_flag,
                        muted: rebuilt_muted_flag,
                    }))
                },
                |_| unreachable!("expected VPIO rebuild to succeed"),
            )
            .unwrap();
        assert!(engine.input_open);
        assert!(!engine.mic_muted.load(Ordering::Acquire));
        assert!(!rebuilt_muted.load(Ordering::Acquire));

        // VPIO failure degrades to Canceller::Off + Separate and reports echoCancellation false.
        let mut degrading = test_engine(Canceller::VoiceProcessing, mpsc::channel().0);
        degrading.media = Some(Media {
            input: None,
            output: None,
        });
        degrading
            .set_input_with(
                true,
                |eng| {
                    assert!(eng.media.is_none());
                    Err("echo canceller: initialize: -66784".into())
                },
                |_| {
                    Ok(Media {
                        input: None,
                        output: None,
                    })
                },
            )
            .unwrap();
        assert_eq!(degrading.canceller, Canceller::Off);
        assert!(!degrading.opened().echo_cancellation);
        assert!(degrading.input_open);
        assert!(!degrading.mic_muted.load(Ordering::Acquire));

        // Watchdog respects grace window and caps rebuilds at 3 before degrading.
        let mut watched = test_engine(Canceller::VoiceProcessing, mpsc::channel().0);
        let dead = Arc::new(AtomicBool::new(false));
        watched.media = Some(Media {
            input: Some(InputPath::Joined(Box::new(FakeJoined {
                running: Arc::clone(&dead),
                muted: Arc::new(AtomicBool::new(false)),
            }))),
            output: None,
        });
        watched.input_open = true;
        watched.vpio_started_at = Some(Instant::now());
        let mut rebuild_calls = 0u32;
        watched.check_joined_running(
            watched.vpio_started_at.unwrap() + Duration::from_millis(500),
            |_| {
                rebuild_calls += 1;
                Ok(Box::new(FakeJoined {
                    running: Arc::clone(&dead),
                    muted: Arc::new(AtomicBool::new(false)),
                }))
            },
            |_| unreachable!(),
        );
        assert_eq!(rebuild_calls, 0);

        for expected in 1..=3 {
            let after_grace = watched.vpio_started_at.unwrap() + VPIO_START_GRACE;
            watched.check_joined_running(
                after_grace,
                |_| {
                    rebuild_calls += 1;
                    Ok(Box::new(FakeJoined {
                        running: Arc::clone(&dead),
                        muted: Arc::new(AtomicBool::new(false)),
                    }))
                },
                |_| unreachable!(),
            );
            assert_eq!(rebuild_calls, expected);
            assert_eq!(watched.canceller, Canceller::VoiceProcessing);
        }
        let after_grace = watched.vpio_started_at.unwrap() + VPIO_START_GRACE;
        watched.check_joined_running(
            after_grace,
            |_| unreachable!("must not rebuild past cap"),
            |_| {
                Ok(Media {
                    input: None,
                    output: None,
                })
            },
        );
        assert_eq!(watched.canceller, Canceller::Off);
    }
}
