# Ante Desktop

A Mac workspace for [Ante](https://github.com/AntigmaLabs/ante). Keep a conversation beside its patch and decide which commands can run.

**Source preview for Apple silicon.** There is no public installer yet. A native Git test is still failing. You can [build the browser preview](../web/README.md) without a provider account.

## Review a command

Relay saved a comment just before the connection dropped. A retry posted it twice. The fix needs to preserve two deliberate posts, even when the text is identical.

[![Desktop waits for approval of node --test test/comments.test.js. Allow and Deny appear beside the command.](../../docs/tours/approval.png)](../../docs/tours/approval.png)

1. In the local Desktop preview, choose **Review a test run** and send the draft.
2. Inspect `node --test test/comments.test.js`. **Allow** shows the sample result. **Deny** skips the run. The preview executes no shell command.
3. Choose **Changes** and open `comments.js`. The ID now belongs to the queued comment, so a retry reuses it.

<details>
<summary>Watch the command review and patch · 13 seconds</summary>

![Scripted Desktop preview from sending the draft through approval to the comments.js diff](../../docs/tours/desktop.gif)

[Open the recording at full size](../../docs/tours/desktop.gif)

</details>

For live work, the Mac runs Ante with your chosen model provider. Desktop supports OpenAI and Anthropic subscriptions and API keys. Prompts, relevant files and command output can go to that provider.

## Make the workspace yours

Roam is experimental. In a development build, choose **Settings → Appearance → Layout → Roam**. Start with the default layout and enter this in an empty composer.

```text
/customize move the sidebar right and use code review mode
```

[![Roam proposes a wider chat, right sidebar, compact tabs and a Go to file shortcut.](../../docs/images/desktop-roam.png)](../../docs/images/desktop-roam.png)

This screenshot comes from a development preview. Its **Try a layout** button is specific to that preview. In the app, use **Compare** to switch views, then **Keep** or **Discard**. This example runs locally. **Ask Ante** sends an open-ended request to your configured provider.

<details>
<summary>Restore a previous layout</summary>

Use `/customize history` to preview a saved layout, then choose **Keep**. No rebuild is needed.

![Desktop layout history with a preview button beside each saved layout](../../docs/images/layout-history.png)

</details>

[Explore the seven settings, history and source](docs/roam.md)

**[Download Desktop source](https://antigma.clnk.dev/desktop.txz)** · 4.47 MB · [Verify and extract](../../CONTRIBUTING.md#download-source-without-git)

```sh
curl -fO https://antigma.clnk.dev/desktop.txz
```

## Build the interface and host

Use Node.js 22.23.3 and npm 10. From the extracted folder or [Desktop checkout](../../CONTRIBUTING.md#desktop), run the following command.

```sh
npm run check:desktop
```

This checks the client and host, runs focused tests, builds the web interface and tests [identity](../../packages/ante-identity) and [model data](../../packages/ante-models). Under `apps/ante-desktop`, the client goes to `dist/` and the Node 24 host goes to `build/host/`. To open the scripted product views, follow the [browser build steps](../web/README.md#build-the-app-views) in a full checkout.

The [Cargo workspace](Cargo.toml) contains the Tauri app, the voice library and its helper. The phone transport is the shared [mobile-link](../../packages/mobile-link/README.md) package. The browser preview uses a simulated host. See [contributor checks and native limitations](../../CONTRIBUTING.md) before working on the bridge.

[License](LICENSE) · [Notice](NOTICE) · [Provenance](PROVENANCE.md) · [Terminal](vendor/portable-pty/LICENSE.md) · [Voice](crates/ante-voice/LICENSE) · [Dependencies](licenses/)
