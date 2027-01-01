# Ante Mobile

Follow an Ante session from an iPhone. Read the thread, inspect the patch or respond to an approval request on [Desktop](../ante-desktop/README.md) or [Box](../ante-box/README.md).

**Source preview.** There is no public TestFlight invitation yet. Live pairing still needs a physical iPhone test.

## Follow the fix

[Reproduce the bug online](https://antigma.clnk.dev/), choose **Fix the retry**, then open **Changes**. This is a recreation of a dropped reply in Relay, a sample issue tracker.

The [local browser preview](../web/README.md) runs Mobile components with scripted data. Open **Prevent duplicate comments**, tap the **Changes** badge and choose **comments.js**. Line 23 now sends the original request ID.

<p align="center">
  <a href="../../docs/images/mobile-thread.png"><img src="../../docs/images/mobile-thread.png" width="46%" alt="The agent explains why a lost reply can duplicate a post."></a>
  <a href="../../docs/images/mobile-diff.png"><img src="../../docs/images/mobile-diff.png" width="46%" alt="The patch assigns an ID when the comment enters the queue and reuses it on line 23."></a>
</p>

<details>
<summary>Watch the thread open into a diff · 10 seconds</summary>

<p align="center">
  <a href="../../docs/tours/mobile.gif"><img src="../../docs/tours/mobile.gif" width="414" alt="Mobile preview from the list of sessions through Changes to the file diff."></a>
</p>

[Open the recording](../../docs/tours/mobile.gif) · [Session list](../../docs/images/mobile-sessions.png) · [Thread](../../docs/images/mobile-thread.png) · [Full-size diff](../../docs/images/mobile-diff.png)

</details>

## Run the example

Run the same cases from `apps/ante-mobile` with Node.js 22.23.3. No dependencies or provider account are needed.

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

**[Download Mobile source](https://antigma.clnk.dev/mobile.txz)** · 3.14 MB · [Verify and extract](../../CONTRIBUTING.md#download-source-without-git)

```sh
curl -fO https://antigma.clnk.dev/mobile.txz
```

## Developer checks

Use Node.js 22.23.3 and npm 10 in `apps/ante-mobile`. Keep the archive or [Mobile checkout](../../CONTRIBUTING.md#mobile) structure intact so Metro, TypeScript and Vitest can resolve [shared identity](../../packages/ante-identity).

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

The bridge helper can download missing Rust targets. Prebuild generates the iOS project and can fetch pods. Run `npm start` for Metro, open the generated workspace in Xcode and run it on the simulator. In an unpaired build, choose **Look around first** and open **Duplicate comments on retry** to run the sample on the device. Use a separate simulator or device if another app handles the same invitation scheme.

The developer build uses example app IDs and local notifications. Android bridge source is included for development. See [build limits and distribution notes](../../CONTRIBUTING.md), [provenance](PROVENANCE.md) and the [notice](licenses/NOTICE.md).
