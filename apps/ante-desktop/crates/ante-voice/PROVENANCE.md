# ante-voice: provenance and licence

`ante-voice` is the local voice dictation core of Ante Desktop: microphone capture, Whisper inference, the private
dictionary, model verification. It is an in-process crate behind the `voice` cargo feature (owner decision D1, see
`apps/ante-desktop/docs/ante/VOICE_SPEC.md`). Parts of it are derived from Ante Parrot.

## Licence

**MIT**, `Copyright (c) 2026 Humanitas Labs`, kept verbatim in [`LICENSE`](LICENSE) and required to accompany copies or
substantial portions of the derived files, including the notarized Ante Desktop app. The repository's root Apache-2.0
grant does not replace that notice (see the entries in the root `LICENSE-EXCEPTIONS.md` and `THIRD_PARTY_NOTICES.md`).
Files added by Ante (`session.rs`, `history.rs`, `storage.rs`, `model.rs`, `text.rs`, `audio.rs` meter and bounds, the
tests) are offered under the root licence, subject to the trademark boundaries stated there. The root Apache-2.0
scripts of ante-linux were **not** copied, so no Apache-2.0 file notice applies here.

## Source

| | |
|---|---|
| Upstream chain | `humanitas-labs/parrot@0eb4708` -> private fork `ante-parrot@291571e` -> private `ante-linux@a4b38c4` |
| Import commit | `a4b38c4f0d3e1f5f897229fd5eb686e17a7fb731` (`apps/parrot`, version 0.5.4-deck.1) |
| Imported | 2026-11-13, read-only from a local checkout of `ante-linux/apps/parrot` |
| In-tree `apps/parrot` | 0.4.2-dev, has no `dictionary.rs`; left as it is (decision D8), derived from ante-linux instead |

## Files derived

| Upstream file | SHA-256 at the import commit | Here |
|---|---|---|
| `src/engine.rs` | `af874b0005b25f16d605fb869bfb66f35f653489685d4b2ee43ad7c6f0b8bd8e` | `src/engine.rs` (decode), `src/model.rs` (pin, verification), `src/text.rs` (`clean_draft`) |
| `src/capture.rs` | `f5c7c9c6227d381a92298de34bbe6d2a16b2f05bf189babd83c8580670a8b0b9` | `src/capture.rs`, `src/audio.rs` (resampling) |
| `src/dictionary.rs` | `ba700206844c97d4b2b9bbbfa98a3c42325dcf0635920ec498a6c908b2a464e5` | `src/dictionary.rs` (validation, `prompt`, `apply`, tests) |
| `portable-tests/fixtures/jfk.wav` | `59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e` | `tests/fixtures/jfk.wav` (public-domain recording from whisper.cpp `samples/`), with its README |

## Not imported

The localhost host and bearer token, the PTY and terminal wrapper, the installer and `~/.ante/extensions/parrot` paths,
`shortcuts.rs`, `mac_keys.rs` (global hold-Option listener), the Linux desktop mode, the browser panel and its
AudioWorklet capture, the skill, any model weights from Parrot's cache, and any user data (Parrot's own
`dictionary.json` is never read; there is no implicit import).

## Changes

- The WAV round trip is gone: capture resamples to 16 kHz `f32` and the engine takes samples directly.
- A level meter runs in the capture callback (`audio::meter_level`: linear peak above a -60 dBFS floor, square-rooted).
- The capture cap is raised from 60 to 120 seconds, the bound the engine accepts.
- Dictionary storage is rewritten for macOS (`storage.rs`): `<app data>/voice/dictionary.json`, a 0700 directory, 0600
  files, `O_NOFOLLOW`, single-link check, owner check, temp file plus rename. Parrot's Linux `/proc/self/fd` walker is
  dropped. The same module holds the optional history file.
- Paths move to the Tauri app data directory; nothing is written under `~/.ante`.
- Errors are fixed sanitised strings (`VoiceError`), never carrying audio, transcripts, terms or paths.
- Model download is gone from the crate. The model is staged at build time by `scripts/fetch-voice-model.mjs`.
- `clap`, `axum`, `reqwest`, `crossterm`, `portable-pty` and the other host dependencies are not used.
- GPU: the engine keeps Parrot's `use_gpu(false)`. Metal is an unmeasured option, not enabled.

## Model

| | |
|---|---|
| Model | OpenAI Whisper tiny.en, ggml conversion from whisper.cpp |
| URL | `https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en.bin` |
| Size | 77,704,715 bytes |
| SHA-256 | `921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f` |
| Licence | MIT: OpenAI Whisper, `Copyright (c) 2022 OpenAI`; ggml conversion and whisper.cpp, `Copyright (c) 2023-2024 The ggml authors` |

The notice text beside the staged file is written by `scripts/fetch-voice-model.mjs` (`resources/voice/LICENSE`). The
exact licence wording at the pinned Hugging Face revision was not fetched and compared in this pass (VOICE_SPEC section 8
asks for it); confirm before the first distributed build. The pin lives in two places that the release gate requires to
be equal: `src/model.rs` and `scripts/fetch-voice-model.mjs`.
