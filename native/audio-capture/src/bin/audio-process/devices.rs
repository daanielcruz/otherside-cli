use cpal::traits::{DeviceTrait, HostTrait};
use cpal::{Device, DeviceId, Host};
use serde::Serialize;
use std::str::FromStr;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Input,
    Output,
}

impl Direction {
    pub fn label(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Output => "output",
        }
    }

    fn missing(self) -> &'static str {
        match self {
            Self::Input => "no microphone is available",
            Self::Output => "no speaker is available",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    /// `host:device`; stable while the device stays connected.
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Serialize)]
pub struct AudioDeviceList {
    pub inputs: Vec<AudioDeviceInfo>,
    pub outputs: Vec<AudioDeviceInfo>,
}

pub fn device_id(device: &Device) -> Option<String> {
    device.id().ok().map(|id| id.to_string())
}

pub fn describe(device: &Device, default_id: Option<&str>) -> Option<AudioDeviceInfo> {
    let id = device_id(device)?;
    let name = device
        .description()
        .map(|description| description.name().to_string())
        .unwrap_or_else(|_| id.clone());
    Some(AudioDeviceInfo {
        is_default: default_id == Some(id.as_str()),
        id,
        name,
    })
}

fn default_device(host: &Host, direction: Direction) -> Option<Device> {
    match direction {
        Direction::Input => host.default_input_device(),
        Direction::Output => host.default_output_device(),
    }
}

pub fn list_direction(host: &Host, direction: Direction) -> Vec<AudioDeviceInfo> {
    let default_id = default_device(host, direction).as_ref().and_then(device_id);
    let devices = match direction {
        Direction::Input => host
            .input_devices()
            .map(|devices| devices.collect::<Vec<_>>()),
        Direction::Output => host
            .output_devices()
            .map(|devices| devices.collect::<Vec<_>>()),
    };
    devices
        .unwrap_or_default()
        .iter()
        .filter_map(|device| describe(device, default_id.as_deref()))
        .collect()
}

/// Where a request for a device ends up.
#[derive(Debug, PartialEq, Eq)]
pub enum Choice {
    Named,
    Default,
    /// A device was named and is not connected; the system default is used instead.
    FellBack,
}

pub fn choose(requested: Option<&str>, available: &[String]) -> Choice {
    match requested {
        None => Choice::Default,
        Some(id) if available.iter().any(|candidate| candidate == id) => Choice::Named,
        Some(_) => Choice::FellBack,
    }
}

pub struct Opened {
    pub device: Device,
    pub info: AudioDeviceInfo,
    pub fell_back: bool,
}

/// The named device when it is connected, else the system default.
pub fn open(
    host: &Host,
    direction: Direction,
    requested: Option<&str>,
) -> std::result::Result<Opened, String> {
    let available: Vec<String> = list_direction(host, direction)
        .into_iter()
        .map(|info| info.id)
        .collect();
    let choice = choose(requested, &available);
    let device = match (&choice, requested) {
        (Choice::Named, Some(id)) => DeviceId::from_str(id)
            .ok()
            .and_then(|id| host.device_by_id(&id)),
        _ => default_device(host, direction),
    }
    .ok_or_else(|| direction.missing().to_string())?;
    let default_id = default_device(host, direction).as_ref().and_then(device_id);
    let info =
        describe(&device, default_id.as_deref()).ok_or_else(|| direction.missing().to_string())?;
    Ok(Opened {
        device,
        info,
        fell_back: choice == Choice::FellBack,
    })
}

pub fn default_device_id(host: &Host, direction: Direction) -> Option<String> {
    default_device(host, direction).as_ref().and_then(device_id)
}

/// Whether the device in use is still connected.
pub fn is_connected(host: &Host, direction: Direction, id: &str) -> bool {
    list_direction(host, direction)
        .iter()
        .any(|info| info.id == id)
}

/// Every microphone and speaker the system offers. Opens no stream.
pub fn list() -> AudioDeviceList {
    let host = cpal::default_host();
    AudioDeviceList {
        inputs: list_direction(&host, Direction::Input),
        outputs: list_direction(&host, Direction::Output),
    }
}

#[cfg(test)]
mod tests {
    use super::{choose, Choice};

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn an_unnamed_device_is_the_system_default() {
        assert_eq!(choose(None, &ids(&["coreaudio:mic-a"])), Choice::Default);
    }

    #[test]
    fn a_connected_named_device_is_used() {
        assert_eq!(
            choose(
                Some("coreaudio:mic-b"),
                &ids(&["coreaudio:mic-a", "coreaudio:mic-b"])
            ),
            Choice::Named
        );
    }

    #[test]
    fn a_named_device_that_is_gone_falls_back_to_the_default() {
        assert_eq!(
            choose(Some("coreaudio:mic-b"), &ids(&["coreaudio:mic-a"])),
            Choice::FellBack
        );
        assert_eq!(choose(Some("coreaudio:mic-b"), &[]), Choice::FellBack);
    }
}
