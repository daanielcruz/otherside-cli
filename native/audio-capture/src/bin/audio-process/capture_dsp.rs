//! Microphone conditioning before IPC delivery: an 80 Hz Butterworth high-pass filter in f64,
//! an upward-only AGC gated above the noise floor, and a soft limiter above 0.89.

use std::f64::consts::PI;

const HIGH_PASS_HZ: f64 = 80.0;
/// Target RMS for upward-only makeup gain (-18 dBFS).
const TARGET_RMS: f32 = 0.125_892_54;
/// Maximum upward gain with system voice processing (+6 dB).
const MAX_GAIN_WITH_VPIO: f32 = 1.995_262_3;
/// Maximum upward gain without system voice processing (+12 dB).
const MAX_GAIN_WITHOUT_VPIO: f32 = 3.981_071_7;
const INITIAL_NOISE_FLOOR: f32 = 0.002;
const MIN_NOISE_FLOOR: f32 = 0.000_1;
const MAX_NOISE_FLOOR: f32 = 0.05;
const MAX_CREEP_NOISE_FLOOR: f32 = 0.02;
const SPEECH_GATE_MULTIPLIER: f32 = 3.0;
const NOISE_FALL_ALPHA: f32 = 0.1;
const NOISE_RISE_ALPHA: f32 = 0.005;
/// Slow upward drift (+0.1% per block) so steady noise above 3x the initial floor is absorbed.
const NOISE_CREEP_RATE: f32 = 0.001;
const GAIN_ATTACK_SECONDS: f64 = 0.010;
const GAIN_RELEASE_SECONDS: f64 = 0.150;
const LIMITER_THRESHOLD: f32 = 0.89;

struct HighPass {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl HighPass {
    fn new(sample_rate: u32) -> Self {
        let rate = f64::from(sample_rate.max(1));
        let omega = 2.0 * PI * HIGH_PASS_HZ / rate;
        let cos_w = omega.cos();
        let sin_w = omega.sin();
        // Second-order Butterworth: Q = 1 / sqrt(2), so sin(w) / (2 * Q) = sin(w) / sqrt(2).
        let alpha = sin_w / 2.0_f64.sqrt();
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w) * 0.5) / a0,
            b1: -(1.0 + cos_w) / a0,
            b2: ((1.0 + cos_w) * 0.5) / a0,
            a1: (-2.0 * cos_w) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn process(&mut self, sample: f32) -> f32 {
        let x = f64::from(sample);
        if !x.is_finite() {
            return 0.0;
        }
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y as f32
    }
}

pub struct InputDsp {
    high_pass: HighPass,
    max_gain: f32,
    gain: f32,
    noise_floor: f32,
    attack_coeff: f32,
    release_coeff: f32,
}

impl InputDsp {
    pub fn new(input_rate: u32, with_vpio: bool) -> Self {
        let rate = f64::from(input_rate.max(1));
        let max_gain = if with_vpio {
            MAX_GAIN_WITH_VPIO
        } else {
            MAX_GAIN_WITHOUT_VPIO
        };
        Self {
            high_pass: HighPass::new(input_rate),
            max_gain,
            gain: 1.0,
            noise_floor: INITIAL_NOISE_FLOOR,
            attack_coeff: (1.0 - (-1.0 / (rate * GAIN_ATTACK_SECONDS)).exp()) as f32,
            release_coeff: (1.0 - (-1.0 / (rate * GAIN_RELEASE_SECONDS)).exp()) as f32,
        }
    }

    #[cfg(test)]
    pub fn gain(&self) -> f32 {
        self.gain
    }

    pub fn process_into(&mut self, input: &[f32], output: &mut Vec<f32>) {
        output.clear();
        if input.is_empty() {
            return;
        }
        output.reserve(input.len());
        let mut energy = 0.0_f64;
        for &sample in input {
            let filtered = self.high_pass.process(sample);
            energy += f64::from(filtered) * f64::from(filtered);
            output.push(filtered);
        }
        let rms = (energy / input.len() as f64).sqrt() as f32;
        let desired_gain = self.update_gain_target(rms);
        for sample in output.iter_mut() {
            self.step_gain(desired_gain);
            *sample = soft_limit(*sample * self.gain);
        }
    }

