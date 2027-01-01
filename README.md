<h1 align="center">
  <img src="apps/ante-desktop/src/assets/brand/ante-mascot.svg" width="84" height="56" alt=""><br>
  Ante Apps
</h1>

<p align="center">
  Review code and approve commands from your Mac or iPhone.<br>
  Built for <a href="https://github.com/AntigmaLabs/ante">Ante</a>, Antigma’s coding agent.
</p>

<p align="center">
  <a href="https://antigma.clnk.dev/"><strong>Try the demo</strong></a> ·
  <a href="apps/web/README.md">Build the preview</a> ·
  <a href="https://docs.antigma.ai/start/quickstart/">Get the CLI</a>
</p>

**Source preview.** No public app installers yet. The demo is scripted. Live phone pairing is in testing.

<picture>
  <source media="(max-width: 620px)" srcset="docs/images/mobile-diff.png">
  <img src="apps/web/static/session.png" width="100%" alt="A sample code review shows that each queued comment needs its own request ID.">
</picture>

## The apps

- **[Desktop for Mac](apps/ante-desktop/README.md)** runs Ante in your checkout. Try a command approval in the [local browser preview](apps/web/README.md). Native launch from source is unverified.
- **[Mobile for iPhone](apps/ante-mobile/README.md)** connects to Desktop or Box. Follow a thread, send instructions and review the diff. You can [run the sample offline](apps/ante-mobile/README.md#run-the-example).
- **[Box for Linux](apps/ante-box/README.md)** is an experimental host for a machine you manage. The installer is in private testing. [Test reply handling locally](apps/ante-box/README.md#did-the-agent-actually-reply).

## Try a sample review

In Relay, a fictional issue tracker, a comment saves just as the connection drops. The author taps **Retry**. Why did one comment post twice?

[Reproduce the bug in your browser](https://antigma.clnk.dev/), choose **Fix the retry**, then open **Changes** in the phone view. A retry keeps the same request ID. Two intentional posts still get two IDs.

[Before](apps/ante-mobile/src/features/practice/relay/before/comments.js) · [After](apps/ante-mobile/src/features/practice/relay/after/comments.js) · [Regression tests](apps/ante-mobile/tests/practice.test.ts)

## Ask Ante about this source

Antigma publishes the [Ante CLI](https://github.com/AntigmaLabs/ante) separately. [Install it](https://docs.antigma.ai/start/quickstart/), then start a terminal session in this checkout.

```sh
git clone https://github.com/il-figlio/ante-apps.git
cd ante-apps
ante
```

Use `/providers` to connect a supported subscription or API key. Your provider can receive prompts, code and command output. Try this question.

> Compare both versions of comments.js under apps/ante-mobile/src/features/practice/relay. Which test would catch a fix that blocks two intentional posts?

---

[Contribute](CONTRIBUTING.md) · [Customize Desktop](apps/ante-desktop/docs/roam.md) · [Model catalog](packages/ante-models/README.md) · [Change log](log.md) · [Licensing](LICENSE-EXCEPTIONS.md) · [Notices](THIRD_PARTY_NOTICES.md)
