//! The audio addon: Opus encode and decode for a conversation. It opens no device; every
//! device call runs in the audio process (`src/bin/audio-process`).
// The exports are reached only from JavaScript, so a test build sees them as unused.
#![cfg_attr(test, allow(dead_code))]

mod codec;
