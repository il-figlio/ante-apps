# Ante Mobile

An iPhone companion for [Desktop](../ante-desktop/README.md) and [Box](../ante-box/README.md). Read a thread, inspect the changed lines and approve or decline a command on the host.

**Source preview.** Live pairing still needs verification on a physical iPhone. You can [explore the example](https://antigma.clnk.dev/) without an account or a host.

<p align="center">
  <img src="../../docs/images/mobile-sessions.png" width="30%" alt="Session list with a duplicate comment report">
  <img src="../../docs/images/mobile-thread.png" width="30%" alt="Conversation about a lost reply">
  <img src="../../docs/images/mobile-diff.png" width="30%" alt="Patch that reuses a request ID on retry">
</p>

## Run the example

In an unpaired build, open **Look around first** and choose **Duplicate comments on retry**. Run the original code, tap **Fix the retry** and run it again. The conversation is scripted. The sample code handles simulated requests on the phone.

You can run the same cases from `apps/ante-mobile` with Node.js 22.23.3. No dependencies or provider account are needed.

```sh
node --experimental-default-type=module <<'JS'
import { reproduce, trials } from './src/features/practice/reproduce.ts'
for (const [i, name] of trials.retry.scenarios.entries()) {
  const before = await reproduce('retry', false, i, 'Looks good')
  const after = await reproduce('retry', true, i, 'Looks good')
  console.log(name, before.heading, '→', after.heading)
}
JS
```

| Case | Original | Fixed |
| --- | --- | --- |
| Lost reply | Two comments | One comment |
| Post twice | Two comments | Two comments |
| Offline | Three request IDs | One ID across three attempts |

[Original code](src/features/practice/relay/before/comments.js) · [Fixed code](src/features/practice/relay/after/comments.js) · [Regression tests](tests/practice.test.ts)

## What pairing allows

A paired phone can read projects, files and conversations, send instructions and answer approval requests. Pair only with a test workspace. Filtering the project list leaves access unchanged.

Desktop or Box must be reachable and configured with a provider. Mobile asks for consent per host before starting work that shares context with a provider such as OpenAI or Anthropic. That context can include prompts, files, diffs and command output.

To clear local data, use **Forget this desktop** while it is still paired. Separately, remove the phone on Desktop to revoke access. [Draft privacy policy](docs/PRIVACY.md)

## Developer checks

Use Node.js 22.23.3 and npm 10 in `apps/ante-mobile`. Keep the monorepo layout so Metro, TypeScript and Vitest can resolve [shared identity](../../packages/ante-identity).

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run lint
npm test
npm run test:notices
```

## Native development

Use an Apple silicon Mac with Xcode 27.1 or newer, an iOS simulator, CocoaPods and rustup with Rust 1.97.1. Expo Go cannot load the local bridge. The bridge uses the locked [Desktop Cargo workspace](../ante-desktop/Cargo.toml), including [mobile-link](../ante-desktop/crates/mobile-link).

```sh
npm run native:ios
npx --no-install expo prebuild --platform ios
```

The bridge helper can download missing Rust targets. Prebuild generates the iOS project and can fetch pods. Open the generated workspace in Xcode for the simulator. Run `npm start` for Metro. Use a separate simulator or device if another app handles the same invitation scheme.

The developer build uses example app IDs and local notifications. Android bridge source is included for development. See [build limits and distribution notes](../../CONTRIBUTING.md), [provenance](PROVENANCE.md) and the [notice](licenses/NOTICE.md).
