use std::ffi::CStr;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use opusic_sys::{
    opus_decode_float, opus_decoder_create, opus_decoder_destroy, opus_encode_float,
    opus_encoder_create, opus_encoder_ctl, opus_encoder_destroy, opus_strerror, OpusDecoder,
    OpusEncoder, OPUS_APPLICATION_VOIP, OPUS_OK, OPUS_SET_INBAND_FEC_REQUEST,
    OPUS_SET_PACKET_LOSS_PERC_REQUEST, OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_VOICE,
};

pub const SAMPLE_RATE: i32 = 48_000;
pub const FRAME_SAMPLES: usize = 960;
/// The longest packet Opus carries: 120 ms at 48 kHz.
const MAX_PACKET_SAMPLES: usize = 5_760;
const CHANNELS: i32 = 1;
const MAX_PACKET_BYTES: usize = 1_275;
const EXPECTED_LOSS_PERCENT: i32 = 10;

fn opus_error(code: i32) -> String {
    // SAFETY: `opus_strerror` returns a static NUL-terminated string for any error code.
    let message = unsafe { CStr::from_ptr(opus_strerror(code)) };
    format!("opus: {}", message.to_string_lossy())
}

/// Opus encoder for 48 kHz mono speech in 20 ms frames, with in-band error correction.
pub struct Encoder {
    state: *mut OpusEncoder,
}

impl Encoder {
    fn with_application(application: i32) -> std::result::Result<Self, String> {
        let mut status = OPUS_OK;
        // SAFETY: the arguments are valid constants and `status` outlives the call.
        let state = unsafe { opus_encoder_create(SAMPLE_RATE, CHANNELS, application, &mut status) };
        if status != OPUS_OK || state.is_null() {
            return Err(opus_error(status));
        }
        Ok(Self { state })
    }

    pub fn new() -> std::result::Result<Self, String> {
        let encoder = Self::with_application(OPUS_APPLICATION_VOIP)?;
        for (request, value) in [
            (OPUS_SET_INBAND_FEC_REQUEST, 1i32),
            (OPUS_SET_PACKET_LOSS_PERC_REQUEST, EXPECTED_LOSS_PERCENT),
            (OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_VOICE),
        ] {
            // SAFETY: `state` is a live encoder owned by `encoder`; each request takes one `opus_int32`.
            let result = unsafe { opus_encoder_ctl(encoder.state, request, value) };
            if result != OPUS_OK {
                return Err(opus_error(result));
            }
        }
        Ok(encoder)
    }

    pub fn encode(&mut self, frame: &[f32]) -> std::result::Result<Vec<u8>, String> {
        if frame.len() != FRAME_SAMPLES {
            return Err(format!(
                "an Opus frame is {FRAME_SAMPLES} samples, not {}",
                frame.len()
            ));
        }
        let mut packet = vec![0u8; MAX_PACKET_BYTES];
        // SAFETY: `frame` holds FRAME_SAMPLES samples and `packet` holds MAX_PACKET_BYTES bytes.
        let written = unsafe {
            opus_encode_float(
                self.state,
                frame.as_ptr(),
                FRAME_SAMPLES as i32,
                packet.as_mut_ptr(),
                MAX_PACKET_BYTES as i32,
            )
        };
        if written < 0 {
            return Err(opus_error(written));
        }
        packet.truncate(written as usize);
        Ok(packet)
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: `state` came from `opus_encoder_create` and is destroyed once.
        unsafe { opus_encoder_destroy(self.state) }
    }
}

/// Opus decoder for 48 kHz mono, taking packets of any length the format allows; a missing
/// packet is concealed from what came before, as long as the packet before it.
pub struct Decoder {
    state: *mut OpusDecoder,
    last_packet_samples: usize,
}

