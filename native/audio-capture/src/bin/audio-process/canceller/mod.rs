//! The echo canceller each system already provides for voice calls.

#[cfg(target_os = "windows")]
pub mod capture_dsp;
#[cfg(target_os = "macos")]
pub mod voice_processing;

use crate::devices::AudioDeviceInfo;

/// How a conversation's microphone is cleaned of what its speaker plays.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Canceller {
    Off,
    /// macOS: one voice-processing unit carries both devices while the microphone is open.
    #[cfg(target_os = "macos")]
    VoiceProcessing,
    /// Windows: the system voice capture processor reads the microphone and the speaker's mix.
    #[cfg(target_os = "windows")]
    CaptureDsp,
    /// Linux: the sound server's echo-cancel source and sink, opened as ordinary devices.
    SoundServerDevices {
        input: String,
        output: String,
    },
}

const ECHO_CANCEL_MARKERS: [&str; 2] = ["echo-cancel", "echo cancel"];

fn is_echo_cancel(device: &AudioDeviceInfo) -> bool {
    let name = format!("{} {}", device.name, device.id).to_lowercase();
    ECHO_CANCEL_MARKERS
        .iter()
        .any(|marker| name.contains(marker))
}

/// The sound server's echo-cancel source and sink, when it exposes both as devices.
pub fn echo_cancel_pair(
    inputs: &[AudioDeviceInfo],
    outputs: &[AudioDeviceInfo],
) -> Option<(String, String)> {
    let input = inputs.iter().find(|device| is_echo_cancel(device))?;
    let output = outputs.iter().find(|device| is_echo_cancel(device))?;
    Some((input.id.clone(), output.id.clone()))
}

#[cfg(test)]
mod tests {
    use super::echo_cancel_pair;
    use crate::devices::AudioDeviceInfo;

    fn device(id: &str, name: &str) -> AudioDeviceInfo {
        AudioDeviceInfo {
            id: id.into(),
            name: name.into(),
            is_default: false,
        }
    }

    #[test]
    fn pairs_the_echo_cancel_source_and_sink() {
        let inputs = [
            device("alsa:mic", "Built-in Microphone"),
            device("alsa:ec-in", "Echo-Cancel Source"),
        ];
        let outputs = [
            device("alsa:spk", "Speakers"),
            device("alsa:echo-cancel-sink", "Sink"),
        ];
        assert_eq!(
            echo_cancel_pair(&inputs, &outputs),
            Some((
                "alsa:ec-in".to_string(),
                "alsa:echo-cancel-sink".to_string()
            ))
        );
    }

    #[test]
    fn finds_nothing_without_both_halves() {
        let inputs = [device("alsa:ec-in", "Echo-Cancel Source")];
        let outputs = [device("alsa:spk", "Speakers")];
        assert_eq!(echo_cancel_pair(&inputs, &outputs), None);
        assert_eq!(echo_cancel_pair(&[], &[]), None);
    }
}
