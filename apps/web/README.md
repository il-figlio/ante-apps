# Ante browser preview

Try a command approval in Desktop or inspect a diff in Mobile. These views use the app components with sample projects, scripted replies and simulated requests. The two local examples run independently. Box shows its connection requirements.

For a [short, interactive example](https://antigma.clnk.dev/), open the website and choose **Reproduce the bug**. That separate example illustrates what happens when a comment is saved just before a connection drops.

## Build the app views

Use macOS or Linux with Git, Node.js 22.23.3, npm 10, Bash, tar and Python 3. The build installs locked dependencies without lifecycle scripts. If you already have the source, start at the repository root and run the last two commands.

```sh
git clone https://github.com/il-figlio/ante-apps.git
cd ante-apps
npm run build:web
npm run preview:web
```

- **[Desktop](http://127.0.0.1:18197/#desktop)** · Choose **Review a test run**, send the draft and choose **Allow** or **Deny** for the simulated command. Open **Changes** to inspect the patch.
- **[Mobile](http://127.0.0.1:18197/#mobile)** · Choose **Prevent duplicate comments**, then **Open a diff**. Look for the line that reuses the request ID.
- **[Box](http://127.0.0.1:18197/#box)** · Expand the requirements for the experimental Linux host.

Stop the local server with Control-C. This preview runs without a provider, live pairing or a native build.

## Rebuild after a change

The [preparation script](prepare.sh) reads selected files from the checkout or extracted source archive and rebuilds the disposable `apps/web/.src` directory. For an offline build, cache the packages first and set `npm_config_offline=true`.

Run `npm run build:web` again after editing source files. Keep `apps/web/dist/desktop` together so the frames, fonts and [notices](http://127.0.0.1:18197/licenses/) resolve.

[How to check the preview](../../CONTRIBUTING.md#browser-changes) · [Desktop](../ante-desktop/README.md) · [Mobile](../ante-mobile/README.md) · [Box](../ante-box/README.md)