impl Decoder {
    pub fn new() -> std::result::Result<Self, String> {
        let mut status = OPUS_OK;
        // SAFETY: the arguments are valid constants and `status` outlives the call.
        let state = unsafe { opus_decoder_create(SAMPLE_RATE, CHANNELS, &mut status) };
        if status != OPUS_OK || state.is_null() {
            return Err(opus_error(status));
        }
        Ok(Self {
            state,
            last_packet_samples: FRAME_SAMPLES,
        })
    }

    pub fn decode(&mut self, packet: Option<&[u8]>) -> std::result::Result<Vec<f32>, String> {
        let (data, length, room) = match packet {
            Some(bytes) if !bytes.is_empty() => {
                let length = i32::try_from(bytes.len())
                    .map_err(|_| "opus: packet exceeds maximum length".to_string())?;
                (bytes.as_ptr(), length, MAX_PACKET_SAMPLES)
            }
            _ => (std::ptr::null(), 0, self.last_packet_samples),
        };
        let mut pcm = vec![0f32; room];
        // SAFETY: `data` is null (concealment) or `length` readable bytes; `pcm` holds `room`.
        let decoded = unsafe {
            opus_decode_float(self.state, data, length, pcm.as_mut_ptr(), room as i32, 0)
        };
        if decoded < 0 {
            return Err(opus_error(decoded));
        }
        pcm.truncate(decoded as usize);
        if !data.is_null() {
            self.last_packet_samples = pcm.len();
        }
        Ok(pcm)
    }

    /// Recovers a lost packet from in-band FEC carried by `next_packet`, falling back to PLC
    /// inside libopus when `next_packet` carries no FEC data.
    pub fn decode_fec(&mut self, next_packet: &[u8]) -> std::result::Result<Vec<f32>, String> {
        if next_packet.is_empty() {
            return self.decode(None);
        }
        let length = i32::try_from(next_packet.len())
            .map_err(|_| "opus: packet exceeds maximum length".to_string())?;
        let room = self.last_packet_samples;
        let mut pcm = vec![0f32; room];
        // SAFETY: `next_packet` has `length` readable bytes and `pcm` holds `room` floats;
        // decode_fec = 1 expects `frame_size` equal to the lost frame's duration (`room`).
        let decoded = unsafe {
            opus_decode_float(
                self.state,
                next_packet.as_ptr(),
                length,
                pcm.as_mut_ptr(),
                room as i32,
                1,
            )
        };
        if decoded < 0 {
            return Err(opus_error(decoded));
        }
        pcm.truncate(decoded as usize);
        Ok(pcm)
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: `state` came from `opus_decoder_create` and is destroyed once.
        unsafe { opus_decoder_destroy(self.state) }
    }
}

/// Little-endian 32-bit float bytes, as JavaScript hands them over, to samples.
pub fn samples_of(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// Samples to little-endian 32-bit float bytes.
pub fn bytes_of(samples: &[f32]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect()
}

#[napi(js_name = "OpusEncoder")]
pub struct OpusEncoderHandle {
    encoder: Encoder,
}

#[napi]
impl OpusEncoderHandle {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        Ok(Self {
            encoder: Encoder::new().map_err(Error::from_reason)?,
        })
    }

    /// One frame of 960 little-endian 32-bit float samples in, one packet out.
    #[napi]
    pub fn encode(&mut self, frame: Buffer) -> Result<Buffer> {
        let packet = self
            .encoder
            .encode(&samples_of(&frame))
            .map_err(Error::from_reason)?;
        Ok(Buffer::from(packet))
    }
}

#[napi(js_name = "OpusDecoder")]
pub struct OpusDecoderHandle {
    decoder: Decoder,
}