    fn update_gain_target(&mut self, rms: f32) -> f32 {
        if rms < self.noise_floor {
            self.noise_floor = (self.noise_floor + NOISE_FALL_ALPHA * (rms - self.noise_floor))
                .clamp(MIN_NOISE_FLOOR, MAX_NOISE_FLOOR);
            return 1.0;
        }
        if rms <= SPEECH_GATE_MULTIPLIER * self.noise_floor {
            self.noise_floor = (self.noise_floor + NOISE_RISE_ALPHA * (rms - self.noise_floor))
                .clamp(MIN_NOISE_FLOOR, MAX_NOISE_FLOOR);
            return 1.0;
        }
        if self.noise_floor < MAX_CREEP_NOISE_FLOOR {
            self.noise_floor =
                (self.noise_floor * (1.0 + NOISE_CREEP_RATE)).min(MAX_CREEP_NOISE_FLOOR);
        }
        (TARGET_RMS / rms).clamp(1.0, self.max_gain)
    }

    fn step_gain(&mut self, target: f32) {
        if self.gain == target {
            return;
        }
        let coeff = if target < self.gain {
            self.attack_coeff
        } else {
            self.release_coeff
        };
        let next = self.gain + coeff * (target - self.gain);
        // Snap when within epsilon or when f32 rounding stalls the step short of the target.
        self.gain = if (next - target).abs() < 1e-6 || next == self.gain {
            target
        } else {
            next
        }
        .clamp(1.0, self.max_gain);
    }
}

