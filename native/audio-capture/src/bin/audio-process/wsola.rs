//! Pre-allocated streaming WSOLA time-compressor supporting Normal (1.0x bypass) and Accelerate (> 1.0x).

use std::f32::consts::PI;

const HOP_MILLISECONDS: u64 = 10;
const SEARCH_RADIUS_MILLISECONDS: u64 = 10;
const COARSE_TARGET_RATE: f64 = 12_000.0;
const SILENCE_ENERGY: f32 = 1e-12;
const ENERGY_EPSILON: f32 = 1e-12;
const SILENCE_HOP_MULTIPLIER: f64 = 1.75;

pub struct StreamWsola {
    hop_size: usize,
    frame_size: usize,
    search_radius: usize,
    coarse_stride: usize,
    required_ahead: usize,
    fade_in: Box<[f32]>,
    template: Box<[f32]>,
    buffer: Box<[f32]>,
    input_len: usize,
    pending_out: Box<[f32]>,
    pending_start: usize,
    pending_len: usize,
    active: bool,
    analysis_pos: f64,
    template_end: usize,
    last_speed: f64,
}

impl StreamWsola {
    pub fn new(sample_rate: u32) -> Self {
        let rate = u64::from(sample_rate.max(1));
        let hop_size = ((rate * HOP_MILLISECONDS + 500) / 1000).max(1) as usize;
        let frame_size = hop_size * 2;
        let search_radius = ((rate * SEARCH_RADIUS_MILLISECONDS + 500) / 1000).max(1) as usize;
        let coarse_stride = ((rate as f64 / COARSE_TARGET_RATE).round() as usize).max(1);
        let required_ahead = search_radius + frame_size;
        let buffer_capacity = frame_size + search_radius * 2 + hop_size * 8;
        let pending_capacity = buffer_capacity + hop_size * 2;
        Self {
            hop_size,
            frame_size,
            search_radius,
            coarse_stride,
            required_ahead,
            fade_in: build_raised_cosine(hop_size),
            template: vec![0.0; hop_size].into_boxed_slice(),
            buffer: vec![0.0; buffer_capacity].into_boxed_slice(),
            input_len: 0,
            pending_out: vec![0.0; pending_capacity].into_boxed_slice(),
            pending_start: 0,
            pending_len: 0,
            active: false,
            analysis_pos: 0.0,
            template_end: 0,
            last_speed: 1.0,
        }
    }

    #[cfg(test)]
    pub fn hop_size(&self) -> usize {
        self.hop_size
    }

