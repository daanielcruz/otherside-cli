//! Non-RT adaptive playout controller owning `incoming`, `StreamWsola`, and producer access to `HwRing`.

use crate::queue::HwRing;
use crate::wsola::StreamWsola;
use std::collections::VecDeque;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const INITIAL_PREFILL_MS: f64 = 100.0;
pub const MIN_TARGET_MS: f64 = 60.0;
pub const MAX_TARGET_MS: f64 = 500.0;
pub const FEEDER_WAIT_INTERVAL: Duration = Duration::from_millis(5);

const MIN_HW_LEAD_MS: f64 = 48.0;
const UNDERRUN_STEP_MS: f64 = 80.0;
const TARGET_DECAY_STEP_MS: f64 = 10.0;
const TARGET_DECAY_INTERVAL: Duration = Duration::from_secs(4);
const COALESCE_THRESHOLD_MS: f64 = 5.0;
const MAX_LATENESS_GAP_MS: f64 = 600.0;
const LATENESS_MARGIN_MS: f64 = 20.0;
const MAX_INITIAL_LEAD_MS: f64 = 500.0;
const DEFAULT_CHUNK_MS: f64 = 20.0;
const CHUNK_EWMA_ALPHA: f64 = 0.2;
const STOPPED_ARRIVING_CAP_MS: f64 = 160.0;
const STOPPED_ARRIVING_CHUNK_MARGIN_MS: f64 = 40.0;
const ACCELERATE_ENTER_EXCESS_MS: f64 = 100.0;
const ACCELERATE_EXIT_EXCESS_MS: f64 = 40.0;
const ACCELERATE_TIER_1_LIMIT_MS: f64 = 250.0;
const ACCELERATE_TIER_2_LIMIT_MS: f64 = 1_000.0;
const ACCELERATE_TIER_1_SPEED: f64 = 1.08;
const ACCELERATE_TIER_2_SPEED: f64 = 1.15;
const ACCELERATE_TIER_3_SPEED: f64 = 1.25;

/// Snapshot of playout telemetry captured atomically under the controller lock.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlayoutSnapshot {
    pub clears: u32,
    pub received: u64,
    pub queued: u32,
    pub underruns: u32,
    pub target_ms: u16,
    pub period_samples: u16,
    pub rebuffering: bool,
    pub level: f32,
}

pub struct PlayoutController {
    hw_ring: Arc<HwRing>,
    rate: u32,
    capacity: usize,
    incoming: VecDeque<f32>,
    wsola: StreamWsola,
    normal_scratch: Box<[f32]>,
    received: u64,
    clears: u32,
    underruns: u32,
    target_ms: f64,
    initial_lead_ms: f64,
    observed_chunk_ms: f64,
    has_observed_chunk: bool,
    seen_continuing: bool,
    local_time_scaled: bool,
    holding: bool,
    rebuffering: bool,
    ran_dry: bool,
    flushing: bool,
    last_push_at: Option<Instant>,
    accumulated_duration_ms: f64,
    last_arrival_while_holding: Option<Instant>,
    clean_playback_since: Option<Instant>,
    last_speed: f64,
}

impl PlayoutController {
    pub fn new(hw_ring: Arc<HwRing>, capacity: usize) -> Self {
        let rate = hw_ring.output_rate();
        let wsola = StreamWsola::new(rate);
        let scratch_len = wsola.max_slice_len();
        Self {
            hw_ring,
            rate,
            capacity: capacity.max(1),
            incoming: VecDeque::new(),
            wsola,
            normal_scratch: vec![0.0; scratch_len].into_boxed_slice(),
            received: 0,
            clears: 0,
            underruns: 0,
            target_ms: INITIAL_PREFILL_MS,
            initial_lead_ms: 0.0,
            observed_chunk_ms: DEFAULT_CHUNK_MS,
            has_observed_chunk: false,
            seen_continuing: false,
            local_time_scaled: false,
            holding: true,
            rebuffering: false,
            ran_dry: false,
            flushing: false,
            last_push_at: None,
            accumulated_duration_ms: 0.0,
            last_arrival_while_holding: None,
            clean_playback_since: None,
            last_speed: 1.0,
        }
    }

