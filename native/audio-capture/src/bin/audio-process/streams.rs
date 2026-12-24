use crate::devices::Direction;
use crate::queue::HwRing;
use cpal::traits::DeviceTrait;
use cpal::{
    Device, FromSample, Sample, SampleFormat, SizedSample, Stream, StreamConfig, StreamError,
    SupportedStreamConfigRange,
};
use std::sync::Arc;

const FORMAT_PREFERENCE: [SampleFormat; 3] =
    [SampleFormat::F32, SampleFormat::I16, SampleFormat::U16];
/// Inactive channels must sit below -65 dBFS and more than 20 dB beneath the loudest channel.
const INACTIVE_CHANNEL_CEILING: f32 = 0.000_562_341_3;
const ACTIVE_CHANNEL_RATIO: f32 = 10.0;
const DOWNMIX_SLEW_MILLISECONDS: f64 = 50.0;
const CALLBACK_BUFFER_CAPACITY: usize = 4_096;

fn buffer_capacity(config: &StreamConfig, ratio: f64) -> usize {
    let fixed_frames = match config.buffer_size {
        cpal::BufferSize::Fixed(frames) => frames as usize,
        cpal::BufferSize::Default => 0,
    };
    let scaled = (fixed_frames as f64 * ratio.max(1.0)).ceil() as usize + 2;
    CALLBACK_BUFFER_CAPACITY.max(fixed_frames).max(scaled)
}

/// A stream shape the device offers: what `pick` chooses among.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Offer {
    pub channels: u16,
    pub min_rate: u32,
    pub max_rate: u32,
    pub format: SampleFormat,
}

impl From<&SupportedStreamConfigRange> for Offer {
    fn from(range: &SupportedStreamConfigRange) -> Self {
        Self {
            channels: range.channels(),
            min_rate: range.min_sample_rate(),
            max_rate: range.max_sample_rate(),
            format: range.sample_format(),
        }
    }
}

/// The offer that runs at `rate` with a format we convert, fewest channels first.
pub fn pick(offers: &[Offer], rate: u32) -> Option<Offer> {
    offers
        .iter()
        .filter(|offer| offer.channels > 0 && offer.min_rate <= rate && rate <= offer.max_rate)
        .filter_map(|offer| {
            let rank = FORMAT_PREFERENCE
                .iter()
                .position(|format| *format == offer.format)?;
            Some((rank, offer.channels, *offer))
        })
        .min_by_key(|(rank, channels, _)| (*rank, *channels))
        .map(|(_, _, offer)| offer)
}

fn offers(device: &Device, direction: Direction) -> Result<Vec<Offer>, String> {
    let ranges: Vec<SupportedStreamConfigRange> = match direction {
        Direction::Input => device
            .supported_input_configs()
            .map_err(|error| error.to_string())?
            .collect(),
        Direction::Output => device
            .supported_output_configs()
            .map_err(|error| error.to_string())?
            .collect(),
    };
    Ok(ranges.iter().map(Offer::from).collect())
}

/// A configuration at exactly `rate`, for a voice I/O whose rates must not change.
pub fn config_at(
    device: &Device,
    direction: Direction,
    rate: u32,
) -> Result<(StreamConfig, SampleFormat), String> {
    let offer = pick(&offers(device, direction)?, rate)
        .ok_or_else(|| format!("the {} device does not run at {rate} Hz", direction.label()))?;
    let config = StreamConfig {
        channels: offer.channels,
        sample_rate: rate,
        buffer_size: cpal::BufferSize::Default,
    };
    Ok((config, offer.format))
}

/// `rate` when the device offers it, else the device's own default.
pub fn config_near(
    device: &Device,
    direction: Direction,
    rate: u32,
) -> Result<(StreamConfig, SampleFormat), String> {
    if let Ok(found) = config_at(device, direction, rate) {
        return Ok(found);
    }
    let supported = match direction {
        Direction::Input => device.default_input_config(),
        Direction::Output => device.default_output_config(),
    }
    .map_err(|error| error.to_string())?;
    let format = supported.sample_format();
    Ok((supported.into(), format))
}

struct Downmixer {
    channels: usize,
    gain: f64,
    slew_step: f64,
    energies: Vec<f64>,
}

impl Downmixer {
    fn new(channels: usize, sample_rate: u32) -> Self {
        let base = 1.0 / channels as f64;
        let slew_samples =
            (f64::from(sample_rate.max(1)) * DOWNMIX_SLEW_MILLISECONDS / 1000.0).max(1.0);
        Self {
            channels,
            gain: base,
            slew_step: (1.0 - base) / slew_samples,
            energies: vec![0.0; channels],
        }
    }

