//! Windows: the system voice capture processor reads the microphone and the speaker's mix
//! itself and returns the microphone with what the speaker played removed. Written against the
//! Windows API and type-checked; not exercised on a Windows machine.

use cpal::DeviceId;
use std::cell::{Cell, RefCell};
use std::mem::ManuallyDrop;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use windows::core::{implement, Interface, GUID};
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::{
    eCapture, eRender, EDataFlow, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    WAVEFORMATEX, WAVE_FORMAT_PCM,
};
use windows::Win32::Media::DxMediaObjects::{
    IMediaBuffer, IMediaBuffer_Impl, IMediaObject, MoFreeMediaType, MoInitMediaType,
    DMO_MEDIA_TYPE, DMO_OUTPUT_DATA_BUFFER, DMO_OUTPUT_DATA_BUFFERF_INCOMPLETE,
};
use windows::Win32::Media::MediaFoundation::{
    CWMAudioAEC, FORMAT_WaveFormatEx, MEDIATYPE_Audio, MEDIASUBTYPE_PCM, SINGLE_CHANNEL_AEC,
};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

/// What the processor hands back: 16 kHz mono 16-bit PCM.
const RATE: u32 = 16_000;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
/// One second of output, more than one poll ever returns.
const BUFFER_BYTES: usize = RATE as usize * 2;

// Property keys of the voice capture processor (wmcodecdsp.h).
const PROPERTIES: GUID = GUID::from_u128(0x6f52c567_0360_4bd2_9617_ccbf1421c939);
const SYSTEM_MODE: PROPERTYKEY = PROPERTYKEY {
    fmtid: PROPERTIES,
    pid: 2,
};
const DEVICE_INDEXES: PROPERTYKEY = PROPERTYKEY {
    fmtid: PROPERTIES,
    pid: 4,
};

#[implement(IMediaBuffer)]
struct OutputBuffer {
    bytes: RefCell<Vec<u8>>,
    length: Cell<u32>,
}

impl IMediaBuffer_Impl for OutputBuffer_Impl {
    fn SetLength(&self, length: u32) -> windows::core::Result<()> {
        self.length.set(length.min(BUFFER_BYTES as u32));
        Ok(())
    }

    fn GetMaxLength(&self) -> windows::core::Result<u32> {
        Ok(BUFFER_BYTES as u32)
    }

    fn GetBufferAndLength(
        &self,
        buffer: *mut *mut u8,
        length: *mut u32,
    ) -> windows::core::Result<()> {
        // SAFETY: the processor passes either null or valid out pointers.
        unsafe {
            if !buffer.is_null() {
                *buffer = self.bytes.borrow_mut().as_mut_ptr();
            }
            if !length.is_null() {
                *length = self.length.get();
            }
        }
        Ok(())
    }
}

pub struct CaptureDsp {
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Drop for CaptureDsp {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct ComThread;

impl ComThread {
    fn enter() -> Result<Self, String> {
        // SAFETY: paired with CoUninitialize in Drop on the same thread.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|error| error.to_string())?;
        Ok(Self)
    }
}

impl Drop for ComThread {
    fn drop(&mut self) {
        // SAFETY: this thread initialised COM in `enter`.
        unsafe { CoUninitialize() }
    }
}

fn create() -> Result<IMediaObject, String> {
    // SAFETY: a plain in-process COM activation.
    unsafe { CoCreateInstance(&CWMAudioAEC, None, CLSCTX_INPROC_SERVER) }
        .map_err(|error| error.to_string())
}

/// Whether this system has the voice capture processor. Asked on a thread of its own, so the
/// caller's COM apartment never decides the answer.
pub fn available() -> bool {
    thread::spawn(|| {
        ComThread::enter()
            .map(|_com| create().is_ok())
            .unwrap_or(false)
    })
    .join()
    .unwrap_or(false)
}

/// The endpoint's position among the active endpoints of its kind, which is how the processor
/// names devices.
fn endpoint_index(flow: EDataFlow, id: &str) -> Result<i32, String> {
    let endpoint = DeviceId::from_str(id).map_err(|error| error.to_string())?.1;
    // SAFETY: COM is initialised on this thread; every returned string is freed after reading.
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                .map_err(|error| error.to_string())?;
        let devices = enumerator
            .EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)
            .map_err(|error| error.to_string())?;
        for index in 0..devices.GetCount().map_err(|error| error.to_string())? {
            let device = devices.Item(index).map_err(|error| error.to_string())?;
            let raw = device.GetId().map_err(|error| error.to_string())?;
            let matches = raw
                .to_string()
                .map(|value| value == endpoint)
                .unwrap_or(false);
            CoTaskMemFree(Some(raw.0 as *const _));
            if matches {
                return Ok(index as i32);
            }
        }
    }
    Err(format!("the audio device {id} is not connected"))
}