    pub fn push(
        &mut self,
        samples: &[f32],
        continues_reply: bool,
        local_time_scaled: bool,
        now: Instant,
    ) -> usize {
        self.sync_hw_state(now);
        // Count every received sample atomically with enqueue so status mirrors stay consistent.
        self.received += samples.len() as u64;
        let buffered_before = self.total_buffered();
        let accepted = samples
            .len()
            .min(self.capacity.saturating_sub(buffered_before));
        if accepted == 0 {
            self.feed_hw_ring(now);
            return 0;
        }
        let chunk_ms = self.samples_to_ms(accepted);
        let is_new_reply =
            !continues_reply && (self.seen_continuing || self.flushing || buffered_before == 0);

        if is_new_reply {
            self.reset_reply_state(chunk_ms, buffered_before);
        }

        if continues_reply && self.ran_dry {
            self.underruns = self.underruns.saturating_add(1);
            self.target_ms = (self.target_ms + UNDERRUN_STEP_MS).min(MAX_TARGET_MS);
            self.ran_dry = false;
            self.holding = true;
            self.rebuffering = true;
            self.clean_playback_since = None;
            self.last_push_at = Some(now);
            self.accumulated_duration_ms = chunk_ms;
        } else if continues_reply {
            self.update_lateness(now, chunk_ms, local_time_scaled, buffered_before);
        } else {
            self.initial_lead_ms = (self.initial_lead_ms + chunk_ms).min(MAX_INITIAL_LEAD_MS);
            self.update_burst_clock(now, chunk_ms);
        }

        if continues_reply {
            self.seen_continuing = true;
            if self.has_observed_chunk {
                self.observed_chunk_ms =
                    (1.0 - CHUNK_EWMA_ALPHA) * self.observed_chunk_ms + CHUNK_EWMA_ALPHA * chunk_ms;
            } else {
                self.observed_chunk_ms = chunk_ms;
                self.has_observed_chunk = true;
            }
        }
        self.local_time_scaled = local_time_scaled;

        self.incoming.extend(samples[..accepted].iter().copied());
        if self.holding {
            self.last_arrival_while_holding = Some(now);
        }
        self.feed_hw_ring(now);
        if is_new_reply {
            let _ = self.hw_ring.take_ran_dry();
            self.ran_dry = false;
        }
        accepted
    }

    pub fn flush(&mut self, now: Instant) {
        let _ = self.hw_ring.take_ran_dry();
        self.ran_dry = false;
        self.rebuffering = false;
        self.flushing = true;
        self.holding = false;
        self.last_push_at = None;
        self.accumulated_duration_ms = 0.0;
        self.last_arrival_while_holding = None;
        self.clean_playback_since = None;
        self.feed_hw_ring(now);
    }

    pub fn clear(&mut self) -> usize {
        let incoming_dropped = self.incoming.len();
        self.incoming.clear();
        let wsola_dropped = self.wsola.buffered_input_equiv();
        self.wsola.reset();
        let hw_dropped = self.hw_ring.clear();
        let hw_equiv = (hw_dropped as f64 * self.last_speed).round() as usize;
        self.clears = self.clears.saturating_add(1);
        self.initial_lead_ms = 0.0;
        self.observed_chunk_ms = DEFAULT_CHUNK_MS;
        self.has_observed_chunk = false;
        self.seen_continuing = false;
        self.local_time_scaled = false;
        self.holding = true;
        self.rebuffering = false;
        self.ran_dry = false;
        self.flushing = false;
        self.last_push_at = None;
        self.accumulated_duration_ms = 0.0;
        self.last_arrival_while_holding = None;
        self.clean_playback_since = None;
        self.last_speed = 1.0;
        incoming_dropped + wsola_dropped + hw_equiv
    }

    pub fn feeder_step(&mut self, now: Instant) {
        self.sync_hw_state(now);
        self.feed_hw_ring(now);
        self.maybe_decay_target(now);
    }

    pub fn status(&mut self, now: Instant) -> PlayoutSnapshot {
        self.sync_hw_state(now);
        let period_samples = self.hw_ring.last_period_samples();
        PlayoutSnapshot {
            clears: self.clears,
            received: self.received,
            queued: self.total_buffered().min(u32::MAX as usize) as u32,
            underruns: self.underruns,
            target_ms: self.target_ms.round().clamp(0.0, u16::MAX as f64) as u16,
            period_samples: period_samples.min(u16::MAX as usize) as u16,
            rebuffering: self.rebuffering,
            level: self.hw_ring.level(),
        }
    }

    fn reset_reply_state(&mut self, first_chunk_ms: f64, buffered_before: usize) {
        let _ = self.hw_ring.take_ran_dry();
        self.initial_lead_ms = 0.0;
        self.observed_chunk_ms = first_chunk_ms.clamp(5.0, 400.0);
        self.has_observed_chunk = false;
        self.seen_continuing = false;
        self.holding = buffered_before == 0;
        self.rebuffering = false;
        self.ran_dry = false;
        self.flushing = false;
        self.last_push_at = None;
        self.accumulated_duration_ms = 0.0;
        self.last_arrival_while_holding = None;
        self.clean_playback_since = None;
    }

    fn update_burst_clock(&mut self, now: Instant, chunk_ms: f64) {
        match self.last_push_at {
            Some(last) if self.elapsed_ms(now, last) < COALESCE_THRESHOLD_MS => {
                self.accumulated_duration_ms += chunk_ms;
            }
            _ => {
                self.last_push_at = Some(now);
                self.accumulated_duration_ms = chunk_ms;
            }
        }
    }

