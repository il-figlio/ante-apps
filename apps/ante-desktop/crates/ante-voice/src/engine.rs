//! Whisper tiny.en inference. Ported from Ante Parrot `engine.rs` (MIT, Humanitas Labs): greedy decode,
//! CPU only (`use_gpu(false)`), up to 8 threads, English, blank and non-speech suppression. The WAV round
//! trip is gone: `transcribe` takes 16 kHz ante `f32` samples directly.
use crate::{audio, dictionary::Dictionary, model, text::clean_draft, VoiceError};
use std::path::Path;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

pub struct Engine {
    context: WhisperContext,
}

impl Engine {
    /// Verify the model against the pin, then load it. A missing or altered model never loads.
    pub fn load(model_path: &Path) -> Result<Self, VoiceError> {
        model::verify_model(model_path)?;
        // whisper-rs has no logging backend enabled; the hooks silence native diagnostics.
        static LOGGING: std::sync::Once = std::sync::Once::new();
        LOGGING.call_once(whisper_rs::install_logging_hooks);
        let mut params = WhisperContextParameters::default();
        params.use_gpu(false);
        let context = WhisperContext::new_with_params(model_path.to_str().ok_or(VoiceError::ModelLoad)?, params)
            .map_err(|_| VoiceError::ModelLoad)?;
        Ok(Self { context })
    }

    /// Transcribe 16 kHz ante samples, then apply the dictionary. Empty string for silence.
    pub fn transcribe(&mut self, samples: &[f32], dictionary: &Dictionary) -> Result<String, VoiceError> {
        audio::validate_16k(samples)?;
        if audio::is_silent(samples) {
            return Ok(String::new());
        }
        let mut state = self.context.create_state().map_err(|_| VoiceError::Transcription)?;
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_n_threads(std::thread::available_parallelism().map(|n| n.get().min(8)).unwrap_or(2) as i32);
        params.set_language(Some("en"));
        params.set_translate(false);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_suppress_blank(true);
        params.set_suppress_nst(true);
        let prompt = dictionary.prompt();
        if !prompt.is_empty() {
            params.set_initial_prompt(&prompt);
        }
        state.full(params, samples).map_err(|_| VoiceError::Transcription)?;
        let mut text = String::new();
        for segment in state.as_iter() {
            text.push_str(segment.to_str().map_err(|_| VoiceError::Transcription)?);
        }
        Ok(clean_draft(&dictionary.apply(&clean_draft(&text))))
    }
}