#[napi]
impl OpusDecoderHandle {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        Ok(Self {
            decoder: Decoder::new().map_err(Error::from_reason)?,
        })
    }

    /// One packet in, or null to conceal a lost one; its samples out, 960 for a 20 ms packet.
    #[napi]
    pub fn decode(&mut self, packet: Option<Buffer>) -> Result<Buffer> {
        let pcm = self
            .decoder
            .decode(packet.as_ref().map(|bytes| bytes.as_ref()))
            .map_err(Error::from_reason)?;
        Ok(Buffer::from(bytes_of(&pcm)))
    }

    /// Recovers one lost packet from in-band FEC carried inside the following packet.
    #[napi]
    pub fn decode_fec(&mut self, next_packet: Buffer) -> Result<Buffer> {
        let pcm = self
            .decoder
            .decode_fec(next_packet.as_ref())
            .map_err(Error::from_reason)?;
        Ok(Buffer::from(bytes_of(&pcm)))
    }
}

#[cfg(test)]
mod tests {
    use super::{Decoder, Encoder, FRAME_SAMPLES, SAMPLE_RATE};
    use std::f32::consts::TAU;

    fn tone(frames: usize, frequency: f32) -> Vec<f32> {
        (0..frames * FRAME_SAMPLES)
            .map(|index| 0.5 * (TAU * frequency * index as f32 / SAMPLE_RATE as f32).sin())
            .collect()
    }

    fn energy(samples: &[f32]) -> f32 {
        samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32
    }

    fn peak(samples: &[f32]) -> f32 {
        samples
            .iter()
            .map(|sample| sample.abs())
            .fold(0.0, f32::max)
    }

    fn mean(samples: &[f32]) -> f32 {
        samples.iter().sum::<f32>() / samples.len() as f32
    }