    fn update_lateness(
        &mut self,
        now: Instant,
        chunk_ms: f64,
        local_time_scaled: bool,
        buffered_before: usize,
    ) {
        let Some(last) = self.last_push_at else {
            self.last_push_at = Some(now);
            self.accumulated_duration_ms = chunk_ms;
            return;
        };
        let elapsed_ms = self.elapsed_ms(now, last);
        if elapsed_ms < COALESCE_THRESHOLD_MS {
            self.accumulated_duration_ms += chunk_ms;
            return;
        }
        let target_samples = self.ms_to_samples(self.target_ms);
        if !local_time_scaled && buffered_before < target_samples && elapsed_ms <= MAX_LATENESS_GAP_MS
        {
            let lateness_ms = (elapsed_ms - self.accumulated_duration_ms).max(0.0);
            if lateness_ms > 0.0 {
                let desired = (lateness_ms + LATENESS_MARGIN_MS).min(MAX_TARGET_MS);
                if desired > self.target_ms {
                    self.target_ms = (self.target_ms + 0.5 * (desired - self.target_ms))
                        .min(MAX_TARGET_MS);
                    self.clean_playback_since = None;
                }
            }
        }
        self.last_push_at = Some(now);
        self.accumulated_duration_ms = chunk_ms;
    }

    fn sync_hw_state(&mut self, now: Instant) {
        let hw_ran_dry = self.hw_ring.take_ran_dry();
        // A tail draining after FLUSH or an RT drain observed while holding is never a mid-reply underrun.
        if hw_ran_dry && !self.flushing && !self.holding {
            self.ran_dry = true;
            self.clean_playback_since = None;
        }
        if self.total_buffered() == 0 {
            if self.flushing {
                self.flushing = false;
                self.ran_dry = false;
                self.rebuffering = false;
            }
            if !self.wsola.is_active() {
                self.last_speed = 1.0;
            }
            self.clean_playback_since = None;
        } else if !self.holding && !self.rebuffering && !self.ran_dry {
            self.clean_playback_since.get_or_insert(now);
        }
    }

    fn maybe_decay_target(&mut self, now: Instant) {
        let Some(since) = self.clean_playback_since else {
            return;
        };
        if now.saturating_duration_since(since) < TARGET_DECAY_INTERVAL {
            return;
        }
        let floor = self.min_target_ms();
        self.target_ms = (self.target_ms - TARGET_DECAY_STEP_MS).max(floor);
        self.clean_playback_since = Some(now);
    }

    fn feed_hw_ring(&mut self, now: Instant) {
        if self.holding {
            let buffered = self.total_buffered();
            let threshold = self.start_threshold_samples();
            if self.flushing || buffered >= threshold {
                let _ = self.hw_ring.take_ran_dry();
                self.ran_dry = false;
                self.holding = false;
                self.rebuffering = false;
                self.last_arrival_while_holding = None;
                self.clean_playback_since = Some(now);
            } else if buffered > 0 {
                if let Some(last) = self.last_arrival_while_holding {
                    if self.elapsed_ms(now, last) >= self.stopped_arriving_ms() {
                        let _ = self.hw_ring.take_ran_dry();
                        self.ran_dry = false;
                        self.flushing = true;
                        self.holding = false;
                        self.rebuffering = false;
                        self.last_arrival_while_holding = None;
                    } else {
                        return;
                    }
                } else {
                    return;
                }
            } else {
                return;
            }
        }

        let hw_lead = self.hw_lead_samples().min(self.hw_ring.capacity());
        self.drain_wsola_pending(hw_lead);

        while self.hw_ring.len() < hw_lead && self.wsola.pending_len() == 0 {
            if let Some(speed) = self.desired_accelerate_speed() {
                if self.incoming.is_empty() && !self.wsola.can_run_hop() {
                    if self.wsola.is_active() {
                        self.wsola.exit_to_normal();
                        self.drain_wsola_pending(hw_lead);
                        continue;
                    }
                    break;
                }
                self.feed_incoming_to_wsola();
                self.wsola.process_accelerate(speed);
                if self.wsola.pending_len() > 0 {
                    self.drain_wsola_pending(hw_lead);
                    continue;
                }
                if self.incoming.is_empty() {
                    if self.wsola.is_active() {
                        self.wsola.exit_to_normal();
                        self.drain_wsola_pending(hw_lead);
                        continue;
                    }
                    break;
                }
            } else if self.wsola.is_active() || self.wsola.buffered_samples() > 0 {
                self.wsola.exit_to_normal();
                self.drain_wsola_pending(hw_lead);
            } else {
                let need = (hw_lead - self.hw_ring.len()).min(self.normal_scratch.len());
                let count = self.pop_incoming_into_scratch(need);
                if count == 0 {
                    break;
                }
                let accepted = self.hw_ring.push(&self.normal_scratch[..count]);
                self.last_speed = 1.0;
                if accepted < count {
                    push_front(&mut self.incoming, &self.normal_scratch[accepted..count]);
                    break;
                }
            }
        }

        if self.flushing && self.total_buffered() == 0 {
            self.flushing = false;
            self.ran_dry = false;
            self.rebuffering = false;
        }
    }