    #[cfg(test)]
    fn gain(&self) -> f32 {
        self.gain as f32
    }

    fn process_into<T>(&mut self, samples: &[T], output: &mut Vec<f32>)
    where
        T: Sample + SizedSample,
        f32: FromSample<T>,
    {
        output.clear();
        let channels = self.channels;
        let frames = samples.len() / channels;
        if frames == 0 {
            return;
        }
        let target = if channels == 1 {
            1.0
        } else {
            self.energies.fill(0.0);
            for frame in samples.chunks_exact(channels) {
                for (channel, sample) in frame.iter().enumerate() {
                    let value = f64::from(f32::from_sample(*sample));
                    self.energies[channel] += value * value;
                }
            }
            let max_rms = self
                .energies
                .iter()
                .map(|energy| (energy / frames as f64).sqrt() as f32)
                .fold(0.0f32, f32::max);
            if max_rms <= INACTIVE_CHANNEL_CEILING {
                // Hold the current gain during silence so a single-mic interface does not pump.
                self.gain
            } else {
                let active = self
                    .energies
                    .iter()
                    .filter(|energy| {
                        let rms = (**energy / frames as f64).sqrt() as f32;
                        let inactive = rms < INACTIVE_CHANNEL_CEILING
                            && rms * ACTIVE_CHANNEL_RATIO < max_rms;
                        !inactive
                    })
                    .count()
                    .max(1);
                1.0 / active as f64
            }
        };
        output.reserve(frames);
        for frame in samples.chunks_exact(channels) {
            if self.gain < target {
                self.gain = (self.gain + self.slew_step).min(target);
            } else if self.gain > target {
                self.gain = (self.gain - self.slew_step).max(target);
            }
            let sum: f32 = frame.iter().map(|sample| f32::from_sample(*sample)).sum();
            output.push(sum * self.gain as f32);
        }
    }
}

struct InputResampler {
    ratio: f64,
    pos: f64,
    prev: f32,
}

impl InputResampler {
    fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            ratio: f64::from(from_rate.max(1)) / f64::from(to_rate.max(1)),
            pos: 0.0,
            prev: 0.0,
        }
    }

    fn process_into(&mut self, input: &[f32], output: &mut Vec<f32>) {
        output.clear();
        if input.is_empty() {
            return;
        }
        if (self.ratio - 1.0).abs() < f64::EPSILON {
            output.extend_from_slice(input);
            return;
        }
        let last_index = (input.len() - 1) as f64;
        while self.pos < last_index {
            let sample = if self.pos < 0.0 {
                let frac = (self.pos + 1.0) as f32;
                self.prev + (input[0] - self.prev) * frac
            } else {
                let index = self.pos as usize;
                let frac = (self.pos - index as f64) as f32;
                input[index] + (input[index + 1] - input[index]) * frac
            };
            output.push(sample);
            self.pos += self.ratio;
        }
        self.prev = input[input.len() - 1];
        self.pos -= input.len() as f64;
    }
}

struct OutputResampler {
    ratio: f64,
    pos: f64,
    buffer: Vec<f32>,
    scratch: Vec<f32>,
}

impl OutputResampler {
    #[cfg(test)]
    fn new(from_rate: u32, to_rate: u32) -> Self {
        Self::with_capacity(from_rate, to_rate, CALLBACK_BUFFER_CAPACITY)
    }

    fn with_capacity(from_rate: u32, to_rate: u32, capacity: usize) -> Self {
        Self {
            ratio: f64::from(from_rate.max(1)) / f64::from(to_rate.max(1)),
            pos: 0.0,
            buffer: Vec::with_capacity(capacity),
            scratch: Vec::with_capacity(capacity),
        }
    }

    fn pull_into(&mut self, output: &mut [f32], mut pull: impl FnMut(&mut [f32])) {
        if output.is_empty() {
            return;
        }
        if (self.ratio - 1.0).abs() < f64::EPSILON {
            pull(output);
            return;
        }
        let last_pos = self.pos + (output.len() - 1) as f64 * self.ratio;
        let required = last_pos.floor() as usize + 2;
        if self.buffer.len() < required {
            let deficit = required - self.buffer.len();
            self.scratch.resize(deficit, 0.0);
            pull(&mut self.scratch[..deficit]);
            self.buffer.extend_from_slice(&self.scratch[..deficit]);
        }
        for slot in output.iter_mut() {
            let index = self.pos as usize;
            let frac = (self.pos - index as f64) as f32;
            *slot = self.buffer[index] + (self.buffer[index + 1] - self.buffer[index]) * frac;
            self.pos += self.ratio;
        }
        let drop_count = (self.pos as usize).min(self.buffer.len());
        self.buffer.drain(..drop_count);
        self.pos -= drop_count as f64;
    }
}

