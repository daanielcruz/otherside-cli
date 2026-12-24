//! Wait-free SPSC hardware output ring drained by CoreAudio or `cpal`.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, AtomicUsize, Ordering};
use std::sync::Mutex;

/// How much of what was just played the level covers.
pub const LEVEL_WINDOW_MILLISECONDS: u32 = 5;
/// How long the sound takes to fade out where audio runs dry or is dropped, and in where it starts.
pub const PLAYOUT_FADE_MILLISECONDS: u32 = 3;
/// Hardware ring capacity floor in milliseconds (always covers several large device periods).
const HW_RING_CAPACITY_MILLISECONDS: u32 = 500;
/// Assumed period before the first RT callback, scaled from 1024 samples at 48 kHz.
const DEFAULT_PERIOD_SAMPLES_AT_48K: u64 = 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum OutputPath {
    Separate = 0,
    #[cfg(target_os = "macos")]
    Joined = 1,
}

impl OutputPath {
    fn as_u8(self) -> u8 {
        self as u8
    }
}

/// The squares of the samples most recently played, oldest overwritten first.
struct Played {
    squares: Vec<f32>,
    next: usize,
}

/// State touched solely by the active RT consumer via `try_lock()`.
struct ConsumerState {
    playing: bool,
    last: f32,
    ramp_from: f32,
    ramp_left: usize,
    fading_in: Option<usize>,
    played: Played,
}

/// Lock-free SPSC ring feeding the active output device callback.
/// Non-RT writers never acquire `consumer`; overlapping macOS outputs arbitrate with `try_lock()`
/// so a standby callback zero-fills wait-free instead of blocking or double-consuming samples.
pub struct HwRing {
    ring: Box<[AtomicU32]>,
    capacity: usize,
    output_rate: u32,
    fade: usize,
    written: AtomicUsize,
    read: AtomicUsize,
    dropped_to: AtomicUsize,
    active_path: AtomicU8,
    next_path: AtomicU8,
    consumer: Mutex<ConsumerState>,
    reset_level: AtomicBool,
    ran_dry: AtomicBool,
    last_period_samples: AtomicUsize,
    level: AtomicU32,
}

impl HwRing {
    pub fn new(output_rate: u32, level_window: usize) -> Self {
        let default_period = ((u64::from(output_rate) * DEFAULT_PERIOD_SAMPLES_AT_48K) / 48_000)
            .max(1) as usize;
        let capacity = ((u64::from(output_rate) * u64::from(HW_RING_CAPACITY_MILLISECONDS)) / 1000)
            .max(default_period as u64 * 8)
            .max(1) as usize;
        let fade =
            (u64::from(output_rate) * u64::from(PLAYOUT_FADE_MILLISECONDS) / 1000) as usize;
        Self::with_capacity_and_fade(output_rate, capacity, level_window, fade)
    }

    fn with_capacity_and_fade(
        output_rate: u32,
        capacity: usize,
        level_window: usize,
        fade: usize,
    ) -> Self {
        let capacity = capacity.max(1);
        let default_period = ((u64::from(output_rate) * DEFAULT_PERIOD_SAMPLES_AT_48K) / 48_000)
            .max(1) as usize;
        Self {
            ring: (0..capacity).map(|_| AtomicU32::new(0)).collect(),
            capacity,
            output_rate,
            fade,
            written: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            dropped_to: AtomicUsize::new(0),
            active_path: AtomicU8::new(OutputPath::Separate.as_u8()),
            next_path: AtomicU8::new(OutputPath::Separate.as_u8()),
            consumer: Mutex::new(ConsumerState {
                playing: false,
                last: 0.0,
                ramp_from: 0.0,
                ramp_left: 0,
                fading_in: None,
                played: Played {
                    squares: vec![0.0; level_window.max(1)],
                    next: 0,
                },
            }),
            reset_level: AtomicBool::new(false),
            ran_dry: AtomicBool::new(false),
            last_period_samples: AtomicUsize::new(default_period),
            level: AtomicU32::new(0f32.to_bits()),
        }
    }

