//! macOS: the system voice-processing I/O unit plays the speaker itself and removes what it
//! played from the microphone.

use crate::queue::{HwRing, OutputPath};
use coreaudio::audio_unit::audio_format::LinearPcmFlags;
use coreaudio::audio_unit::render_callback::{data, Args};
use coreaudio::audio_unit::{AudioUnit, Element, IOType, SampleFormat, Scope, StreamFormat};
use cpal::DeviceId;
use objc2_audio_toolbox::{
    kAUVoiceIOProperty_MuteOutput, kAUVoiceIOProperty_OtherAudioDuckingConfiguration,
    kAUVoiceIOProperty_VoiceProcessingEnableAGC, kAudioOutputUnitProperty_CurrentDevice,
    kAudioOutputUnitProperty_EnableIO, kAudioOutputUnitProperty_IsRunning,
    AUVoiceIOOtherAudioDuckingConfiguration, AUVoiceIOOtherAudioDuckingLevel,
};
use objc2_core_audio::{
    kAudioHardwarePropertyTranslateUIDToDevice, kAudioObjectPropertyElementMain,
    kAudioObjectPropertyScopeGlobal, kAudioObjectSystemObject, kAudioObjectUnknown,
    AudioObjectGetPropertyData, AudioObjectID, AudioObjectPropertyAddress,
};
use objc2_core_foundation::CFString;
use std::ptr::NonNull;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub struct VoiceUnit {
    unit: AudioUnit,
}

impl VoiceUnit {
    pub fn set_muted(&mut self, muted: bool) -> Result<(), String> {
        let value: u32 = u32::from(muted);
        self.unit
            .set_property(
                kAUVoiceIOProperty_MuteOutput,
                Scope::Global,
                Element::Output,
                Some(&value),
            )
            .map_err(failed("mute the microphone"))
    }

    pub fn is_running(&self) -> bool {
        self.unit
            .get_property::<u32>(
                kAudioOutputUnitProperty_IsRunning,
                Scope::Global,
                Element::Output,
            )
            .map(|running| running != 0)
            .unwrap_or(false)
    }
}

impl Drop for VoiceUnit {
    fn drop(&mut self) {
        let _ = self.unit.stop();
    }
}

/// Whether this system has the voice-processing unit. Creates no device connection.
pub fn available() -> bool {
    AudioUnit::new_uninitialized(IOType::VoiceProcessingIO).is_ok()
}

fn core_audio_device(id: &str) -> Result<AudioObjectID, String> {
    let uid = DeviceId::from_str(id).map_err(|error| error.to_string())?.1;
    let uid = CFString::from_str(&uid);
    let uid_ref: *const CFString = &*uid;
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut device: AudioObjectID = kAudioObjectUnknown;
    let mut size = std::mem::size_of::<AudioObjectID>() as u32;
    // SAFETY: the qualifier is one CFString reference that `uid` keeps alive; the output is one
    // AudioObjectID whose size is passed in `size`.
    let status = unsafe {
        AudioObjectGetPropertyData(
            kAudioObjectSystemObject as AudioObjectID,
            NonNull::from(&address),
            std::mem::size_of::<*const CFString>() as u32,
            (&uid_ref as *const *const CFString).cast(),
            NonNull::from(&mut size),
            NonNull::from(&mut device).cast(),
        )
    };
    if status != 0 || device == kAudioObjectUnknown {
        return Err(format!("the audio device {id} is not connected"));
    }
    Ok(device)
}

fn failed(step: &str) -> impl Fn(coreaudio::Error) -> String + '_ {
    move |error| format!("echo canceller: {step}: {error}")
}

/// Opens the voice-processing unit, mono float on our side: the microphone at `input_rate`, the
/// speaker at `output_rate`. Leaving a device id as `None` lets the unit follow the system default.
pub fn open(
    input_id: Option<&str>,
    output_id: Option<&str>,
    input_rate: u32,
    output_rate: u32,
    queue: Arc<HwRing>,
    mic_muted: Arc<AtomicBool>,
    mut deliver: impl FnMut(&[f32]) + Send + 'static,
) -> Result<VoiceUnit, String> {
    let input_device = input_id.map(core_audio_device).transpose()?;
    let output_device = output_id.map(core_audio_device).transpose()?;
    let mut unit =
        AudioUnit::new_uninitialized(IOType::VoiceProcessingIO).map_err(failed("create"))?;
    let enable: u32 = 1;
    unit.set_property(
        kAudioOutputUnitProperty_EnableIO,
        Scope::Input,
        Element::Input,
        Some(&enable),
    )
    .map_err(failed("enable the microphone"))?;
    unit.set_property(
        kAudioOutputUnitProperty_EnableIO,
        Scope::Output,
        Element::Output,
        Some(&enable),
    )
    .map_err(failed("enable the speaker"))?;
    // Leave CurrentDevice unset when following the system default so route changes do not conflict.
    if let Some(device) = input_device {
        unit.set_property(
            kAudioOutputUnitProperty_CurrentDevice,
            Scope::Global,
            Element::Input,
            Some(&device),
        )
        .map_err(failed("choose the microphone"))?;
    }
    if let Some(device) = output_device {
        unit.set_property(
            kAudioOutputUnitProperty_CurrentDevice,
            Scope::Global,
            Element::Output,
            Some(&device),
        )
        .map_err(failed("choose the speaker"))?;
    }
    let enable_agc: u32 = 1;
    let _ = unit.set_property(
        kAUVoiceIOProperty_VoiceProcessingEnableAGC,
        Scope::Global,
        Element::Output,
        Some(&enable_agc),
    );
    let ducking = AUVoiceIOOtherAudioDuckingConfiguration {
        mEnableAdvancedDucking: 0,
        mDuckingLevel: AUVoiceIOOtherAudioDuckingLevel::Min,
    };
    let _ = unit.set_property(
        kAUVoiceIOProperty_OtherAudioDuckingConfiguration,
        Scope::Global,
        Element::Output,
        Some(&ducking),
    );
    let format = |rate: u32| StreamFormat {
        sample_rate: f64::from(rate),
        sample_format: SampleFormat::F32,
        flags: LinearPcmFlags::IS_FLOAT
            | LinearPcmFlags::IS_PACKED
            | LinearPcmFlags::IS_NON_INTERLEAVED,
        channels: 1,
    };
    unit.set_stream_format(format(output_rate), Scope::Input, Element::Output)
        .map_err(failed("speaker format"))?;
    unit.set_stream_format(format(input_rate), Scope::Output, Element::Input)
        .map_err(failed("microphone format"))?;
    unit.initialize().map_err(failed("initialize"))?;
    unit.set_render_callback(move |mut args: Args<data::NonInterleaved<f32>>| {
        for channel in args.data.channels_mut() {
            queue.pull_from(OutputPath::Joined, channel);
        }
        Ok(())
    })
    .map_err(failed("speaker callback"))?;
    unit.set_input_callback(move |args: Args<data::NonInterleaved<f32>>| {
        if mic_muted.load(Ordering::Acquire) {
            return Ok(());
        }
        if let Some(channel) = args.data.channels().next() {
            deliver(channel);
        }
        Ok(())
    })
    .map_err(failed("microphone callback"))?;
    unit.start().map_err(failed("start"))?;
    Ok(VoiceUnit { unit })
}