    fn desired_accelerate_speed(&self) -> Option<f64> {
        if self.local_time_scaled || self.flushing {
            return None;
        }
        let sawtooth_ceiling_ms =
            self.target_ms.max(self.initial_lead_ms) + self.observed_chunk_ms;
        let excess_ms = self.total_buffered_ms() - sawtooth_ceiling_ms;
        let active = self.wsola.is_active();
        if (active && excess_ms < ACCELERATE_EXIT_EXCESS_MS)
            || (!active && excess_ms <= ACCELERATE_ENTER_EXCESS_MS)
        {
            return None;
        }
        let speed = if excess_ms > ACCELERATE_TIER_2_LIMIT_MS {
            ACCELERATE_TIER_3_SPEED
        } else if excess_ms > ACCELERATE_TIER_1_LIMIT_MS {
            ACCELERATE_TIER_2_SPEED
        } else {
            ACCELERATE_TIER_1_SPEED
        };
        Some(speed)
    }

    fn feed_incoming_to_wsola(&mut self) {
        let room = self.wsola.input_room();
        let count = self.pop_incoming_into_scratch(room);
        if count == 0 {
            return;
        }
        let accepted = self.wsola.append_slice(&self.normal_scratch[..count]);
        if accepted < count {
            push_front(&mut self.incoming, &self.normal_scratch[accepted..count]);
        }
    }

    fn drain_wsola_pending(&mut self, hw_lead: usize) {
        if self.wsola.pending_len() == 0 {
            return;
        }
        let room = hw_lead.saturating_sub(self.hw_ring.len());
        if room == 0 {
            return;
        }
        let slice = self.wsola.pending_slice();
        let to_push = slice.len().min(room);
        let accepted = self.hw_ring.push(&slice[..to_push]);
        if accepted > 0 {
            self.last_speed = self.wsola.last_speed();
            self.wsola.consume_pending(accepted);
        }
    }

    fn pop_incoming_into_scratch(&mut self, max_count: usize) -> usize {
        let count = max_count.min(self.incoming.len()).min(self.normal_scratch.len());
        for slot in &mut self.normal_scratch[..count] {
            if let Some(sample) = self.incoming.pop_front() {
                *slot = sample;
            }
        }
        count
    }

    fn total_buffered(&self) -> usize {
        self.incoming.len() + self.wsola.buffered_samples() + self.hw_ring.len()
    }

    fn total_buffered_ms(&self) -> f64 {
        self.samples_to_ms(self.total_buffered())
    }

    fn observed_period_ms(&self) -> f64 {
        self.samples_to_ms(self.hw_ring.last_period_samples())
    }

    fn min_target_ms(&self) -> f64 {
        MIN_TARGET_MS.max(3.0 * self.observed_period_ms())
    }

    fn start_threshold_samples(&self) -> usize {
        self.ms_to_samples(self.target_ms)
            .max(self.hw_ring.last_period_samples().saturating_mul(3))
    }

    fn hw_lead_samples(&self) -> usize {
        self.ms_to_samples(MIN_HW_LEAD_MS)
            .max(self.hw_ring.last_period_samples().saturating_mul(3))
    }

    fn stopped_arriving_ms(&self) -> f64 {
        self.target_ms
            .min(STOPPED_ARRIVING_CAP_MS)
            .max(self.observed_chunk_ms + STOPPED_ARRIVING_CHUNK_MARGIN_MS)
    }

    fn samples_to_ms(&self, samples: usize) -> f64 {
        (samples as f64 * 1000.0) / f64::from(self.rate)
    }

    fn ms_to_samples(&self, ms: f64) -> usize {
        ((f64::from(self.rate) * ms) / 1000.0).round().max(0.0) as usize
    }

    fn elapsed_ms(&self, now: Instant, since: Instant) -> f64 {
        now.saturating_duration_since(since).as_secs_f64() * 1000.0
    }
}

fn push_front(incoming: &mut VecDeque<f32>, leftover: &[f32]) {
    for &sample in leftover.iter().rev() {
        incoming.push_front(sample);
    }
}

/// Shared non-RT handle pairing `PlayoutController` with the feeder condvar and shutdown flag.
pub struct PlayoutShared {
    pub hw_ring: Arc<HwRing>,
    pub controller: Mutex<PlayoutController>,
    pub wake: Condvar,
    pub shutdown: AtomicBool,
}