    fn largest_step(samples: &[f32]) -> f32 {
        samples
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0, f32::max)
    }

    /// Correlation at the codec's delay, searched over the first 10 ms.
    fn best_correlation(original: &[f32], decoded: &[f32]) -> f32 {
        (0..480)
            .map(|delay| {
                let pairs = original.iter().zip(&decoded[delay..]);
                let (mut cross, mut left, mut right) = (0f32, 0f32, 0f32);
                for (a, b) in pairs {
                    cross += a * b;
                    left += a * a;
                    right += b * b;
                }
                cross / (left.sqrt() * right.sqrt()).max(f32::EPSILON)
            })
            .fold(f32::MIN, f32::max)
    }

    #[test]
    fn a_tone_survives_encode_then_decode_with_its_length_and_energy() {
        let original = tone(50, 440.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        let mut decoded = Vec::new();
        for frame in original.chunks(FRAME_SAMPLES) {
            let packet = encoder.encode(frame).unwrap();
            assert!(!packet.is_empty() && packet.len() < 400);
            let pcm = decoder.decode(Some(&packet)).unwrap();
            assert_eq!(pcm.len(), FRAME_SAMPLES);
            decoded.extend(pcm);
        }
        assert_eq!(decoded.len(), original.len());
        let ratio = energy(&decoded[FRAME_SAMPLES * 5..]) / energy(&original[FRAME_SAMPLES * 5..]);
        assert!((0.7..1.3).contains(&ratio), "energy ratio {ratio}");
        let correlation = best_correlation(
            &original[FRAME_SAMPLES * 5..FRAME_SAMPLES * 45],
            &decoded[FRAME_SAMPLES * 5..],
        );
        assert!(correlation > 0.9, "correlation {correlation}");
    }

    #[test]
    fn a_lost_packet_is_concealed_without_dc_rail() {
        let original = tone(10, 300.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        for frame in original.chunks(FRAME_SAMPLES).take(9) {
            decoder
                .decode(Some(&encoder.encode(frame).unwrap()))
                .unwrap();
        }
        let concealed = decoder.decode(None).unwrap();
        assert_eq!(concealed.len(), FRAME_SAMPLES);
        assert!(energy(&concealed) > 0.01);
        assert!(peak(&concealed) < 0.85, "peak {}", peak(&concealed));
        assert!(mean(&concealed).abs() < 0.05, "dc {}", mean(&concealed));
        let resumed = decoder
            .decode(Some(
                &encoder.encode(&original[FRAME_SAMPLES * 9..]).unwrap(),
            ))
            .unwrap();
        assert!(mean(&resumed).abs() < 0.05, "resumed dc {}", mean(&resumed));
    }

    #[test]
    fn concealing_silence_stays_quiet_without_dc_offset() {
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        for frame in tone(4, 300.0).chunks(FRAME_SAMPLES) {
            decoder
                .decode(Some(&encoder.encode(frame).unwrap()))
                .unwrap();
        }
        let silence = [0.0f32; FRAME_SAMPLES];
        for _ in 0..8 {
            decoder
                .decode(Some(&encoder.encode(&silence).unwrap()))
                .unwrap();
        }
        let concealed = decoder.decode(None).unwrap();
        assert_eq!(concealed.len(), FRAME_SAMPLES);
        assert!(peak(&concealed) < 0.05, "peak {}", peak(&concealed));
        assert!(mean(&concealed).abs() < 0.01, "dc {}", mean(&concealed));
    }

    #[test]
    fn one_byte_comfort_noise_packet_decodes_without_dc_rail() {
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        let mut toc = 0u8;
        for frame in tone(8, 300.0).chunks(FRAME_SAMPLES) {
            let packet = encoder.encode(frame).unwrap();
            toc = packet[0];
            decoder.decode(Some(&packet)).unwrap();
        }
        let dtx = decoder.decode(Some(&[toc])).unwrap();
        assert_eq!(dtx.len(), FRAME_SAMPLES);
        assert!(peak(&dtx) < 0.85, "peak {}", peak(&dtx));
        assert!(mean(&dtx).abs() < 0.05, "dc {}", mean(&dtx));
    }

    #[test]
    fn mode_transition_from_hybrid_to_celt_does_not_spike() {
        let quiet_tone: Vec<f32> = (0..FRAME_SAMPLES)
            .map(|index| 0.05 * (TAU * 300.0 * index as f32 / SAMPLE_RATE as f32).sin())
            .collect();
        let mut voice_encoder = Encoder::new().unwrap();
        let mut celt_encoder =
            Encoder::with_application(opusic_sys::OPUS_APPLICATION_RESTRICTED_LOWDELAY).unwrap();
        let mut decoder = Decoder::new().unwrap();
        for _ in 0..6 {
            let packet = voice_encoder.encode(&quiet_tone).unwrap();
            decoder.decode(Some(&packet)).unwrap();
        }
        let celt_packet = celt_encoder.encode(&quiet_tone).unwrap();
        let transitioned = decoder.decode(Some(&celt_packet)).unwrap();
        assert_eq!(transitioned.len(), FRAME_SAMPLES);
        assert!(peak(&transitioned) < 0.2, "peak {}", peak(&transitioned));
        assert!(
            mean(&transitioned).abs() < 0.05,
            "dc {}",
            mean(&transitioned)
        );
        assert!(
            largest_step(&transitioned) < 0.05,
            "step {}",
            largest_step(&transitioned)
        );
    }

    #[test]
    fn a_known_tone_round_trip_preserves_waveform_and_dc_balance() {
        let original = tone(30, 1_000.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        let mut decoded = Vec::new();
        for frame in original.chunks(FRAME_SAMPLES) {
            let packet = encoder.encode(frame).unwrap();
            assert!(!packet.is_empty());
            let pcm = decoder.decode(Some(&packet)).unwrap();
            assert_eq!(pcm.len(), FRAME_SAMPLES);
            assert!(peak(&pcm) < 0.85, "peak {}", peak(&pcm));
            assert!(mean(&pcm).abs() < 0.05, "dc {}", mean(&pcm));
            decoded.extend(pcm);
        }
        assert_eq!(decoded.len(), original.len());
        let ratio = energy(&decoded[FRAME_SAMPLES * 5..]) / energy(&original[FRAME_SAMPLES * 5..]);
        assert!((0.7..1.3).contains(&ratio), "energy ratio {ratio}");
        let correlation = best_correlation(
            &original[FRAME_SAMPLES * 5..FRAME_SAMPLES * 25],
            &decoded[FRAME_SAMPLES * 5..],
        );
        assert!(correlation > 0.9, "correlation {correlation}");
    }

    #[test]
    fn alternating_real_packets_and_losses_keep_every_frame_mean_below_limit() {
        let original = tone(40, 300.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        for (index, frame) in original.chunks(FRAME_SAMPLES).enumerate() {
            let packet = encoder.encode(frame).unwrap();
            let input = (index % 2 == 0).then_some(packet.as_slice());
            let pcm = decoder.decode(input).unwrap();
            assert_eq!(pcm.len(), FRAME_SAMPLES);
            assert!(mean(&pcm).abs() <= 0.05, "frame {index} dc {}", mean(&pcm));
            assert!(peak(&pcm) < 0.85, "frame {index} peak {}", peak(&pcm));
        }
    }

    /// Two 20 ms packets of the same configuration joined as one 40 ms packet.
    fn joined(first: &[u8], second: &[u8]) -> Vec<u8> {
        let length = first.len() - 1;
        let mut packet = vec![(first[0] & 0xfc) | 2];
        if length < 252 {
            packet.push(length as u8);
        } else {
            let low = 252 + (length & 3);
            packet.extend([low as u8, ((length - low) / 4) as u8]);
        }
        packet.extend(&first[1..]);
        packet.extend(&second[1..]);
        packet
    }

    #[test]
    fn a_packet_longer_than_one_frame_decodes_whole_and_its_loss_is_concealed_as_long() {
        let original = tone(12, 300.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        let packets: Vec<Vec<u8>> = original
            .chunks(FRAME_SAMPLES)
            .map(|frame| encoder.encode(frame).unwrap())
            .collect();
        for packet in &packets[..8] {
            decoder.decode(Some(packet)).unwrap();
        }
        assert_eq!(packets[8][0] & 0xfc, packets[9][0] & 0xfc);
        let long = decoder
            .decode(Some(&joined(&packets[8], &packets[9])))
            .unwrap();
        assert_eq!(long.len(), FRAME_SAMPLES * 2);
        assert!(energy(&long) > 0.01);
        assert_eq!(decoder.decode(None).unwrap().len(), FRAME_SAMPLES * 2);
    }

    #[test]
    fn in_band_fec_recovers_a_single_lost_packet_from_the_next_packet() {
        let original = tone(12, 300.0);
        let mut encoder = Encoder::new().unwrap();
        let mut decoder = Decoder::new().unwrap();
        let packets: Vec<Vec<u8>> = original
            .chunks(FRAME_SAMPLES)
            .map(|frame| encoder.encode(frame).unwrap())
            .collect();
        for packet in &packets[..8] {
            decoder.decode(Some(packet)).unwrap();
        }
        // Packet 8 is lost; recover it from packet 9's in-band FEC, then decode packet 9.
        let recovered = decoder.decode_fec(&packets[9]).unwrap();
        assert_eq!(recovered.len(), FRAME_SAMPLES);
        assert!(energy(&recovered) > 0.01);
        assert!(peak(&recovered) < 0.85, "peak {}", peak(&recovered));
        assert!(mean(&recovered).abs() < 0.05, "dc {}", mean(&recovered));
        let next = decoder.decode(Some(&packets[9])).unwrap();
        assert_eq!(next.len(), FRAME_SAMPLES);
        assert!(mean(&next).abs() < 0.05, "next dc {}", mean(&next));
    }

    #[test]
    fn refuses_a_frame_of_the_wrong_length_and_a_corrupt_packet() {
        let mut encoder = Encoder::new().unwrap();
        assert!(encoder.encode(&[0.0; 480]).is_err());
        let mut decoder = Decoder::new().unwrap();
        assert!(decoder.decode(Some(&[0xff; 3])).is_err());
    }
}
