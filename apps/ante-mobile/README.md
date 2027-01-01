# Ante Mobile

The Expo 57 companion for Ante Desktop and Ante Box. Open **Look around first** on an unpaired phone to run an offline example. In **Duplicate comments on retry**, run the original code, tap **Fix the retry** and run the patched code. The conversation is scripted. The code runs locally against simulated requests.

Live use requires a reachable, phone-enabled host and a provider set up for that host. Pair only with a test workspace. Use a separate simulator or device if another copy handles the same invitation scheme.

<p align="center">
  <img src="../../docs/images/mobile-thread.png" width="38%" alt="Conversation about retrying a comment">
  <img src="../../docs/images/mobile-diff.png" width="38%" alt="Code review for a retry in the Mobile walkthrough">
</p>

[Explore the scripted browser walkthrough](../web/README.md) with no phone or provider account.

## Developer checks

Use Node 22.23.3 and npm from `apps/ante-mobile`. Keep the monorepo layout. Metro, TypeScript and Vitest resolve the shared source in `../../packages/ante-identity`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run lint
npm test
npm run test:notices
```

Run `npm run changelog` after editing either app’s changelog. This reads both Markdown files through `../ante-desktop/scripts/changelog.mjs`. Commit the updated JSON alongside the notes.

## Native development

Expo Go cannot load the local bridge. For iOS development, use an Apple silicon Mac with Xcode 27.1 or newer, an iOS simulator, CocoaPods and rustup with Rust 1.97.1. The bridge uses the locked Cargo workspace in `../ante-desktop`, including `crates/mobile-link`.

```sh
npm run native:ios
npx --no-install expo prebuild --platform ios
```

The bridge helper can download missing Rust targets. Prebuild generates the iOS project and can fetch pods. Open the generated workspace in Xcode to work with a simulator. Run `npm start` for Metro. Native libraries and platform projects are generated locally. Android bridge source is included for development.

## Scope

This developer snapshot uses example application IDs and local notifications. It omits distribution workflows, signing configuration, internal profiling, device fixtures and cross-product tests that depend on a separate host. Native builds, real pairing, Android behavior and distribution readiness require independent verification.

Read [provenance](PROVENANCE.md) and the [notice](licenses/NOTICE.md) before distributing a derivative. The [privacy policy](docs/PRIVACY.md) is an adapted application draft. Review its publisher, contact and bundled copy for your distribution.

The developer copy uses the reserved address `support@example.invalid` in both the installer request and privacy notice. No mail is delivered. Set your own support contact and confirm the published policy before distribution.