    pub fn max_slice_len(&self) -> usize {
        self.hop_size * 2
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn pending_len(&self) -> usize {
        self.pending_len
    }

    pub fn pending_slice(&self) -> &[f32] {
        &self.pending_out[self.pending_start..self.pending_start + self.pending_len]
    }

    pub fn consume_pending(&mut self, count: usize) {
        let taken = count.min(self.pending_len);
        self.pending_start += taken;
        self.pending_len -= taken;
        if self.pending_len == 0 {
            self.pending_start = 0;
        }
    }

    pub fn last_speed(&self) -> f64 {
        self.last_speed
    }

    /// Output-equivalent samples currently held in pending output and lookahead buffers.
    pub fn buffered_samples(&self) -> usize {
        if !self.active {
            return self.pending_len + self.input_len;
        }
        self.pending_len + self.hop_size + self.input_len.saturating_sub(self.template_end)
    }

    /// Input-equivalent unplayed samples held across pending output, template, and raw lookahead.
    pub fn buffered_input_equiv(&self) -> usize {
        let pending_equiv = (self.pending_len as f64 * self.last_speed).round() as usize;
        if !self.active {
            return pending_equiv + self.input_len;
        }
        pending_equiv + self.hop_size + self.input_len.saturating_sub(self.template_end)
    }

    /// Maximum raw input samples that can be appended right now without exceeding capacity.
    pub fn input_room(&self) -> usize {
        self.buffer
            .len()
            .saturating_sub(self.input_len)
            .min(self.max_slice_len())
    }

    pub fn can_run_hop(&self) -> bool {
        if !self.active {
            return self.input_len >= self.frame_size;
        }
        let nominal = self.analysis_pos.round() as usize;
        nominal + self.required_ahead <= self.input_len
    }

    /// Copies up to `input_room()` finite samples from `slice` and returns how many were accepted.
    pub fn append_slice(&mut self, slice: &[f32]) -> usize {
        let accepted = slice.len().min(self.input_room());
        let base = self.input_len;
        for (offset, sample) in slice[..accepted].iter().enumerate() {
            self.buffer[base + offset] = finite(*sample);
        }
        self.input_len += accepted;
        accepted
    }

    /// Runs bounded Accelerate synthesis into `pending_out`; caller drains `pending_out` first.
    pub fn process_accelerate(&mut self, speed: f64) {
        let speed = speed.max(1.0);
        debug_assert_eq!(self.pending_len, 0);
        if self.pending_len > 0 {
            return;
        }
        self.pending_start = 0;
        let mut written = 0usize;

        if !self.active {
            if self.input_len < self.frame_size {
                return;
            }
            self.pending_out[..self.hop_size].copy_from_slice(&self.buffer[..self.hop_size]);
            written += self.hop_size;
            self.template
                .copy_from_slice(&self.buffer[self.hop_size..self.frame_size]);
            self.template_end = self.frame_size;
            self.analysis_pos = self.hop_size as f64 * speed;
            self.active = true;
            self.last_speed = speed;
        }

        while (self.analysis_pos.round() as usize) + self.required_ahead <= self.input_len
            && written + self.hop_size <= self.pending_out.len()
        {
            let nominal = self.analysis_pos.round() as usize;
            let min_candidate = nominal.saturating_sub(self.search_radius);
            let max_candidate =
                (nominal + self.search_radius).min(self.input_len - self.frame_size);
            let template_energy = energy(&self.template);
            let ahead_energy = energy(&self.buffer[nominal..nominal + self.frame_size]);
            let is_silence = template_energy <= SILENCE_ENERGY && ahead_energy <= SILENCE_ENERGY;
            let best = if template_energy <= SILENCE_ENERGY {
                nominal.clamp(min_candidate, max_candidate)
            } else {
                self.find_best_match(nominal, min_candidate, max_candidate)
            };
            let hop_speed = if is_silence {
                SILENCE_HOP_MULTIPLIER.max(speed)
            } else {
                speed
            };
            self.synthesize_hop(best, written);
            written += self.hop_size;
            self.analysis_pos += self.hop_size as f64 * hop_speed;
            self.last_speed = hop_speed;
        }

        self.pending_len = written;
        self.compact();
    }

    /// Emits `template` then remaining unread samples directly, leaving zero trapped lookahead.
    pub fn exit_to_normal(&mut self) {
        debug_assert_eq!(self.pending_len, 0);
        if self.pending_len > 0 {
            return;
        }
        self.pending_start = 0;
        let mut written = 0usize;
        if self.active {
            self.pending_out[..self.hop_size].copy_from_slice(&self.template);
            written += self.hop_size;
            if self.template_end < self.input_len {
                let remainder = &self.buffer[self.template_end..self.input_len];
                self.pending_out[written..written + remainder.len()].copy_from_slice(remainder);
                written += remainder.len();
            }
        } else if self.input_len > 0 {
            self.pending_out[..self.input_len].copy_from_slice(&self.buffer[..self.input_len]);
            written += self.input_len;
        }
        self.pending_len = written;
        self.input_len = 0;
        self.active = false;
        self.analysis_pos = 0.0;
        self.template_end = 0;
        self.last_speed = 1.0;
    }

    pub fn reset(&mut self) {
        self.input_len = 0;
        self.pending_start = 0;
        self.pending_len = 0;
        self.active = false;
        self.analysis_pos = 0.0;
        self.template_end = 0;
        self.last_speed = 1.0;
        self.template.fill(0.0);
    }

    fn find_best_match(&self, nominal: usize, min_candidate: usize, max_candidate: usize) -> usize {
        let clamped_nominal = nominal.clamp(min_candidate, max_candidate);
        if min_candidate >= max_candidate {
            return clamped_nominal;
        }
        let mut best_offset = clamped_nominal;
        let mut best_score = f32::NEG_INFINITY;
        let mut offset = min_candidate;
        while offset <= max_candidate {
            let score = self.correlation_score(offset, self.coarse_stride);
            if score > best_score {
                best_score = score;
                best_offset = offset;
            }
            offset += self.coarse_stride;
        }
        if self.coarse_stride == 1 {
            return best_offset;
        }
        let fine_start = best_offset
            .saturating_sub(self.coarse_stride)
            .max(min_candidate);
        let fine_end = (best_offset + self.coarse_stride).min(max_candidate);
        let mut fine_best = best_offset;
        let mut fine_best_score = f32::NEG_INFINITY;
        for offset in fine_start..=fine_end {
            let score = self.correlation_score(offset, 1);
            if score > fine_best_score {
                fine_best_score = score;
                fine_best = offset;
            }
        }
        fine_best
    }

    fn correlation_score(&self, offset: usize, stride: usize) -> f32 {
        let mut dot = 0.0f32;
        let mut candidate_energy = 0.0f32;
        let mut index = 0usize;
        while index < self.hop_size {
            let target = self.template[index];
            let candidate = self.buffer[offset + index];
            dot += target * candidate;
            candidate_energy += candidate * candidate;
            index += stride;
        }
        dot / (candidate_energy + ENERGY_EPSILON).sqrt()
    }

    fn synthesize_hop(&mut self, best: usize, out_offset: usize) {
        for index in 0..self.hop_size {
            let weight = self.fade_in[index];
            self.pending_out[out_offset + index] =
                (1.0 - weight) * self.template[index] + weight * self.buffer[best + index];
        }
        self.template
            .copy_from_slice(&self.buffer[best + self.hop_size..best + self.frame_size]);
        self.template_end = best + self.frame_size;
    }

    fn compact(&mut self) {
        let discard = (self.analysis_pos.floor() as usize)
            .saturating_sub(self.search_radius)
            .min(self.template_end);
        if discard == 0 {
            return;
        }
        self.buffer.copy_within(discard..self.input_len, 0);
        self.input_len -= discard;
        self.analysis_pos -= discard as f64;
        self.template_end -= discard;
    }
}

fn build_raised_cosine(length: usize) -> Box<[f32]> {
    (0..length)
        .map(|index| 0.5 * (1.0 - (PI * (index as f32 + 0.5) / length as f32).cos()))
        .collect()
}

fn energy(samples: &[f32]) -> f32 {
    samples.iter().map(|sample| sample * sample).sum()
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
    use super::*;

    fn tone(rate: u32, samples: usize) -> Vec<f32> {
        (0..samples)
            .map(|index| {
                let phase = 2.0 * std::f64::consts::PI * 440.0 * index as f64 / f64::from(rate);
                (0.5 * (phase + std::f64::consts::FRAC_PI_4).sin()) as f32
            })
            .collect()
    }

    fn tone_step(rate: u32) -> f32 {
        0.5 * 2.0 * std::f32::consts::PI * 440.0 / rate as f32 * 1.02
    }

    fn largest_step(stream: &[f32]) -> f32 {
        stream
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0, f32::max)
    }

