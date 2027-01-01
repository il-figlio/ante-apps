//! The pinned Whisper tiny.en model: size, SHA-256 and verification.
//!
//! These constants are the same pin as `scripts/fetch-voice-model.mjs` (Parrot's pin). The release gate
//! requires the two to be equal to each other and to the staged file.
use crate::VoiceError;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

pub const MODEL_FILE: &str = "ggml-tiny.en.bin";
pub const MODEL_BYTES: u64 = 77_704_715;
pub const MODEL_SHA256: &str = "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f";
/// Commit-pinned official source, used only by `scripts/fetch-voice-model.mjs` at build time.
pub const MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en.bin";

/// Check size and SHA-256 against the pin. Reads the whole file once.
pub fn verify_model(path: &Path) -> Result<(), VoiceError> {
    verify_model_against(path, MODEL_BYTES, MODEL_SHA256)
}

pub fn verify_model_against(path: &Path, bytes: u64, sha256: &str) -> Result<(), VoiceError> {
    let mut file = fs::File::open(path).map_err(|_| VoiceError::ModelMissing)?;
    let meta = file.metadata().map_err(|_| VoiceError::ModelInvalid)?;
    if !meta.is_file() || meta.len() != bytes {
        return Err(VoiceError::ModelInvalid);
    }
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        let n = file.read(&mut chunk).map_err(|_| VoiceError::ModelInvalid)?;
        if n == 0 {
            break;
        }
        hash.update(&chunk[..n]);
    }
    if format!("{:x}", hash.finalize()) == sha256 {
        Ok(())
    } else {
        Err(VoiceError::ModelInvalid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digest(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    #[test]
    fn accepts_the_exact_file_and_rejects_a_one_byte_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.bin");
        let mut data = vec![7u8; 4096];
        fs::write(&path, &data).unwrap();
        verify_model_against(&path, 4096, &digest(&data)).unwrap();
        data[2000] ^= 1;
        fs::write(&path, &data).unwrap();
        assert_eq!(verify_model_against(&path, 4096, &digest(&[7u8; 4096])), Err(VoiceError::ModelInvalid));
    }

    #[test]
    fn rejects_wrong_size_and_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.bin");
        fs::write(&path, [1u8; 10]).unwrap();
        assert_eq!(verify_model_against(&path, 11, &digest(&[1u8; 10])), Err(VoiceError::ModelInvalid));
        assert_eq!(verify_model(&dir.path().join("none.bin")), Err(VoiceError::ModelMissing));
    }

    #[test]
    fn the_pin_is_well_formed() {
        assert_eq!(MODEL_SHA256.len(), 64);
        assert!(MODEL_SHA256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(MODEL_URL.starts_with("https://") && MODEL_URL.ends_with(MODEL_FILE));
    }
}
