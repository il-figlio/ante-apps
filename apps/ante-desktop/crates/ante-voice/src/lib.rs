//! Local voice dictation for Ante Desktop.
//!
//! Audio is captured in the voice helper (`crates/ante-voice-helper`, its own signed app and its own microphone
//! identity), held in a bounded in-memory buffer, transcribed on this Mac by the bundled Whisper tiny.en model
//! and dropped. The main app links only the pure parts of this crate and talks to the helper over XPC ([`ipc`], [`xpc`]). Nothing here opens a network connection, writes audio to disk
//! or logs a transcript. Derived in part from Ante Parrot (MIT, Copyright (c) 2026 Humanitas Labs); see
//! `PROVENANCE.md` and `LICENSE`.
//!
//! The pure parts (model pin and verification, text cleaning, audio bounds and resampling, level meter,
//! dictionary, history, session state machine) always compile. Capture needs the `capture` feature and
//! inference needs the `whisper` feature.

pub mod audio;
pub mod client;
pub mod dictionary;
pub mod history;
pub mod ipc;
pub mod model;
pub mod session;
mod storage;
pub mod text;
pub mod trust;
#[cfg(target_os = "macos")]
pub mod xpc;

#[cfg(feature = "capture")]
pub mod capture;
#[cfg(feature = "whisper")]
pub mod engine;

/// Errors carry fixed, sanitised messages. They never include audio, transcripts, dictionary terms or paths.
#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum VoiceError {
    #[error("Speech model missing")]
    ModelMissing,
    #[error("Speech model failed verification")]
    ModelInvalid,
    #[error("Cannot load speech model")]
    ModelLoad,
    #[error("No microphone available")]
    NoMicrophone,
    #[error("Microphone could not start; check microphone permission")]
    MicrophoneStart,
    #[error("Microphone capture failed")]
    CaptureFailed,
    #[error("Recording too short")]
    TooShort,
    #[error("Recording too long")]
    TooLong,
    #[error("Unsupported audio format")]
    UnsupportedAudio,
    #[error("Transcription failed")]
    Transcription,
    #[error("Dictionary unavailable or invalid; check the dictionary in Settings")]
    Dictionary,
    #[error("Voice history unavailable")]
    History,
    #[error("Another dictation is already running")]
    Busy,
}
