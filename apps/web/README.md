# Ante browser preview

Run the Desktop and Mobile components locally with sample projects and scripted replies. The two views run independently. Box shows the requirements for a Linux host.

For a quick [interactive recreation](https://antigma.clnk.dev/), choose **Reproduce the bug**, then **Fix the retry**. That example needs no build.

## Build the app views

Use a full checkout on macOS or Linux with Git, Node.js 22.23.3, npm 10, Bash, tar and Python 3. If you already have the source, start at the repository root and run the last two commands.

```sh
git clone https://github.com/il-figlio/ante-apps.git
cd ante-apps
npm run build:web
npm run preview:web
```

The build installs locked dependencies without lifecycle scripts. Wait for the checks to pass and Python to report `Serving HTTP on 127.0.0.1 port 18197`.

## After the server starts

- **[Desktop](http://127.0.0.1:18197/#desktop)** — Choose **Review a test run**, send the draft and select **Allow** or **Deny**. Open **Changes** to see the patch. [Watch the walkthrough](../ante-desktop/README.md#review-a-command)
- **[Mobile](http://127.0.0.1:18197/#mobile)** — Open **Prevent duplicate comments**, tap the **Changes** badge, then **comments.js**. Look for `item.clientRequestId`. [See the thread and diff](../ante-mobile/README.md#follow-the-fix)
- **[Box](http://127.0.0.1:18197/#box)** — Expand **What do I need for the trial?** To run the separate host test, [switch to Node.js 24](../ante-box/README.md#test-a-host-restart).
- **[Studio](http://127.0.0.1:18197/web/studio/)** — Click a frame on the canvas, add it to the cut, then open **Edit** or **Export**.
- **[Trading](http://127.0.0.1:18197/web/trading/)** — Search a market, drag a pane by its header, then choose **Ask Ante** and describe a widget. **Watch the tour** plays the main steps.

[![The Desktop component pauses for a choice between Allow and Deny.](../../docs/tours/approval.png)](../ante-desktop/README.md#review-a-command)

Stop the server with Control-C. If port 18197 is busy, run `python3 -m http.server 18198 --bind 127.0.0.1 --directory apps/web/dist/desktop` and open `http://127.0.0.1:18198/`. The preview runs without a provider, live pairing or a native build.

## Studio and Trading demos

Two standalone pages for `antigma.exe.xyz/web/studio/` and `/web/trading/`. They share a [page shell](demos/shell.js) and load nothing from another site.

- **[Studio](demos/studio)** runs the [clip engine](demos/studio/engine.js) behind Ante's feature clips. Drafting and Ante's replies are scripted. Editing, music and video export run in the browser. Export needs WebCodecs, so use a current Chrome, Edge or Safari.
- **[Trading](demos/trading)** uses real market names with simulated prices. Ante's replies and the research swarm are scripted, and nothing connects to a broker or a model. Edit [`markets.js`](demos/trading/markets.js) to change the list.

Build only these pages in a few seconds, from the repository root:

```sh
npm --prefix apps/web ci --ignore-scripts
npm --prefix apps/web run build:demos
```

Each folder in `apps/web/dist/desktop/web` can be served from any path. If the host sets a content security policy, allow:

- `style-src 'self' 'unsafe-inline'` on both pages. Layout positions and colors are set as inline styles, and the pages look broken without it.
- `media-src 'self' blob:` on Studio, to play an exported video on the page. Saving works without it.

## Rebuild after a change

The [preparation script](prepare.sh) reads selected files from the checkout or extracted source archive and rebuilds the disposable `apps/web/.src` directory. For an offline build, cache the packages first and set `npm_config_offline=true`.

Run `npm run build:web` again after editing source files. Keep `apps/web/dist/desktop` together so the frames, fonts and [notices](http://127.0.0.1:18197/licenses/) resolve.

[Preview checks](../../CONTRIBUTING.md#browser-changes) · [Desktop](../ante-desktop/README.md) · [Mobile](../ante-mobile/README.md) · [Box](../ante-box/README.md)
