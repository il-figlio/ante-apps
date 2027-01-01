# Ante Desktop

A macOS workspace for [Ante](https://github.com/AntigmaLabs/ante). Follow a coding session, decide whether a command should run and review the diff alongside the conversation.

**Source preview for Apple silicon.** A native Git test still needs to pass. There is no public Mac installer or verified native launch procedure for this checkout.

[Explore the interface in a browser](../web/README.md) · [Run Ante in a terminal](https://docs.antigma.ai/start/quickstart/) · [Desktop changes](CHANGELOG.md)

## Review a command

In the browser preview, choose **Review a test run** and send the draft. Inspect the proposed command. Choose **Allow** to see the sample result or **Deny** to skip the tests. The preview simulates the command.

For a live session, the Mac runs Ante with your chosen model provider. Desktop offers separate subscription and API key options for OpenAI and Anthropic. A provider can receive the prompt, relevant files and command output.

## Make the workspace yours

In the Mac app, choose **Settings → Appearance → Layout → Roam**. Type this in an empty composer.

```text
/customize move the sidebar right, pin files and shrink the tabs
```

![A sample coding session with a proposed layout and the sidebar on the right](../../docs/images/desktop-roam.png)

**Compare** switches between layouts. **Keep** saves the proposal on this Mac. **Discard** cancels it. This example runs locally. For open-ended suggestions, **Ask Ante** sends the requested layout change to your configured provider.

<details>
<summary>Restore a previous layout</summary>

Use `/customize history` to preview a saved layout, then choose **Keep**. Changes take effect without a rebuild.

![Desktop layout history with a preview button beside each saved layout](../../docs/images/layout-history.png)

</details>

[Explore the seven settings, history and source](docs/roam.md)

## Build the interface and host

Use Node.js 22.23.3 and npm 10 in `apps/ante-desktop`. Keep the repository layout intact. The React client imports [identity](../../packages/ante-identity) and [model data](../../packages/ante-models) from the shared packages.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:web
npm run build
npm run host:build
```

Here, `check:web` checks TypeScript and runs focused tests for delivery, progress and replies. The client build writes `dist/`. The host build checks its types and writes an ES module targeting Node 24 under `build/host/`. The commands build the client and host without installing or launching the Mac app.

The [Cargo workspace](Cargo.toml) contains the Tauri app, the phone transport shared with Mobile, the voice library and its helper. The browser preview uses a simulated host. See [contributor checks and native limitations](../../CONTRIBUTING.md) before working on the bridge.

[License](LICENSE) · [Notice](NOTICE) · [Provenance](PROVENANCE.md) · [Terminal](vendor/portable-pty/LICENSE.md) · [Voice](crates/ante-voice/LICENSE) · [Dependencies](licenses/)