    #[test]
    fn compresses_across_standard_sample_rates_without_clicks_or_trapped_tail() {
        for rate in [8_000, 16_000, 44_100, 48_000, 96_000] {
            let mut wsola = StreamWsola::new(rate);
            let input = tone(rate, rate as usize);
            let mut output = Vec::with_capacity(input.len());
            let mut cursor = 0;
            while cursor < input.len() {
                let taken = wsola.append_slice(&input[cursor..]);
                cursor += taken;
                wsola.process_accelerate(1.25);
                output.extend_from_slice(wsola.pending_slice());
                wsola.consume_pending(wsola.pending_len());
            }
            wsola.exit_to_normal();
            output.extend_from_slice(wsola.pending_slice());
            wsola.consume_pending(wsola.pending_len());

            assert!(!wsola.is_active());
            assert_eq!(wsola.buffered_samples(), 0);
            let expected = input.len() as f64 / 1.25;
            assert!(
                ((output.len() as f64) - expected).abs() / expected < 0.08,
                "rate {rate}: got {} vs expected {expected}",
                output.len()
            );
            let step = largest_step(&output);
            assert!(
                step <= tone_step(rate),
                "rate {rate}: click step {step} > {}",
                tone_step(rate)
            );
        }
    }

    #[test]
    fn silence_compression_does_not_skip_a_plosive_onset_following_silence() {
        let rate = 48_000;
        let mut wsola = StreamWsola::new(rate);
        let hop = wsola.hop_size();
        // 40 ms silence, then a sharp plosive spike inside the upcoming candidate frame.
        let mut input = vec![0.0f32; hop * 12];
        let onset_at = hop * 4 + 20;
        for (offset, sample) in tone(rate, hop * 4).into_iter().enumerate() {
            input[onset_at + offset] = sample;
        }
        let mut output = Vec::new();
        let mut cursor = 0;
        while cursor < input.len() {
            cursor += wsola.append_slice(&input[cursor..]);
            wsola.process_accelerate(1.08);
            output.extend_from_slice(wsola.pending_slice());
            wsola.consume_pending(wsola.pending_len());
        }
        wsola.exit_to_normal();
        output.extend_from_slice(wsola.pending_slice());
        wsola.consume_pending(wsola.pending_len());

        // Energy from the onset must be preserved without chopping its leading peak.
        let input_energy: f32 = input.iter().map(|s| s * s).sum();
        let output_energy: f32 = output.iter().map(|s| s * s).sum();
        assert!(output_energy > input_energy * 0.7);
        assert!(output.iter().any(|sample| sample.abs() > 0.45));
    }
}
