# Ante Mobile licensing and artwork

The original mobile source comes from the `mobile/` directory and revision identified in [the upstream record](licenses/upstream.json). Keep [Nick’s MIT notice](LICENSE) and [Expo’s MIT template notice](LICENSE-EXPO-TEMPLATE) with it. Ante additions are covered by the [repository licence](../../LICENSE) and its [exceptions](../../LICENSE-EXCEPTIONS.md). The Rust bridge lives in the Desktop workspace.

Keep [the app notice](licenses/NOTICE.md), the licence supplements and the source pins. They describe the inputs used to generate notices. A native application also needs the inventory for the JavaScript, Rust, toolchain and CocoaPods versions it ships. Unit tests use fixtures and cannot verify the final bundle.

Ante and Antigma supplied the launcher and mascot artwork. The source vectors are in `assets/icon-source`. Anthropic and OpenAI PNGs derive from Simple Icons 14.0.0 under CC0. The native transcript resource also includes Hugeicons and Material Icon Theme artwork. Product names and marks belong to their respective owners.

## Tracing the artwork

The four current poses are Ante, Cheer, Shades and Wink. Their eight animation frames use the Ante design. Older names can still occur as seeds. They do not select the earlier set of ten drawings.

The orange Ante mark identifies the app. The other eleven session icons are original two-letter drawings. They use the text color and keep the full provider name alongside the icon where the interface already shows it. Each [vector](src/features/sessions/providerSvgs.ts) has a matching 48 × 48 mask in the [native transcript](modules/ante-link/ios/Resources/transcript-artwork.json). The browser preview uses the same vectors as Mobile.

The [artwork inventory](licenses/artwork.json) records the current SVG and PNG hashes under `sessions`. The earlier provider drawings are excluded. Their hashes remain under `upstream.replacedProviders` so the source check can flag an accidental return. The original 572 file icons and 13 line icons are unchanged. The retained image index hashes the sorted list of decoded PNG digests and image keys.

The separate OpenAI and Anthropic account badges derive from the [Simple Icons 14.0.0 source](https://github.com/simple-icons/simple-icons/tree/6dcfdc2f58f6150d7b097b5cab158d27413f6366/icons). Keep its [CC0 text](licenses/LICENSE-SIMPLE-ICONS.md).