fn soft_limit(sample: f32) -> f32 {
    if !sample.is_finite() {
        return 0.0;
    }
    let abs = sample.abs();
    if abs <= LIMITER_THRESHOLD {
        return sample;
    }
    let headroom = 1.0 - LIMITER_THRESHOLD;
    let excess = (abs - LIMITER_THRESHOLD) / headroom;
    let limited = LIMITER_THRESHOLD + headroom * excess.tanh();
    limited.copysign(sample).clamp(-1.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::{HighPass, InputDsp, MAX_GAIN_WITHOUT_VPIO, MAX_GAIN_WITH_VPIO};
    use std::f64::consts::PI;

    fn sine(rate: u32, freq: f64, amplitude: f32, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| amplitude * (2.0 * PI * freq * i as f64 / f64::from(rate)).sin() as f32)
            .collect()
    }

    fn rms(samples: &[f32]) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        let energy: f64 = samples.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        (energy / samples.len() as f64).sqrt()
    }

    #[test]
    fn high_pass_attenuates_30hz_and_passes_200hz_across_rates() {
        for rate in [16_000u32, 24_000, 44_100, 48_000] {
            let frames = rate as usize;
            let settle = frames / 2;
            let low = sine(rate, 30.0, 0.3, frames);
            let high = sine(rate, 200.0, 0.3, frames);

            let mut hpf_low = HighPass::new(rate);
            let out_low: Vec<f32> = low.iter().map(|&s| hpf_low.process(s)).collect();
            let ratio_low = rms(&out_low[settle..]) / rms(&low[settle..]);
            let db_low = 20.0 * ratio_low.log10();
            assert!(
                db_low <= -12.0,
                "rate {rate}: expected 30 Hz <= -12 dB, got {db_low:.2} dB"
            );

            let mut hpf_high = HighPass::new(rate);
            let out_high: Vec<f32> = high.iter().map(|&s| hpf_high.process(s)).collect();
            let ratio_high = rms(&out_high[settle..]) / rms(&high[settle..]);
            let db_high = 20.0 * ratio_high.log10();
            assert!(
                db_high.abs() <= 0.5,
                "rate {rate}: expected 200 Hz near unity, got {db_high:.2} dB"
            );
        }
    }

    #[test]
    fn agc_stays_at_unity_for_loud_tone_and_silence_below_gate() {
        let rate = 48_000;
        let block = 480;
        let loud_peak = 10.0_f32.powf(-9.0 / 20.0);
        let loud = sine(rate, 1_000.0, loud_peak, rate as usize);
        let mut dsp = InputDsp::new(rate, false);
        let mut out = Vec::new();
        for chunk in loud.chunks(block) {
            dsp.process_into(chunk, &mut out);
        }
        assert_eq!(dsp.gain(), 1.0);

        let mut quiet_dsp = InputDsp::new(rate, false);
        let quiet_tone = sine(rate, 440.0, 0.002, block);
        for _ in 0..100 {
            quiet_dsp.process_into(&quiet_tone, &mut out);
            assert_eq!(quiet_dsp.gain(), 1.0);
        }
        let silence = vec![0.0f32; block];
        for _ in 0..100 {
            quiet_dsp.process_into(&silence, &mut out);
            assert_eq!(quiet_dsp.gain(), 1.0);
        }
    }

    #[test]
    fn agc_respects_vpio_and_non_vpio_gain_caps() {
        let rate = 48_000;
        let block = 480;
        let quiet_speech = sine(rate, 440.0, 0.02, rate as usize * 2);
        let mut out = Vec::new();

        let mut with_vpio = InputDsp::new(rate, true);
        for chunk in quiet_speech.chunks(block) {
            with_vpio.process_into(chunk, &mut out);
            assert!(with_vpio.gain() >= 1.0 && with_vpio.gain() <= MAX_GAIN_WITH_VPIO + 1e-5);
        }
        assert!(with_vpio.gain() > 1.9 && with_vpio.gain() <= MAX_GAIN_WITH_VPIO);

        let mut without_vpio = InputDsp::new(rate, false);
        for chunk in quiet_speech.chunks(block) {
            without_vpio.process_into(chunk, &mut out);
            assert!(
                without_vpio.gain() >= 1.0 && without_vpio.gain() <= MAX_GAIN_WITHOUT_VPIO + 1e-5
            );
        }
        assert!(without_vpio.gain() > 3.9 && without_vpio.gain() <= MAX_GAIN_WITHOUT_VPIO);
    }

    #[test]
    fn soft_limiter_never_exceeds_unity() {
        let mut dsp = InputDsp::new(48_000, false);
        let mut out = Vec::new();
        let extreme = [0.0f32, 0.5, 0.89, 1.0, 2.0, -5.0, 100.0, -100.0, f32::NAN, f32::INFINITY];
        dsp.process_into(&extreme, &mut out);
        for sample in out {
            assert!(sample.is_finite() && sample.abs() <= 1.0);
        }
    }

    #[test]
    fn noise_floor_creeps_for_steady_noise_without_learning_a_short_quiet_sentence() {
        let rate = 48_000;
        let block = 480;
        let mut out = Vec::new();

        // A 3-second quiet sentence (amplitude 0.02, RMS ~0.014) keeps gain boosted.
        let sentence = sine(rate, 440.0, 0.02, rate as usize * 3);
        let mut speech_dsp = InputDsp::new(rate, false);
        for chunk in sentence.chunks(block) {
            speech_dsp.process_into(chunk, &mut out);
        }
        assert!(speech_dsp.gain() > 3.5);
        assert!(speech_dsp.noise_floor < 0.004);

        // Steady noise above 3x the initial floor (0.01 RMS) is absorbed until AGC returns to 1.0.
        let mut noise_dsp = InputDsp::new(rate, false);
        let noise_peak = 0.01 * 2.0_f32.sqrt();
        let noise = sine(rate, 440.0, noise_peak, block);
        for _ in 0..1_000 {
            noise_dsp.process_into(&noise, &mut out);
        }
        assert_eq!(noise_dsp.gain(), 1.0);

        // Even very loud steady noise caps the creep floor at 0.02.
        let mut loud_dsp = InputDsp::new(rate, false);
        let loud = sine(rate, 440.0, 0.2, block);
        for _ in 0..4_000 {
            loud_dsp.process_into(&loud, &mut out);
        }
        assert!(loud_dsp.noise_floor <= 0.02);
        assert!((loud_dsp.noise_floor - 0.02).abs() < 1e-5);
    }
}