fn configure(processor: &IMediaObject, input_id: &str, output_id: &str) -> Result<(), String> {
    let capture = endpoint_index(eCapture, input_id)?;
    let render = endpoint_index(eRender, output_id)?;
    let properties: IPropertyStore = processor.cast().map_err(|error| error.to_string())?;
    // SAFETY: the keys and values outlive the calls; the media type is freed after use.
    unsafe {
        properties
            .SetValue(&SYSTEM_MODE, &PROPVARIANT::from(SINGLE_CHANNEL_AEC.0))
            .map_err(|error| error.to_string())?;
        properties
            .SetValue(
                &DEVICE_INDEXES,
                &PROPVARIANT::from((render << 16) | (capture & 0xffff)),
            )
            .map_err(|error| error.to_string())?;
        let mut media_type = DMO_MEDIA_TYPE::default();
        MoInitMediaType(&mut media_type, std::mem::size_of::<WAVEFORMATEX>() as u32)
            .map_err(|error| error.to_string())?;
        media_type.majortype = MEDIATYPE_Audio;
        media_type.subtype = MEDIASUBTYPE_PCM;
        media_type.formattype = FORMAT_WaveFormatEx;
        media_type.lSampleSize = 0;
        media_type.bFixedSizeSamples = true.into();
        let format = media_type.pbFormat as *mut WAVEFORMATEX;
        format.write_unaligned(WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: 1,
            nSamplesPerSec: RATE,
            nAvgBytesPerSec: RATE * 2,
            nBlockAlign: 2,
            wBitsPerSample: 16,
            cbSize: 0,
        });
        let result = processor.SetOutputType(0, Some(&media_type), 0);
        let _ = MoFreeMediaType(&mut media_type);
        result.map_err(|error| error.to_string())?;
        processor
            .AllocateStreamingResources()
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn samples_of(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32_768.0)
        .collect()
}

fn pump(
    processor: &IMediaObject,
    running: &AtomicBool,
    deliver: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    let buffer: IMediaBuffer = OutputBuffer {
        bytes: RefCell::new(vec![0; BUFFER_BYTES]),
        length: Cell::new(0),
    }
    .into();
    while running.load(Ordering::Relaxed) {
        loop {
            // SAFETY: `buffer` is a live COM object; the output slot is released after the call.
            unsafe {
                buffer.SetLength(0).map_err(|error| error.to_string())?;
                let mut outputs = [DMO_OUTPUT_DATA_BUFFER {
                    pBuffer: ManuallyDrop::new(Some(buffer.clone())),
                    dwStatus: 0,
                    rtTimestamp: 0,
                    rtTimelength: 0,
                }];
                let mut status = 0u32;
                let result = processor.ProcessOutput(0, &mut outputs, &mut status);
                let flags = outputs[0].dwStatus;
                ManuallyDrop::drop(&mut outputs[0].pBuffer);
                result.map_err(|error| error.to_string())?;
                let mut data = std::ptr::null_mut();
                let mut length = 0u32;
                buffer
                    .GetBufferAndLength(Some(&mut data), Some(&mut length))
                    .map_err(|error| error.to_string())?;
                if length > 0 {
                    deliver(&samples_of(std::slice::from_raw_parts(
                        data,
                        length as usize,
                    )));
                }
                if flags & DMO_OUTPUT_DATA_BUFFERF_INCOMPLETE.0 as u32 == 0 {
                    break;
                }
            }
        }
        thread::sleep(POLL_INTERVAL);
    }
    Ok(())
}

impl CaptureDsp {
    /// Starts reading the microphone through the processor, which also listens to `output_id`.
    pub fn start(
        input_id: &str,
        output_id: &str,
        mut deliver: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl Fn(String) + Send + 'static,
    ) -> Result<Self, String> {
        let running = Arc::new(AtomicBool::new(true));
        let (ready_tx, ready_rx) = mpsc::channel();
        let (input_id, output_id) = (input_id.to_string(), output_id.to_string());
        let flag = Arc::clone(&running);
        let worker = thread::Builder::new()
            .name("otherside-voice-capture-dsp".into())
            .spawn(move || {
                let prepared = ComThread::enter().and_then(|com| {
                    let processor = create()?;
                    configure(&processor, &input_id, &output_id)?;
                    Ok((com, processor))
                });
                let (_com, processor) = match prepared {
                    Ok(prepared) => prepared,
                    Err(message) => {
                        let _ = ready_tx.send(Err(message));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));
                if let Err(message) = pump(&processor, &flag, &mut deliver) {
                    on_error(format!("echo canceller: {message}"));
                }
            })
            .map_err(|error| error.to_string())?;
        match ready_rx.recv().map_err(|error| error.to_string())? {
            Ok(()) => Ok(Self {
                running,
                worker: Some(worker),
            }),
            Err(message) => {
                let _ = worker.join();
                Err(format!("echo canceller: {message}"))
            }
        }
    }
}