fn input_stream<T>(
    device: &Device,
    config: &StreamConfig,
    output_rate: u32,
    mut deliver: impl FnMut(&[f32]) + Send + 'static,
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<Stream, String>
where
    T: Sample + SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    if channels == 0 {
        return Err("microphone reported zero channels".into());
    }
    let mut downmixer = Downmixer::new(channels, config.sample_rate);
    let mut resampler = InputResampler::new(config.sample_rate, output_rate);
    let capacity = buffer_capacity(
        config,
        f64::from(output_rate.max(1)) / f64::from(config.sample_rate.max(1)),
    );
    let mut mono = Vec::with_capacity(capacity);
    let mut resampled = Vec::with_capacity(capacity);
    device
        .build_input_stream(
            config,
            move |samples: &[T], _| {
                downmixer.process_into(samples, &mut mono);
                resampler.process_into(&mono, &mut resampled);
                if !resampled.is_empty() {
                    deliver(&resampled);
                }
            },
            on_error,
            None,
        )
        .map_err(|error| error.to_string())
}

/// A microphone stream delivering mono float samples resampled to `output_rate`.
pub fn build_input(
    device: &Device,
    config: &StreamConfig,
    format: SampleFormat,
    output_rate: u32,
    deliver: impl FnMut(&[f32]) + Send + 'static,
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<Stream, String> {
    match format {
        SampleFormat::F32 => input_stream::<f32>(device, config, output_rate, deliver, on_error),
        SampleFormat::I16 => input_stream::<i16>(device, config, output_rate, deliver, on_error),
        SampleFormat::U16 => input_stream::<u16>(device, config, output_rate, deliver, on_error),
        _ => Err(format!("unsupported microphone sample format {format}")),
    }
}

fn output_stream<T>(
    device: &Device,
    config: &StreamConfig,
    queue: Arc<HwRing>,
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<Stream, String>
where
    T: Sample + SizedSample + FromSample<f32>,
{
    let channels = config.channels as usize;
    if channels == 0 {
        return Err("speaker reported zero channels".into());
    }
    let capacity = buffer_capacity(
        config,
        f64::from(queue.output_rate().max(1)) / f64::from(config.sample_rate.max(1)),
    );
    let mut resampler =
        OutputResampler::with_capacity(queue.output_rate(), config.sample_rate, capacity);
    let mut mono = Vec::with_capacity(capacity);
    device
        .build_output_stream(
            config,
            move |samples: &mut [T], _| {
                mono.resize(samples.len() / channels, 0f32);
                resampler.pull_into(&mut mono, |chunk| queue.pull(chunk));
                for (frame, sample) in samples.chunks_exact_mut(channels).zip(&mono) {
                    frame.fill(T::from_sample(*sample));
                }
            },
            on_error,
            None,
        )
        .map_err(|error| error.to_string())
}

/// A speaker stream playing the queue, the mono signal on every channel.
pub fn build_output(
    device: &Device,
    config: &StreamConfig,
    format: SampleFormat,
    queue: Arc<HwRing>,
    on_error: impl FnMut(StreamError) + Send + 'static,
) -> Result<Stream, String> {
    match format {
        SampleFormat::F32 => output_stream::<f32>(device, config, queue, on_error),
        SampleFormat::I16 => output_stream::<i16>(device, config, queue, on_error),
        SampleFormat::U16 => output_stream::<u16>(device, config, queue, on_error),
        _ => Err(format!("unsupported speaker sample format {format}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{pick, Downmixer, InputResampler, Offer, OutputResampler};
    use cpal::SampleFormat;

    fn offer(channels: u16, min_rate: u32, max_rate: u32, format: SampleFormat) -> Offer {
        Offer {
            channels,
            min_rate,
            max_rate,
            format,
        }
    }

    #[test]
    fn prefers_float_then_fewer_channels_at_the_rate() {
        let offers = [
            offer(2, 44_100, 48_000, SampleFormat::I16),
            offer(2, 48_000, 48_000, SampleFormat::F32),
            offer(1, 8_000, 96_000, SampleFormat::F32),
        ];
        assert_eq!(pick(&offers, 48_000), Some(offers[2]));
    }

    #[test]
    fn takes_an_integer_format_when_no_float_one_runs_at_the_rate() {
        let offers = [
            offer(2, 44_100, 44_100, SampleFormat::F32),
            offer(2, 48_000, 48_000, SampleFormat::I16),
        ];
        assert_eq!(pick(&offers, 48_000), Some(offers[1]));
    }

    #[test]
    fn finds_nothing_when_the_rate_or_format_is_not_offered() {
        assert_eq!(
            pick(&[offer(2, 44_100, 44_100, SampleFormat::F32)], 48_000),
            None
        );
        assert_eq!(
            pick(&[offer(2, 48_000, 48_000, SampleFormat::I32)], 48_000),
            None
        );
    }

    #[test]
    fn coherent_dual_mono_downmixes_at_half_gain() {
        let mut downmixer = Downmixer::new(2, 48_000);
        let input: Vec<f32> = [0.4f32, 0.4].repeat(480);
        let mut out = Vec::new();
        downmixer.process_into(&input, &mut out);
        assert_eq!(downmixer.gain(), 0.5);
        assert!(out.iter().all(|&sample| (sample - 0.4).abs() < 1e-6));
    }

    #[test]
    fn single_dead_channel_slews_to_unity_over_50ms_without_a_step() {
        let rate = 48_000u32;
        let slew_frames = (rate / 20) as usize;
        let mut downmixer = Downmixer::new(2, rate);
        let input: Vec<f32> = [0.4f32, 0.0].repeat(slew_frames);
        let mut out = Vec::new();
        downmixer.process_into(&input, &mut out);
        assert!((downmixer.gain() - 1.0).abs() < 1e-5);
        assert!((out[0] - 0.2).abs() < 1e-3);
        assert!((out[slew_frames - 1] - 0.4).abs() < 1e-5);
        let max_step = out
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0f32, f32::max);
        assert!(max_step < 0.001, "expected smooth slew, got step {max_step}");

        // An inactive channel above -65 dBFS keeps gain at 0.5.
        let mut noisy = Downmixer::new(2, rate);
        let above_floor: Vec<f32> = [0.4f32, 0.001].repeat(slew_frames);
        noisy.process_into(&above_floor, &mut out);
        assert_eq!(noisy.gain(), 0.5);

        // An inactive channel below -65 dBFS but less than 20 dB below active keeps gain at 0.5.
        let mut close = Downmixer::new(2, rate);
        let within_20db: Vec<f32> = [0.002f32, 0.0004].repeat(slew_frames);
        close.process_into(&within_20db, &mut out);
        assert_eq!(close.gain(), 0.5);
    }

    #[test]
    fn converts_24khz_and_48khz_linearly_both_ways() {
        let mut up = InputResampler::new(24_000, 48_000);
        let mut out = Vec::new();
        up.process_into(&[0.0, 1.0, 2.0, 3.0], &mut out);
        assert_eq!(out, vec![0.0, 0.5, 1.0, 1.5, 2.0, 2.5]);
        up.process_into(&[4.0, 5.0, 6.0, 7.0], &mut out);
        assert_eq!(out, vec![3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5]);

        let mut down = OutputResampler::new(48_000, 24_000);
        let mut src = 0usize;
        let mut dst = vec![0.0f32; 4];
        down.pull_into(&mut dst, |chunk| {
            for slot in chunk.iter_mut() {
                *slot = src as f32;
                src += 1;
            }
        });
        assert_eq!(dst, vec![0.0, 2.0, 4.0, 6.0]);

        let mut up_out = OutputResampler::new(24_000, 48_000);
        let mut src_up = 0usize;
        let mut dst_up = vec![0.0f32; 6];
        up_out.pull_into(&mut dst_up, |chunk| {
            for slot in chunk.iter_mut() {
                *slot = src_up as f32;
                src_up += 1;
            }
        });
        assert_eq!(dst_up, vec![0.0, 0.5, 1.0, 1.5, 2.0, 2.5]);
        up_out.pull_into(&mut dst_up, |chunk| {
            for slot in chunk.iter_mut() {
                *slot = src_up as f32;
                src_up += 1;
            }
        });
        assert_eq!(dst_up, vec![3.0, 3.5, 4.0, 4.5, 5.0, 5.5]);
    }
}