impl PlayoutShared {
    pub fn new(hw_ring: Arc<HwRing>, capacity: usize) -> Self {
        Self {
            controller: Mutex::new(PlayoutController::new(Arc::clone(&hw_ring), capacity)),
            hw_ring,
            wake: Condvar::new(),
            shutdown: AtomicBool::new(false),
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, PlayoutController> {
        self.controller
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn push(&self, samples: &[f32], continues_reply: bool, local_time_scaled: bool) -> usize {
        let accepted = self
            .lock()
            .push(samples, continues_reply, local_time_scaled, Instant::now());
        self.wake.notify_one();
        accepted
    }

    pub fn flush(&self) {
        self.lock().flush(Instant::now());
        self.wake.notify_one();
    }

    pub fn clear(&self) -> usize {
        let dropped = self.lock().clear();
        self.wake.notify_one();
        dropped
    }

    pub fn status(&self) -> PlayoutSnapshot {
        self.lock().status(Instant::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::LEVEL_WINDOW_MILLISECONDS;

    const RATE: u32 = 48_000;
    const PACKET_20MS: usize = 960;
    const PCM_180MS: usize = 8_640;
    const PCM_400MS: usize = 19_200;

    fn tone(samples: usize) -> Vec<f32> {
        (0..samples)
            .map(|index| {
                let phase = 2.0 * std::f64::consts::PI * 440.0 * index as f64 / f64::from(RATE);
                (0.5 * (phase + std::f64::consts::FRAC_PI_4).sin()) as f32
            })
            .collect()
    }

    fn tone_step() -> f32 {
        0.5 * 2.0 * std::f32::consts::PI * 440.0 / RATE as f32 * 1.02
    }

    fn largest_step(stream: &[f32]) -> f32 {
        stream
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0, f32::max)
    }

    fn make_controller(capacity_ms: u32) -> (Arc<HwRing>, PlayoutController) {
        let ring = Arc::new(HwRing::new(
            RATE,
            (RATE * LEVEL_WINDOW_MILLISECONDS / 1000) as usize,
        ));
        let capacity = (u64::from(RATE) * u64::from(capacity_ms) / 1000) as usize;
        let controller = PlayoutController::new(Arc::clone(&ring), capacity);
        (ring, controller)
    }

    fn pull_period(ring: &HwRing, size: usize) -> Vec<f32> {
        let mut out = vec![0.0f32; size];
        ring.pull(&mut out);
        out
    }

    #[test]
    fn plays_512_and_1024_sample_periods_cleanly_for_opus_and_pcm16() {
        for period in [512usize, 1024usize] {
            let (ring, mut ctrl) = make_controller(30_000);
            let mut now = Instant::now();
            let audio = tone(PACKET_20MS * 30);
            let mut played = Vec::new();
            let mut next_packet = 0usize;
            let mut next_push_us = 0u64;
            let mut clock_us = 0u64;
            let period_us = (period as u64 * 1_000_000) / u64::from(RATE);
            while clock_us < 800_000 {
                while next_packet < 30 && next_push_us <= clock_us {
                    let start = next_packet * PACKET_20MS;
                    ctrl.push(&audio[start..start + PACKET_20MS], next_packet > 0, false, now);
                    next_packet += 1;
                    next_push_us += 20_000;
                }
                ctrl.feeder_step(now);
                played.extend(pull_period(&ring, period));
                clock_us += period_us;
                now += Duration::from_micros(period_us);
            }
            ctrl.flush(now);
            for _ in 0..20 {
                ctrl.feeder_step(now);
                played.extend(pull_period(&ring, period));
                now += Duration::from_micros(period_us);
            }
            let status = ctrl.status(now);
            assert_eq!(status.underruns, 0, "period {period}: unexpected underrun");
            assert_eq!(status.period_samples as usize, period);
            assert!(
                largest_step(&played) <= tone_step(),
                "period {period}: click {}",
                largest_step(&played)
            );
        }

        // PCM16 400 ms initial burst + 180 ms steady chunks stays bit-exact Normal 1.0x.
        for period in [512usize, 1024usize] {
            let (ring, mut ctrl) = make_controller(30_000);
            let mut now = Instant::now();
            let mut audio = tone(PCM_400MS + PCM_180MS * 6);
            ctrl.push(&audio[..PCM_400MS], false, false, now);
            let mut cursor = PCM_400MS;
            // Next 180 ms chunk arrives while ~180 ms of the 400 ms burst still remains.
            let mut next_chunk_us = 220_000u64;
            let mut clock_us = 0u64;
            let period_us = (period as u64 * 1_000_000) / u64::from(RATE);
            let mut played = Vec::new();
            while cursor < audio.len() || ctrl.status(now).queued > 0 {
                if cursor < audio.len() && clock_us >= next_chunk_us {
                    ctrl.push(&audio[cursor..cursor + PCM_180MS], true, false, now);
                    cursor += PCM_180MS;
                    next_chunk_us += 180_000;
                    if cursor >= audio.len() {
                        ctrl.flush(now);
                    }
                }
                ctrl.feeder_step(now);
                played.extend(pull_period(&ring, period));
                clock_us += period_us;
                now += Duration::from_micros(period_us);
            }
            let status = ctrl.status(now);
            assert_eq!(status.underruns, 0, "PCM16 period {period}: underrun");
            assert!(
                largest_step(&played) <= tone_step(),
                "PCM16 period {period}: click {}",
                largest_step(&played)
            );
            let fade = ring.fade_samples();
            let first = played.iter().position(|s| *s != 0.0).unwrap();
            assert_eq!(&played[first + fade..first + audio.len()], &audio[fade..]);
            audio.clear();
        }
    }

    #[test]
    fn post_underrun_stall_triggers_one_clean_rebuffer_without_chopping() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        // Start with 120 ms (6 packets of 20 ms) so playout starts right away.
        let audio = tone(PACKET_20MS * 30);
        for packet in 0..6 {
            let start = packet * PACKET_20MS;
            ctrl.push(&audio[start..start + PACKET_20MS], packet > 0, false, now);
        }
        let mut played = Vec::new();
        // Drain completely past the 120 ms burst and stall for 250 ms.
        for _ in 0..37 {
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
        }
        assert_eq!(ctrl.status(now).queued, 0);
        assert_eq!(ctrl.status(now).underruns, 0);

        // Next continuing packet triggers underrun #1, target 100 -> 180 ms, rebuffering = true.
        ctrl.push(&audio[6 * PACKET_20MS..7 * PACKET_20MS], true, false, now);
        let st = ctrl.status(now);
        assert_eq!(st.underruns, 1);
        assert_eq!(st.target_ms, 180);
        assert!(st.rebuffering);

        // Audio stays held while under 180 ms (packets 7..13 = 140 ms total < 180 ms).
        let before_hold = pull_period(&ring, 480);
        assert!(before_hold.iter().all(|s| *s == 0.0));
        for packet in 7..14 {
            now += Duration::from_millis(20);
            ctrl.push(&audio[packet * PACKET_20MS..(packet + 1) * PACKET_20MS], true, false, now);
            ctrl.feeder_step(now);
        }
        assert!(ctrl.status(now).rebuffering);

        // Packet 14 hits 180 ms -> releases cleanly out of rebuffering!
        now += Duration::from_millis(20);
        ctrl.push(&audio[14 * PACKET_20MS..15 * PACKET_20MS], true, false, now);
        assert!(!ctrl.status(now).rebuffering);

        for packet in 15..30 {
            now += Duration::from_millis(20);
            ctrl.push(&audio[packet * PACKET_20MS..(packet + 1) * PACKET_20MS], true, false, now);
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
        }
        ctrl.flush(now);
        while ctrl.status(now).queued > 0 {
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
        }
        assert_eq!(ctrl.status(now).underruns, 1);
        assert!(
            largest_step(&played) <= tone_step(),
            "click: {}",
            largest_step(&played)
        );
    }

    #[test]
    fn multi_frame_opening_burst_accumulates_initial_lead_and_starts_at_100ms() {
        let (ring, mut ctrl) = make_controller(30_000);
        let now = Instant::now();
        let audio = tone(PACKET_20MS * 5);
        for packet in 0..4 {
            let start = packet * PACKET_20MS;
            ctrl.push(&audio[start..start + PACKET_20MS], false, false, now);
            assert_eq!(ring.len(), 0);
        }
        assert!((ctrl.initial_lead_ms - 80.0).abs() < 1e-6);
        ctrl.push(&audio[4 * PACKET_20MS..5 * PACKET_20MS], false, false, now);
        assert!((ctrl.initial_lead_ms - 100.0).abs() < 1e-6);
        assert!(ring.len() > 0);
    }

    #[test]
    fn natural_drain_and_flush_while_hw_ring_plays_cause_zero_underruns() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        ctrl.push(&tone(PACKET_20MS * 6), false, false, now);
        // Flush while HwRing is still playing out the tail.
        ctrl.flush(now);
        assert!(ring.len() > 0);
        for _ in 0..30 {
            ctrl.feeder_step(now);
            pull_period(&ring, 480);
            now += Duration::from_millis(10);
        }
        let st = ctrl.status(now);
        assert_eq!(st.queued, 0);
        assert_eq!(st.underruns, 0);
        assert_eq!(st.target_ms, 100);
        assert!(!st.rebuffering);
    }

    #[test]
    fn backlog_of_3500ms_drains_via_accelerate_without_clicks_or_trapped_tail() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        let audio = tone(RATE as usize * 3 + RATE as usize / 2);
        ctrl.push(&audio, false, false, now);
        let mut played = Vec::new();
        let mut ticks = 0usize;
        while ctrl.status(now).queued > 0 && ticks < 400 {
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
            ticks += 1;
        }
        // Drained meaningfully faster than 350 ticks (3,500 ms).
        assert!(ticks < 330, "expected Accelerate drain, took {} ms", ticks * 10);
        assert_eq!(ctrl.status(now).queued, 0);
        assert!(!ctrl.wsola.is_active());
        assert!(
            largest_step(&played) <= tone_step(),
            "click during Accelerate drain: {}",
            largest_step(&played)
        );
    }

    #[test]
    fn local_time_scaled_disables_accelerate_and_lateness_escalation() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        let audio = tone(RATE as usize * 2);
        ctrl.push(&audio, false, true, now);
        ctrl.feeder_step(now);
        assert!(!ctrl.wsola.is_active());
        assert!(ctrl.desired_accelerate_speed().is_none());

        // Late continuing packet under target does not raise target_ms when locally time-scaled.
        ctrl.clear();
        ctrl.push(&tone(PACKET_20MS * 3), false, true, now);
        now += Duration::from_millis(250);
        ctrl.push(&tone(PACKET_20MS), true, true, now);
        assert_eq!(ctrl.status(now).target_ms, 100);
        assert_eq!(ring.len(), 0);
    }

