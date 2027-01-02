# Third-party notices

## Application code

| Source | Terms and notices |
| --- | --- |
| [Ante Desktop](apps/ante-desktop/README.md) | [MIT](apps/ante-desktop/LICENSE), [notices](apps/ante-desktop/NOTICE) and [source history](apps/ante-desktop/PROVENANCE.md) |
| [Ante Mobile](apps/ante-mobile/README.md) | [MIT](apps/ante-mobile/LICENSE), [Expo template](apps/ante-mobile/LICENSE-EXPO-TEMPLATE), [notices](apps/ante-mobile/licenses/NOTICE.md) and [origin](apps/ante-mobile/licenses/upstream.json) |
| [Ante Box](apps/ante-box/README.md) | [MIT](apps/ante-box/LICENSE), [Apache 2.0](apps/ante-box/LICENSE-APACHE) and [notice](apps/ante-box/NOTICE) |
| Voice library | [MIT](apps/ante-desktop/crates/ante-voice/LICENSE), [origin](apps/ante-desktop/crates/ante-voice/PROVENANCE.md) and [dependencies](apps/ante-desktop/crates/ante-voice/THIRD_PARTY_NOTICES.md) |
| Terminal library | [MIT](apps/ante-desktop/vendor/portable-pty/LICENSE.md) and [source record](apps/ante-desktop/vendor/portable-pty/UPSTREAM.md) |
| Browser integration | [MIT](apps/ante-desktop/host/vendor/browse/LICENSE) and [notice](apps/ante-desktop/host/vendor/browse/NOTICE) |
| Tunnel integration | [MIT](apps/ante-desktop/host/vendor/opentunnel/LICENSE) and [notice](apps/ante-desktop/host/vendor/opentunnel/NOTICE) |

The upstream application notices retain Copyright (c) 2026 Nick. The Expo template retains Copyright (c) 2015-present 650 Industries, Inc. (aka Expo). Some upstream records describe components from larger distributions. The developer snapshot omits distributable apps, installer tools and external runtime payloads.

## Icons and type

Desktop provider marks include Simple Icons 16.41.0 (CC0-1.0) and Lobe Icons 1.107.0 (MIT, Copyright (c) 2023 LobeHub). Keep the [Lobe Icons license](apps/ante-desktop/licenses/lobe-icons-LICENSE). The [Mobile record](apps/ante-mobile/PROVENANCE.md) distinguishes the original session initials from the Simple Icons 14.0.0 account badges. Keep the [Simple Icons notice](apps/ante-mobile/licenses/LICENSE-SIMPLE-ICONS.md).

The browser preview uses IBM Plex Mono (© IBM Corp., Reserved Font Name “Plex”) and a Latin subset of Space Grotesk (© The Space Grotesk Project Authors). Both use the SIL Open Font License 1.1. See the [IBM Plex](packages/brand/fonts/ibm-plex-mono-OFL.txt) and [Space Grotesk](packages/brand/fonts/space-grotesk-OFL.txt) texts. The Studio and Trading demos also bundle a Latin subset of Inter (© The Inter Project Authors) under the same license, and Studio has a second subset of Space Grotesk with arrows. Studio writes video files with mp4-muxer 5.2.2 (MIT, © 2023 Vanilagy). The build copies each text into the demo's `licenses` folder.

## Browser preview

The [web build](apps/web/README.md) copies the Three.js, Desktop, Mobile and font notices into its licenses directory. Keep them alongside the browser assets. The web inventory covers the preview and cannot replace a native dependency inventory.
