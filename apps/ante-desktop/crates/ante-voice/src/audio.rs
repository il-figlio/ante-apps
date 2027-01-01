//! Audio bounds, resampling and the level meter. Resampling is ported from Ante Parrot `capture.rs`
//! (MIT, Humanitas Labs); the WAV round trip is gone, samples are passed as `f32`.
use crate::VoiceError;

pub const TARGET_RATE: u32 = 16_000;
/// Desktop recording limit (the bound Parrot's engine accepts).
pub const MAX_SECONDS: u64 = 120;
pub const MIN_SAMPLES: usize = (TARGET_RATE / 10) as usize;
pub const MAX_SAMPLES: usize = TARGET_RATE as usize * MAX_SECONDS as usize;
pub const MIN_RATE: u32 = 8_000;
pub const MAX_RATE: u32 = 192_000;
/// Silence floor for the meter, in dBFS (the phone's `meterLevel` uses the same).
pub const METER_FLOOR_DB: f32 = -60.0;

/// Area-weighted resample of ante samples at `rate` to 16 kHz.
pub fn resample_to_16k(samples: &[f32], rate: u32) -> Result<Vec<f32>, VoiceError> {
    if !(MIN_RATE..=MAX_RATE).contains(&rate) {
        return Err(VoiceError::UnsupportedAudio);
    }
    if samples.len() < rate as usize / 10 {
        return Err(VoiceError::TooShort);
    }
    if samples.len() > rate as usize * MAX_SECONDS as usize {
        return Err(VoiceError::TooLong);
    }
    let count = samples.len() as u64 * u64::from(TARGET_RATE) / u64::from(rate);
    let mut out = Vec::with_capacity(count as usize);
    // Integrate each output sample's source interval, fractional endpoints included, so channels are not
    // dropped and the signal is not aliased by simple decimation.
    for n in 0..count {
        let start = n as f64 * f64::from(rate) / f64::from(TARGET_RATE);
        let end = (n + 1) as f64 * f64::from(rate) / f64::from(TARGET_RATE);
        let mut sum = 0.0;
        for i in start.floor() as usize..end.ceil() as usize {
            let weight = (end.min((i + 1) as f64) - start.max(i as f64)).max(0.0);
            sum += f64::from(samples[i.min(samples.len() - 1)]) * weight;
        }
        out.push(((sum / (end - start)) as f32).clamp(-1.0, 1.0));
    }
    Ok(out)
}

/// Bounds the engine requires before anything reaches whisper: count, duration, finite values.
pub fn validate_16k(samples: &[f32]) -> Result<(), VoiceError> {
    if samples.len() < MIN_SAMPLES {
        return Err(VoiceError::TooShort);
    }
    if samples.len() > MAX_SAMPLES {
        return Err(VoiceError::TooLong);
    }
    if samples.iter().any(|s| !s.is_finite()) {
        return Err(VoiceError::UnsupportedAudio);
    }
    Ok(())
}

/// True when every sample is effectively zero (a denied microphone yields silence, not an error).
pub fn is_silent(samples: &[f32]) -> bool {
    samples.iter().all(|s| s.abs() < 0.00001)
}

/// Linear peak amplitude of a block, clamped to 0..=1; non-finite values count as 0.
pub fn peak(block: &[f32]) -> f32 {
    block.iter().filter(|s| s.is_finite()).fold(0.0f32, |m, s| m.max(s.abs())).min(1.0)
}

/// Meter reading 0..=1 from a linear peak amplitude: dBFS above a -60 dB floor, square-rooted.
/// 0 for silence, 1 for full scale, monotonic between.
pub fn meter_level(amplitude: f32) -> f32 {
    if !amplitude.is_finite() || amplitude <= 0.0 {
        return 0.0;
    }
    let db = 20.0 * amplitude.min(1.0).log10();
    ((db - METER_FLOOR_DB) / -METER_FLOOR_DB).clamp(0.0, 1.0).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_supported_device_rates_to_16k() {
        for rate in [8_000, 16_000, 44_100, 48_000, 96_000] {
            let out = resample_to_16k(&vec![0.25; rate as usize], rate).unwrap();
            assert_eq!(out.len(), 16_000, "rate {rate}");
            assert!(out.iter().all(|n| (*n - 0.25).abs() < 0.0001), "rate {rate}");
        }
    }

    #[test]
    fn resample_rejects_bad_input() {
        assert_eq!(resample_to_16k(&[], 48_000), Err(VoiceError::TooShort));
        assert_eq!(resample_to_16k(&[0.0; 1600], 0), Err(VoiceError::UnsupportedAudio));
        assert_eq!(resample_to_16k(&[0.0; 4000], 7_999), Err(VoiceError::UnsupportedAudio));
        assert_eq!(resample_to_16k(&[0.0; 10], 192_001), Err(VoiceError::UnsupportedAudio));
        assert_eq!(resample_to_16k(&vec![0.0; 16_000 * 121], 16_000), Err(VoiceError::TooLong));
    }

    #[test]
    fn bounds_on_sample_count_duration_and_finiteness() {
        assert!(validate_16k(&vec![0.0; MIN_SAMPLES]).is_ok());
        assert!(validate_16k(&vec![0.0; MAX_SAMPLES]).is_ok());
        assert_eq!(validate_16k(&vec![0.0; MIN_SAMPLES - 1]), Err(VoiceError::TooShort));
        assert_eq!(validate_16k(&vec![0.0; MAX_SAMPLES + 1]), Err(VoiceError::TooLong));
        let mut bad = vec![0.0; MIN_SAMPLES];
        bad[5] = f32::NAN;
        assert_eq!(validate_16k(&bad), Err(VoiceError::UnsupportedAudio));
        bad[5] = f32::INFINITY;
        assert_eq!(validate_16k(&bad), Err(VoiceError::UnsupportedAudio));
    }

    #[test]
    fn silence_detection() {
        assert!(is_silent(&[0.0; 100]));
        assert!(!is_silent(&[0.0, 0.01]));
    }

    #[test]
    fn meter_is_zero_for_silence_one_for_full_scale_and_antetonic() {
        assert_eq!(meter_level(0.0), 0.0);
        assert_eq!(meter_level(peak(&[0.0; 64])), 0.0);
        assert_eq!(meter_level(1.0), 1.0);
        assert_eq!(meter_level(peak(&[1.0, -1.0])), 1.0);
        assert_eq!(meter_level(0.0005), 0.0, "below the -60 dB floor");
        assert_eq!(meter_level(f32::NAN), 0.0);
        let mut last = 0.0;
        for i in 1..=100 {
            let level = meter_level(i as f32 / 100.0);
            assert!(level >= last, "not monotonic at {i}");
            assert!((0.0..=1.0).contains(&level));
            last = level;
        }
    }

    #[test]
    fn peak_ignores_non_finite() {
        assert_eq!(peak(&[0.2, f32::NAN, -0.5, f32::INFINITY]), 0.5);
        assert_eq!(peak(&[3.0]), 1.0);
    }
}