    #[test]
    fn flush_releases_short_reply_and_clear_returns_input_equivalent_count() {
        let (ring, mut ctrl) = make_controller(30_000);
        let now = Instant::now();
        // 40 ms < 100 ms prefill: held until FLUSH.
        ctrl.push(&tone(PACKET_20MS * 2), false, false, now);
        assert_eq!(ring.len(), 0);
        ctrl.flush(now);
        assert_eq!(ring.len(), PACKET_20MS * 2);

        // Clear reports accurate dropped count and leaves zero zombie audio.
        let dropped = ctrl.clear();
        assert_eq!(dropped, PACKET_20MS * 2);
        assert_eq!(ctrl.status(now).queued, 0);
        assert_eq!(ctrl.status(now).clears, 1);
        assert!(pull_period(&ring, 480).iter().all(|s| *s == 0.0));
        // Continuing packet after clear waits for prefill again.
        ctrl.push(&tone(PACKET_20MS), true, false, now);
        assert_eq!(ring.len(), 0);
        assert_eq!(ctrl.status(now).underruns, 0);
    }

    #[test]
    fn status_and_received_stay_consistent_across_enqueue_and_clear() {
        let (_ring, mut ctrl) = make_controller(1_000);
        let now = Instant::now();
        assert_eq!(ctrl.push(&[0.1; 48_000], false, false, now), 48_000);
        assert_eq!(ctrl.push(&[0.1; 1_000], true, false, now), 0);
        let st = ctrl.status(now);
        assert_eq!(st.received, 49_000);
        assert_eq!(st.queued, 48_000);
        assert_eq!(ctrl.clear(), 48_000);
        assert_eq!(ctrl.status(now).clears, 1);
        assert_eq!(ctrl.status(now).queued, 0);
    }

