# Ante Desktop: provenance

Ante Desktop is an Antigma application derived from [MonoCode](https://github.com/hardbeat920/monocode) (MIT, © 2026 Nick). The exact upstream base commit was not recorded. MonoCode's author does not endorse this fork. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for upstream terms and credits. Original project additions use [Apache-2.0](../../LICENSE); that license grants no trademark rights.

## File icons

The React and native file icons come from [VS Code Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) by Philipp Kief and the Material Extensions team ([MIT](https://github.com/material-extensions/vscode-material-icon-theme/blob/main/LICENSE), © 2025 Material Extensions), via Qalxry's [react-material-icon-theme](https://github.com/Qalxry/react-material-icon-theme) 1.2.0 wrapper (MIT, © 2025 Qalxry).

## Ante mascot artwork (2026-11-13)

The Ante mascot (`public/ante-desktop.png` and every Ante
avatar) is the owner's own brand artwork. The source designs are
`mascot-{neutral,cheer,wait,walking}.svg` (solid `#EA5518`, 180 x 120 viewBox, a 10-unit pixel grid). They are transcribed
as pixel rows in `packages/ante-identity/src/mascot.ts` and checked against the SVG path in that package's tests. The
palette is the brand's (`brand.css`): accent `#EA5518`, accent-2 `#F28A3C`, accent-ink `#B33E0E`, ink `#211D19`,
paper `#F4F1EE`, night `#1C1A18`. The Antigma arrowhead that stood in for the Ante before is not the Ante.
The [mascot source](src/assets/brand/ante-mascot.svg) accompanies the raster artwork.

## Desktop icon artwork (2026-12-11)

The app icon, voice helper, Liquid Glass layers, menu template, favicon, Ante provider and onboarding splash use the Antigma mark (`mark.svg`, SHA-256 `98ab42de0bf1ea43c7a328c1232b6706da773e4405d6a1d7792ed3bbaa97a827`). See the [icon source](src-tauri/icons/source/app-icon.svg). This records the artwork source, not a grant of trademark rights.

The other providers use original line pictograms in `src/features/sessions/ui/HarnessIcon.tsx`. Provider names identify integrations and do not imply endorsement. These artwork changes apply to the Desktop Tauri build only.

## Application identity

The macOS app and installer have used Ante Desktop since the 0.17.3 candidate. The current app identifier is `xyz.roguelitelabs.ante-desktop`. Desktop sources now live in `apps/ante-desktop`.

The updater channel and the data used to recognize earlier installations retain their original identifiers. See the [compatibility data](crates/desktop-compatibility.tsv) for those values. The application name does not change the terms of the original software.
