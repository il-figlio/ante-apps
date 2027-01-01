# Ante Desktop

Ante Desktop combines a React interface, a Tauri application and a TypeScript host. The companion app uses the same Rust transport in `crates/mobile-link`. Keep the repository layout intact. Vite and TypeScript import `../../packages/ante-identity` and `../../packages/ante-models` directly.

## Customize the workspace

Choose **Settings → Appearance → Layout → Roam**. Ask for a different layout, compare it with the current one and keep or discard the preview. **Ask Ante** uses your configured provider. Local changes with `/customize` need no model call. [Commands, history and source](docs/roam.md)

![Desktop layout history with a preview button for each saved layout](../../docs/images/layout-history.png)

## Develop

Use Node.js 22.23.3 or newer. Run these commands from `apps/ante-desktop`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:web
npm run build
npm run host:build
```

`check:web` checks TypeScript and runs focused tests for message delivery, progress and replies. The web build writes `dist/`. The host build checks its own types and writes an ES module for Node 24 under `build/host/`. A browser alone cannot access the native bridge.

Run the shared package tests with the same installed dependencies.

```sh
node_modules/.bin/vitest run --root ../../packages/ante-identity
node_modules/.bin/vitest run --root ../../packages/ante-models
```

## Native source

The Cargo workspace includes the Tauri application, phone link, voice library and voice helper. The developer source omits release configuration, update keys, a private test fixture, optional authoring material, model weights and signed artifacts. Native tests that require those inputs are unavailable here. The debug icon uses ICNS. The web and host commands above do not install the app or start a service.

For all included web tests, run `npm run test:web:all` after installing dependencies. Tests for external accounts and live model sessions stay off by default. Native unit tests for the omitted identity and updater fixtures are unavailable.

The Mobile changelog tool imports `scripts/changelog.mjs`. Keep both app changelogs in their respective directories. Earlier installation and protocol identifiers live in compatibility data so existing projects and devices remain recognizable.

## Licensing

Read [LICENSE](LICENSE), [NOTICE](NOTICE) and [provenance](PROVENANCE.md). The [terminal library](vendor/portable-pty/LICENSE.md), [voice library](crates/ante-voice/LICENSE) and [other dependencies](licenses/) retain their respective terms. Product names and marks identify their owners.