    #[test]
    fn a_new_reply_and_pre_start_continuations_and_post_clear_writes_wait_for_prefill() {
        // After a dry mid-reply, a new reply (!continues_reply) waits for prefill with 0 penalty.
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        ctrl.push(&tone(PACKET_20MS * 6), false, false, now);
        for _ in 0..20 {
            ctrl.feeder_step(now);
            pull_period(&ring, 480);
            now += Duration::from_millis(10);
        }
        assert_eq!(ctrl.status(now).queued, 0);
        ctrl.push(&tone(PACKET_20MS), false, false, now);
        assert_eq!(ring.len(), 0);
        assert_eq!(ctrl.status(now).underruns, 0);
        assert!(!ctrl.status(now).rebuffering);

        // Before playout starts, even a continuing write still waits for prefill.
        ctrl.clear();
        ctrl.push(&tone(PACKET_20MS), false, false, now);
        ctrl.push(&tone(PACKET_20MS), true, false, now);
        assert_eq!(ring.len(), 0);
        assert_eq!(ctrl.status(now).queued, (PACKET_20MS * 2) as u32);

        // Right after clear(), a continuing write waits for prefill with 0 penalty.
        ctrl.push(&tone(PACKET_20MS * 6), false, false, now);
        ctrl.clear();
        pull_period(&ring, 480);
        ctrl.push(&tone(PACKET_20MS), true, false, now);
        assert_eq!(ring.len(), 0);
        assert_eq!(ctrl.status(now).underruns, 0);
    }

    #[test]
    fn clear_during_accelerate_returns_input_equivalent_samples() {
        let (_ring, mut ctrl) = make_controller(30_000);
        let now = Instant::now();
        let total_input = RATE as usize * 3;
        ctrl.push(&tone(total_input), false, false, now);
        ctrl.feeder_step(now);
        assert!(ctrl.last_speed > 1.0);
        let dropped = ctrl.clear();
        // One WSOLA phase-lock shift (<= search_radius) plus unwindowed entry hop skews slightly.
        assert!(
            dropped.abs_diff(total_input) <= 960,
            "dropped {dropped} vs input {total_input}"
        );
        assert_eq!(ctrl.status(now).queued, 0);
    }

    #[test]
    fn lateness_raises_target_smoothly_and_clean_playback_decays_toward_floor() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        // Push 80 ms (< 100 ms target), then a continuing packet 180 ms later (100 ms late).
        ctrl.push(&tone(PACKET_20MS * 4), false, false, now);
        now += Duration::from_millis(200);
        ctrl.push(&tone(PACKET_20MS), true, false, now);
        let raised = ctrl.status(now).target_ms;
        assert!(raised > 100, "expected target > 100, got {raised}");

