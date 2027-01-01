//! OS microphone capture through cpal (CoreAudio on macOS). Ported from Ante Parrot `capture.rs` (MIT,
//! Humanitas Labs). Audio stays in a bounded in-memory buffer and is never logged or written to disk.
//! A level meter runs in the callback; dropping the stream closes the microphone.
use crate::{audio, VoiceError};
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SizedSample,
};
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};

pub fn input_available() -> bool {
    cpal::default_host().default_input_device().is_some()
}

pub struct Capture {
    stream: cpal::Stream,
    samples: Arc<Mutex<Vec<f32>>>,
    failed: Arc<AtomicBool>,
    /// Peak amplitude since the last `take_level`, as f32 bits.
    peak: Arc<AtomicU32>,
    rate: u32,
}

impl Capture {
    pub fn start() -> Result<Self, VoiceError> {
        let device = cpal::default_host().default_input_device().ok_or(VoiceError::NoMicrophone)?;
        let supported = device.default_input_config().map_err(|_| VoiceError::MicrophoneStart)?;
        let rate = supported.sample_rate();
        let channels = usize::from(supported.channels());
        if !(audio::MIN_RATE..=audio::MAX_RATE).contains(&rate) || !(1..=32).contains(&channels) {
            return Err(VoiceError::UnsupportedAudio);
        }
        let config: cpal::StreamConfig = supported.clone().into();
        let samples = Arc::new(Mutex::new(Vec::new()));
        let failed = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU32::new(0));
        macro_rules! stream {
            ($sample:ty) => {
                input::<$sample>(&device, config, samples.clone(), failed.clone(), peak.clone(), channels, rate)?
            };
        }
        let stream = match supported.sample_format() {
            cpal::SampleFormat::F32 => stream!(f32),
            cpal::SampleFormat::F64 => stream!(f64),
            cpal::SampleFormat::I16 => stream!(i16),
            cpal::SampleFormat::I32 => stream!(i32),
            cpal::SampleFormat::U16 => stream!(u16),
            _ => return Err(VoiceError::UnsupportedAudio),
        };
        stream.play().map_err(|_| VoiceError::MicrophoneStart)?;
        Ok(Self { stream, samples, failed, peak, rate })
    }

    /// Meter reading 0..=1 for the audio since the previous call (about every 80 ms from the caller).
    pub fn take_level(&self) -> f32 {
        audio::meter_level(f32::from_bits(self.peak.swap(0, Ordering::Relaxed)))
    }

    pub fn failed(&self) -> bool {
        self.failed.load(Ordering::SeqCst)
    }

    pub fn seconds(&self) -> f32 {
        self.samples.lock().map(|s| s.len() as f32 / self.rate as f32).unwrap_or(0.0)
    }

    /// True once the 120 s cap has been reached; the caller finishes the take.
    pub fn full(&self) -> bool {
        self.samples.lock().map(|s| s.len() >= self.rate as usize * audio::MAX_SECONDS as usize).unwrap_or(false)
    }

    /// Close the microphone and return 16 kHz ante samples.
    pub fn finish(self) -> Result<Vec<f32>, VoiceError> {
        drop(self.stream);
        if self.failed.load(Ordering::SeqCst) {
            return Err(VoiceError::CaptureFailed);
        }
        let samples = self.samples.lock().map_err(|_| VoiceError::CaptureFailed)?;
        audio::resample_to_16k(&samples, self.rate)
    }

    /// Close the microphone and drop everything recorded.
    pub fn cancel(self) {
        drop(self.stream);
        if let Ok(mut s) = self.samples.lock() {
            s.clear();
        }
    }
}

fn input<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    samples: Arc<Mutex<Vec<f32>>>,
    failed: Arc<AtomicBool>,
    peak: Arc<AtomicU32>,
    channels: usize,
    rate: u32,
) -> Result<cpal::Stream, VoiceError>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let error = failed.clone();
    device
        .build_input_stream(
            config,
            move |data: &[T], _| {
                if let Ok(mut buffer) = samples.try_lock() {
                    let remaining = (rate as usize * audio::MAX_SECONDS as usize).saturating_sub(buffer.len());
                    let mut block_peak = 0.0f32;
                    for frame in data.chunks_exact(channels).take(remaining) {
                        let ante = frame.iter().map(|&n| n.to_sample::<f32>()).sum::<f32>() / channels as f32;
                        let v = if ante.is_finite() { ante.clamp(-1.0, 1.0) } else { 0.0 };
                        block_peak = block_peak.max(v.abs());
                        buffer.push(v);
                    }
                    // Keep the largest peak until the meter reads it.
                    let _ = peak.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
                        (block_peak > f32::from_bits(old)).then(|| block_peak.to_bits())
                    });
                } else {
                    failed.store(true, Ordering::SeqCst);
                }
            },
            move |_| error.store(true, Ordering::SeqCst),
            Some(std::time::Duration::from_secs(5)),
        )
        .map_err(|_| VoiceError::MicrophoneStart)
}
