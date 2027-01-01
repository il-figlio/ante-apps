<h1 align="center">
  <img src="apps/ante-desktop/src/assets/brand/ante-mascot.svg" width="84" height="56" alt=""><br>
  Ante Apps
</h1>

<p align="center">
  A Mac workspace, an iPhone companion and a Linux host for
  <a href="https://github.com/AntigmaLabs/ante">Ante</a>, Antigma’s coding agent.
</p>

<p align="center">
  <a href="apps/ante-desktop/README.md"><strong>Desktop</strong></a> ·
  <a href="apps/ante-mobile/README.md"><strong>Mobile</strong></a> ·
  <a href="apps/ante-box/README.md"><strong>Box</strong></a> ·
  <a href="CONTRIBUTING.md#work-on-one-app">Fork and work on one app</a>
</p>

**Source preview.** Try the [interactive example](https://antigma.clnk.dev/) in your browser or [build the app views locally](apps/web/README.md). Public installers and an iPhone beta invite are still pending.

[![The Desktop preview pauses before running the retry tests. The developer can choose Allow or Deny.](docs/tours/approval.png)](apps/ante-desktop/README.md#review-a-command)

## Follow one fix

In Relay, a sample issue tracker, the server saves a comment but the reply gets lost. The author taps **Retry**. Why did the comment post twice?

- **[Desktop · review a command](apps/ante-desktop/README.md#review-a-command)** — Inspect the test command, choose **Allow** or **Deny**, then review the patch.
- **[Mobile · inspect a diff](apps/ante-mobile/README.md#follow-the-fix)** — Open the thread on a phone and find the line that keeps a retry from creating another comment.
- **[Box · test a host restart](apps/ante-box/README.md#test-a-host-restart)** — Run a separate local test of what a phone can recover when its host restarts. Box is experimental.

[Reproduce the bug online](https://antigma.clnk.dev/), choose **Fix the retry**, then open **Changes**. The site recreates the example. The local preview uses Desktop and Mobile components with scripted data. Neither connects to a live workspace.

[Before](apps/ante-mobile/src/features/practice/relay/before/comments.js) · [After](apps/ante-mobile/src/features/practice/relay/after/comments.js) · [Regression tests](apps/ante-mobile/tests/practice.test.ts)

## Start from source

**Download one app** with its shared code and notices.

[Desktop (4.47 MB)](https://antigma.clnk.dev/desktop.txz) · [Mobile (3.14 MB)](https://antigma.clnk.dev/mobile.txz) · [Box (699 KB)](https://antigma.clnk.dev/box.txz) · [curl and checksums](CONTRIBUTING.md#download-source-without-git)

**Clone all apps** to run the repository checks.

```sh
git clone https://github.com/il-figlio/ante-apps.git
cd ante-apps
npm test
```

Use Node.js 22.23.3 for the repository checks. For the [browser preview](apps/web/README.md), run `npm run build:web` and `npm run preview:web`. To contribute, [fork once and check out one app](CONTRIBUTING.md#work-on-one-app).

## Ask Ante about the code

[Install the Ante CLI](https://docs.antigma.ai/start/quickstart/) separately. Run `ante` in this checkout and use `/providers` to connect a subscription or API key. The provider can receive prompts, files and command output.

> Compare both versions of comments.js under apps/ante-mobile/src/features/practice/relay. Which test catches a fix that blocks two intentional posts?

---

[Contribute](CONTRIBUTING.md) · [Customize Desktop](apps/ante-desktop/docs/roam.md) · [Model catalog](packages/ante-models/README.md) · [Change log](log.md) · [Licensing](LICENSE-EXCEPTIONS.md) · [Notices](THIRD_PARTY_NOTICES.md)
