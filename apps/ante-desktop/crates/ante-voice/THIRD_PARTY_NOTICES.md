# ante-voice: third-party notices

Ante Parrot (the source of the derived files) is MIT, `Copyright (c) 2026 Humanitas Labs`; the full text is in
[`LICENSE`](LICENSE). Details of what is derived are in [`PROVENANCE.md`](PROVENANCE.md).

## Statically linked into the `voice` build (macOS)

| Component | Version | Licence | Holder |
|---|---|---|---|
| whisper.cpp (built by whisper-rs-sys, statically linked) | as vendored by whisper-rs-sys 0.15.0 | MIT | Copyright (c) 2023-2024 The ggml authors |
| whisper-rs | 0.16.0 | Unlicense (public domain dedication) | its author |
| whisper-rs-sys | 0.15.0 | Unlicense (public domain dedication) | its author |
| cpal | 0.18.2 | Apache-2.0 | the RustAudio contributors |
| coreaudio-rs and coreaudio-sys (cpal on macOS) | 0.14.2 / see Cargo.lock | MIT OR Apache-2.0 | the RustAudio contributors |
| objc2-av-foundation (microphone permission status) | 0.3.2 | MIT OR Apache-2.0 | the objc2 contributors |
| regex | 1.13.1 | MIT OR Apache-2.0 | the Rust Project developers |
| sha2 | 0.10.9 | MIT OR Apache-2.0 | RustCrypto developers |
| serde, serde_json, thiserror, libc | see Cargo.lock | MIT OR Apache-2.0 | their authors |
| `hound`, `tempfile` | 3.5.1 / 3.27.0 | Apache-2.0 (hound), MIT OR Apache-2.0 (tempfile) | development and test only, not shipped |

## Model weights (bundled inside Ante Voice.app)

Whisper tiny.en, ggml format. Model: OpenAI Whisper, MIT, `Copyright (c) 2022 OpenAI`. Conversion: whisper.cpp, MIT,
`Copyright (c) 2023-2024 The ggml authors`. The notice ships beside the model as the helper's `Contents/Resources/LICENSE`.

## Status of this file

This table describes direct dependencies. The reviewed transitive inventory is maintained in
`apps/ante-desktop/licenses/policy.json`. `scripts/collect-notices.mjs` checks the normal dependency graph
without proc macros for `aarch64-apple-darwin`, verifies the original crate archives and notice bytes, and
includes nested whisper.cpp/ggml notices and the selected Rust toolchain's standard-library notices.
`build-voice-helper.mjs` stages a self-contained copy in the helper's `Contents/Resources/licenses` before
signing. Changed dependencies or notices require a policy review. This does not resolve the upstream objc2
Apple SDK licensing caveat, which is preserved in the bundled supplemental declaration.