        // Feed steady active playback for 4+ seconds so target decays by 10 ms toward floor.
        ctrl.push(&tone(PACKET_20MS * 25), true, false, now);
        for _ in 0..410 {
            now += Duration::from_millis(10);
            ctrl.feeder_step(now);
            pull_period(&ring, 512);
            if ctrl.status(now).queued < RATE / 2 {
                ctrl.push(&tone(PACKET_20MS), true, false, now);
            }
        }
        assert!(
            ctrl.status(now).target_ms <= raised - 10,
            "expected decay from {raised}, got {}",
            ctrl.status(now).target_ms
        );
    }

    #[test]
    fn silence_in_backlog_compresses_faster_without_dropping_subsequent_onset() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        // 2.0 s silence followed by 1.0 s tone.
        let mut audio = vec![0.0f32; RATE as usize * 2];
        audio.extend(tone(RATE as usize));
        ctrl.push(&audio, false, false, now);
        let mut played = Vec::new();
        let mut ticks = 0usize;
        while ctrl.status(now).queued > 0 && ticks < 320 {
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
            ticks += 1;
        }
        // 2s silence at 1.75x (~1.14s) + 1s tone at 1.15-1.25x (~0.85s) finishes well under 2.5s.
        assert!(ticks < 250, "expected silence compression, took {} ms", ticks * 10);
        assert!(played.iter().any(|s| s.abs() > 0.45));
        assert!(!ctrl.wsola.is_active());
    }

    #[test]
    fn back_to_back_reply_drains_flushing_tail_seamlessly_without_underrun() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        let audio = tone(PACKET_20MS * 16);
        // Reply 1 pushes 120 ms (6 packets) and flushes; pull 30 ms without feeder_step so both
        // HwRing (18 ms) and incoming (72 ms) still hold Reply 1's active tail.
        ctrl.push(&audio[..PACKET_20MS * 6], false, false, now);
        ctrl.flush(now);
        let mut played = Vec::new();
        for _ in 0..3 {
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
        }
        assert!(ring.len() > 0);
        assert!(!ctrl.incoming.is_empty());

        // Reply 2 arrives back-to-back while Reply 1's tail is still draining.
        ctrl.push(&audio[PACKET_20MS * 6..PACKET_20MS * 7], false, false, now);
        assert!(!ctrl.holding);
        assert!(ring.len() > 480 * 3);

        for packet in 7..16 {
            now += Duration::from_millis(10);
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
            ctrl.push(
                &audio[packet * PACKET_20MS..(packet + 1) * PACKET_20MS],
                true,
                false,
                now,
            );
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
        }
        ctrl.flush(now);
        while ctrl.status(now).queued > 0 {
            ctrl.feeder_step(now);
            played.extend(pull_period(&ring, 480));
            now += Duration::from_millis(10);
        }
        let st = ctrl.status(now);
        assert_eq!(st.underruns, 0);
        assert_eq!(st.target_ms, 100);
        assert!(!st.rebuffering);
        assert!(
            largest_step(&played) <= tone_step(),
            "click across back-to-back replies: {}",
            largest_step(&played)
        );
    }

    #[test]
    fn hw_ran_dry_while_holding_and_on_hold_exit_causes_no_false_underrun() {
        let (ring, mut ctrl) = make_controller(30_000);
        let mut now = Instant::now();
        let audio = tone(PACKET_20MS * 10);

        // Reply 1 clears down to empty so Reply 2 enters holding = true.
        ctrl.push(&audio[..PACKET_20MS * 6], false, false, now);
        ctrl.clear();
        ctrl.push(&audio[..PACKET_20MS], false, false, now);
        assert!(ctrl.holding);
        assert_eq!(ring.len(), 0);

        // Simulate an in-flight RT callback draining stale audio and flagging hw_ring.ran_dry
        // while Reply 2 is still prefilling; sync_hw_state must ignore it.
        ring.push(&[0.1; 10]);
        pull_period(&ring, 480);
        let st = ctrl.status(now);
        assert!(ctrl.holding);
        assert!(!ctrl.ran_dry);
        assert_eq!(st.underruns, 0);
        assert_eq!(st.target_ms, 100);

        // Push up to 80 ms, then inject another stale hw_ring.ran_dry right before feed_hw_ring
        // exits holding via the prefill threshold branch.
        for packet in 1..4 {
            ctrl.push(
                &audio[packet * PACKET_20MS..(packet + 1) * PACKET_20MS],
                true,
                false,
                now,
            );
        }
        assert!(ctrl.holding);
        ctrl.incoming
            .extend(audio[4 * PACKET_20MS..5 * PACKET_20MS].iter().copied());
        ring.push(&[0.1; 10]);
        pull_period(&ring, 480);
        ctrl.feed_hw_ring(now);
        assert!(!ctrl.holding);
        assert!(!ctrl.ran_dry);
        assert!(!ring.take_ran_dry());

        ctrl.push(&audio[5 * PACKET_20MS..6 * PACKET_20MS], true, false, now);
        let st = ctrl.status(now);
        assert_eq!(st.underruns, 0);
        assert_eq!(st.target_ms, 100);
        assert!(!st.rebuffering);

        // Also verify the stopped_arriving_ms timeout exit clears stale hw_ring.ran_dry.
        ctrl.clear();
        ctrl.push(&audio[..PACKET_20MS], false, false, now);
        assert!(ctrl.holding);
        now += Duration::from_millis(200);
        ring.push(&[0.1; 10]);
        pull_period(&ring, 480);
        ctrl.feed_hw_ring(now);
        assert!(!ctrl.holding);
        assert!(ctrl.flushing);
        assert!(!ctrl.ran_dry);
        assert!(!ring.take_ran_dry());
        assert_eq!(ctrl.status(now).underruns, 0);
        assert_eq!(ctrl.status(now).target_ms, 100);
    }
}
