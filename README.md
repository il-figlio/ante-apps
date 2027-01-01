# <img src="apps/ante-desktop/src/assets/providers/ante.svg" width="30" height="30" alt=""> Ante

**Ante is Antigma’s coding agent.** Work on a repo from your Mac and review the diff on your iPhone. Ante Box is an experimental host for Linux.

[Desktop](apps/ante-desktop) · [Mobile](apps/ante-mobile) · [Box](apps/ante-box) · [Browser walkthrough](apps/web) · [Contributing](CONTRIBUTING.md)

![Ante Desktop reviewing a duplicate comment bug with a pending layout change and the sidebar on the right](docs/images/desktop-roam.png)

*Desktop layout preview with a scripted conversation.*

## Try it locally

The browser walkthrough uses sample projects, scripted replies and simulated approvals. No account or API key is needed.

Use Node.js 22.23.3 or newer, npm 10, Bash, tar and Python 3 on macOS or Linux.

```sh
git clone https://github.com/il-figlio/ante-apps.git
cd ante-apps
npm test
npm run build:web
npm run preview:web
```

Open [Desktop](http://127.0.0.1:18197/#desktop) and choose **Review a test run**. Send the draft and approve or decline the test. In the separate [Mobile walkthrough](http://127.0.0.1:18197/#mobile), open **Prevent duplicate comments** to see why a retry created two comments. Choose **Open a diff** to see the fix.

<p align="center">
  <img src="docs/images/mobile-sessions.png" width="30%" alt="Mobile session list with the duplicate comment task">
  <img src="docs/images/mobile-thread.png" width="30%" alt="The retry discussion in Ante Mobile">
  <img src="docs/images/mobile-diff.png" width="30%" alt="Mobile diff showing how a retry keeps the original request ID">
</p>

## Make Desktop your own

In the Mac app, choose **Settings → Appearance → Layout → Roam**. In an empty composer, try

```text
/customize move the sidebar right, pin files and shrink the tabs
```

**Compare** switches between your layout and the proposal. **Keep** saves it on this Mac. **Discard** leaves your layout untouched. Use `/customize history` to preview and restore a previous layout without rebuilding. [See the seven settings and their source](apps/ante-desktop/docs/roam.md).

## Work on the apps

| Project | What runs where | Local check |
| --- | --- | --- |
| [Desktop](apps/ante-desktop/README.md) | React and Tauri workspace for Apple silicon Macs | `npm run check:desktop` |
| [Mobile](apps/ante-mobile/README.md) | iPhone client for a paired Desktop or Box | `npm run check:mobile` |
| [Box](apps/ante-box/README.md) | Experimental Linux host and pairing tools | `npm run check:box` |
| [Web](apps/web/README.md) | Browser walkthrough using the client views | `npm run check:web` after building |

For live work, connect a supported subscription or API key on the host. The host runs Ante and keeps the checkout. The phone needs a reachable host. Pair only with a workspace you intend to share.

This is a developer preview. The Mac build still needs to pass a native Git test. Mobile pairing needs a device test, and Box is experimental. This tree excludes installers, signing credentials and deployment configuration.

[Change log](log.md) · [Model catalog](packages/ante-models) · [License](LICENSE) · [License scope](LICENSE-EXCEPTIONS.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)