    pub fn output_rate(&self) -> u32 {
        self.output_rate
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    #[cfg(test)]
    pub fn fade_samples(&self) -> usize {
        self.fade
    }

    pub fn last_period_samples(&self) -> usize {
        self.last_period_samples.load(Ordering::Relaxed)
    }

    pub fn take_ran_dry(&self) -> bool {
        self.ran_dry.swap(false, Ordering::AcqRel)
    }

    /// Producer-only write into the SPSC ring; returns how many samples fit.
    pub fn push(&self, input: &[f32]) -> usize {
        let written = self.written.load(Ordering::Relaxed);
        let read = self.read.load(Ordering::Acquire);
        let accepted = input
            .len()
            .min(self.capacity.saturating_sub(written.saturating_sub(read)));
        for (offset, sample) in input[..accepted].iter().enumerate() {
            self.ring[(written + offset) % self.capacity]
                .store(finite(*sample).to_bits(), Ordering::Relaxed);
        }
        self.written.store(written + accepted, Ordering::Release);
        accepted
    }

    /// Producer-only clear; the RT consumer skips dropped samples and ramps to silence.
    pub fn clear(&self) -> usize {
        let written = self.written.load(Ordering::Acquire);
        let start = self
            .read
            .load(Ordering::Acquire)
            .max(self.dropped_to.load(Ordering::Acquire));
        let dropped = written.saturating_sub(start);
        self.dropped_to.store(written, Ordering::Release);
        self.reset_level.store(true, Ordering::Release);
        self.ran_dry.store(false, Ordering::Release);
        self.level.store(0f32.to_bits(), Ordering::Relaxed);
        dropped
    }

    pub fn len(&self) -> usize {
        let written = self.written.load(Ordering::Acquire);
        let start = self
            .read
            .load(Ordering::Acquire)
            .max(self.dropped_to.load(Ordering::Acquire));
        written.saturating_sub(start)
    }

    pub fn level(&self) -> f32 {
        f32::from_bits(self.level.load(Ordering::Relaxed))
    }

    #[cfg(target_os = "macos")]
    pub fn select_output(&self, path: OutputPath) {
        self.next_path.store(path.as_u8(), Ordering::Release);
    }

    pub fn pull(&self, output: &mut [f32]) {
        self.pull_from(OutputPath::Separate, output);
    }

    /// Wait-free consumer callback; zero-fills if inactive or if another path holds `consumer`.
    pub fn pull_from(&self, path: OutputPath, output: &mut [f32]) {
        let path_byte = path.as_u8();
        if self.active_path.load(Ordering::Acquire) != path_byte
            && self.next_path.load(Ordering::Acquire) != path_byte
        {
            output.fill(0.0);
            return;
        }
        let Ok(mut state) = self.consumer.try_lock() else {
            output.fill(0.0);
            return;
        };
        // Starting a stream does not mean CoreAudio has begun pulling from it yet.
        #[cfg(target_os = "macos")]
        if self.next_path.load(Ordering::Acquire) == path_byte {
            self.active_path.store(path_byte, Ordering::Release);
        }
        if self.active_path.load(Ordering::Acquire) != path_byte {
            output.fill(0.0);
            return;
        }
        if !output.is_empty() {
            self.last_period_samples
                .store(output.len(), Ordering::Relaxed);
        }

        if self.reset_level.swap(false, Ordering::AcqRel) {
            state.played.squares.fill(0.0);
            state.played.next = 0;
        }

        let dropped_to = self.dropped_to.load(Ordering::Acquire);
        let written = self.written.load(Ordering::Acquire);
        let mut read = self.read.load(Ordering::Relaxed);
        if read < dropped_to {
            read = dropped_to;
            self.read.store(read, Ordering::Release);
            self.run_dry(&mut state);
        }

        let available = written.saturating_sub(read);
        if !state.playing && available > 0 {
            state.playing = true;
            state.fading_in = (self.fade > 0).then_some(0);
        }

        let mut filled = 0;
        if state.playing {
            filled = available.min(output.len());
            for (offset, slot) in output[..filled].iter_mut().enumerate() {
                let sample = f32::from_bits(
                    self.ring[(read + offset) % self.capacity].load(Ordering::Relaxed),
                );
                *slot = self.faded_in(&mut state, sample);
            }
            self.read.store(read + filled, Ordering::Release);
            if filled > 0 {
                state.last = output[filled - 1];
            }
            if filled < output.len() {
                self.run_dry(&mut state);
                self.ran_dry.store(true, Ordering::Release);
            }
        }
        for slot in output[filled..].iter_mut() {
            *slot = self.ramp_out(&mut state);
        }
        self.measure(&mut state.played, output);
    }

    fn run_dry(&self, state: &mut ConsumerState) {
        if state.playing || state.ramp_left > 0 {
            state.ramp_from = state.last;
            state.ramp_left = self.fade;
        }
        state.playing = false;
        state.fading_in = None;
    }

    fn faded_in(&self, state: &mut ConsumerState, sample: f32) -> f32 {
        let Some(step) = state.fading_in else {
            return sample;
        };
        let gain = (step + 1) as f32 / (self.fade + 1) as f32;
        state.fading_in = (step + 1 < self.fade).then_some(step + 1);
        sample * gain + self.ramp_out(state)
    }

    fn ramp_out(&self, state: &mut ConsumerState) -> f32 {
        let sample = if state.ramp_left == 0 {
            0.0
        } else {
            state.ramp_left -= 1;
            state.ramp_from * state.ramp_left as f32 / self.fade as f32
        };
        state.last = sample;
        sample
    }

    fn measure(&self, played: &mut Played, output: &[f32]) {
        let window = played.squares.len();
        for sample in output.iter() {
            let next = played.next;
            played.squares[next] = sample * sample;
            played.next = (next + 1) % window;
        }
        let energy: f32 = played.squares.iter().sum();
        let rms = (energy / window as f32).sqrt().min(1.0);
        self.level.store(rms.to_bits(), Ordering::Relaxed);
    }
}

fn finite(sample: f32) -> f32 {
    if sample.is_finite() {
        sample.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::HwRing;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    const RATE: u32 = 48_000;
    const PERIOD: usize = 480;

    fn immediate(capacity: usize, level_window: usize) -> HwRing {
        HwRing::with_capacity_and_fade(RATE, capacity, level_window, 0)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_current_output_plays_until_the_next_one_requests_audio() {
        use super::OutputPath::{Joined, Separate};
        let queue = immediate(4, 1);
        queue.push(&[0.1, 0.2, 0.3, 0.4]);
        let mut period = [0.0];
        queue.select_output(Joined);
        queue.pull(&mut period);
        assert_eq!(period, [0.1]);
        queue.select_output(Separate);
        queue.pull_from(Joined, &mut period);
        assert_eq!(period, [0.0]);
        queue.pull(&mut period);
        assert_eq!(period, [0.2]);
        queue.select_output(Joined);
        queue.pull(&mut period);
        assert_eq!(period, [0.3]);
        queue.pull_from(Joined, &mut period);
        assert_eq!(period, [0.4]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn overlapping_outputs_consume_each_sample_once_across_mute_and_resume() {
        use super::OutputPath::{Joined, Separate};
        let queue = immediate(8, 2);
        let samples = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
        queue.push(&samples);
        let mut period = [0.0; 2];
        for (index, (active, standby)) in [(Separate, Joined), (Joined, Separate)]
            .into_iter()
            .cycle()
            .take(4)
            .enumerate()
        {
            queue.select_output(active);
            queue.pull_from(active, &mut period);
            assert_eq!(period, samples[index * 2..index * 2 + 2]);
            let level = queue.level();
            queue.pull_from(standby, &mut period);
            assert_eq!(period, [0.0; 2]);
            assert_eq!(queue.level(), level);
        }
        assert_eq!(queue.len(), 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn standby_output_never_overwrites_active_period_samples_and_fallback_adapts_down() {
        use super::OutputPath::{Joined, Separate};
        let queue = immediate(4_096, 240);
        queue.select_output(Joined);
        queue.pull_from(Joined, &mut vec![0.0; 1024]);
        assert_eq!(queue.last_period_samples(), 1024);

        // Standby Separate callback with a 512-sample buffer must not overwrite Joined's 1024.
        queue.pull_from(Separate, &mut vec![0.0; 512]);
        assert_eq!(queue.last_period_samples(), 1024);

        // Switching back to Separate adapts last_period_samples down cleanly to 512.
        queue.select_output(Separate);
        queue.pull_from(Separate, &mut vec![0.0; 512]);
        assert_eq!(queue.last_period_samples(), 512);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn overlapping_try_lock_contention_zero_fills_wait_free() {
        use super::OutputPath::{Joined, Separate};
        let queue = immediate(16, 4);
        queue.push(&[0.5; 4]);
        queue.select_output(Joined);
        let held = queue.consumer.lock().unwrap();
        let mut out = [1.0; 4];
        queue.pull_from(Joined, &mut out);
        assert_eq!(out, [0.0; 4]);
        assert_eq!(queue.len(), 4);
        drop(held);
        queue.pull_from(Separate, &mut out);
        assert_eq!(out, [0.5; 4]);
    }

    struct FakeSink {
        played: Arc<Mutex<Vec<Vec<f32>>>>,
        running: Arc<AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }

    impl FakeSink {
        fn start(queue: Arc<HwRing>) -> Self {
            let played = Arc::new(Mutex::new(Vec::new()));
            let running = Arc::new(AtomicBool::new(true));
            let worker = {
                let played = Arc::clone(&played);
                let running = Arc::clone(&running);
                thread::spawn(move || {
                    let mut period = vec![0f32; PERIOD];
                    while running.load(Ordering::Relaxed) {
                        queue.pull(&mut period);
                        played.lock().unwrap().push(period.clone());
                        thread::sleep(Duration::from_millis(1));
                    }
                })
            };
            Self {
                played,
                running,
                worker: Some(worker),
            }
        }

        fn periods(&self) -> usize {
            self.played.lock().unwrap().len()
        }

        fn stop(mut self) -> Vec<Vec<f32>> {
            self.running.store(false, Ordering::Relaxed);
            self.worker.take().unwrap().join().unwrap();
            std::mem::take(&mut *self.played.lock().unwrap())
        }
    }

    #[test]
    fn a_clear_tells_how_much_it_dropped_unplayed() {
        let queue = immediate(1_000, PERIOD);
        queue.push(&[0.1; 600]);
        queue.pull(&mut [0f32; 100]);
        assert_eq!(queue.clear(), 500);
        assert_eq!(queue.clear(), 0);
    }

    #[test]
    fn never_holds_more_than_its_bound() {
        let queue = immediate(1_000, PERIOD);
        assert_eq!(queue.push(&[0.1; 600]), 600);
        assert_eq!(queue.push(&[0.1; 600]), 400);
        assert_eq!(queue.push(&[0.1; 10]), 0);
        assert_eq!(queue.len(), 1_000);
    }

    #[test]
    fn plays_in_order_then_silence_and_flags_ran_dry() {
        let queue = immediate(10, 4);
        queue.push(&[0.1, 0.2, 0.3]);
        let mut period = [1f32; 5];
        queue.pull(&mut period);
        assert_eq!(period, [0.1, 0.2, 0.3, 0.0, 0.0]);
        assert_eq!(queue.len(), 0);
        assert!(queue.take_ran_dry());
        assert!(!queue.take_ran_dry());
    }

    #[test]
    fn wraps_around_its_ring_in_order() {
        let queue = immediate(4, 4);
        let mut played = Vec::new();
        for chunk in [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6], [0.7, 0.8, 0.9]] {
            assert_eq!(queue.push(&chunk), 3);
            let mut period = [0f32; 3];
            queue.pull(&mut period);
            played.extend(period);
        }
        assert_eq!(played, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    }

    #[test]
    fn clamps_and_silences_bad_samples() {
        let queue = immediate(10, 4);
        queue.push(&[2.0, f32::NAN, -3.0]);
        let mut period = [0f32; 3];
        queue.pull(&mut period);
        assert_eq!(period, [1.0, 0.0, -1.0]);
    }

    #[test]
    fn reports_the_level_of_what_was_played() {
        let queue = immediate(1_000, PERIOD);
        queue.push(&[0.5; PERIOD]);
        let mut period = [0f32; PERIOD];
        queue.pull(&mut period);
        assert!((queue.level() - 0.5).abs() < 1e-6);
        queue.pull(&mut period);
        assert_eq!(queue.level(), 0.0);
    }

    #[test]
    fn measures_the_level_over_the_last_window_played_across_periods() {
        let queue = immediate(10_000, 240);
        queue.push(&[0.5; 480]);
        queue.push(&[0.0; 120]);
        queue.pull(&mut [0f32; 240]);
        assert!((queue.level() - 0.5).abs() < 1e-6);
        queue.pull(&mut [0f32; 240]);
        assert!((queue.level() - 0.5).abs() < 1e-6);
        queue.pull(&mut [0f32; 120]);
        assert!((queue.level() - 0.125f32.sqrt()).abs() < 1e-6);
        queue.pull(&mut [0f32; 120]);
        assert_eq!(queue.level(), 0.0);
    }

    #[test]
    fn measures_nothing_before_it_is_played() {
        let queue = immediate(10_000, 240);
        queue.push(&[0.5; 4_800]);
        assert_eq!(queue.level(), 0.0);
    }

    #[test]
    fn a_device_hears_silence_within_one_period_of_a_drop() {
        let queue = Arc::new(HwRing::new(RATE, 240));
        queue.push(&[0.5; 4_800]);
        let sink = FakeSink::start(Arc::clone(&queue));
        while sink.periods() < 5 {
            thread::sleep(Duration::from_millis(1));
        }
        assert!(queue.clear() > 0);
        let cleared_at = sink.periods();
        assert_eq!(queue.len(), 0);
        assert_eq!(queue.level(), 0.0);
        let deadline = Instant::now() + Duration::from_secs(5);
        while sink.periods() < cleared_at + 5 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        let played = sink.stop();
        assert!(played[1..5]
            .iter()
            .all(|period| period.iter().all(|sample| *sample == 0.5)));
        let next = &played[cleared_at + 1];
        assert!(next.windows(2).all(|pair| pair[1] <= pair[0]));
        assert_eq!(next[PERIOD - 1], 0.0);
        for period in &played[cleared_at + 2..] {
            assert!(period.iter().all(|sample| *sample == 0.0));
        }
    }
}
