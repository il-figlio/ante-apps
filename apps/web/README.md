# Ante browser walkthrough

This local walkthrough builds the Desktop React interface and a set of Mobile screens from the adjacent app folders. It uses sample projects, scripted replies and simulated approvals. Account controls in the preview cannot connect a real provider. Box shows trial requirements.

## Build and open

From the repository root with Bash, tar, Node 22.23.3, npm and Python 3 available, run

```sh
npm run build:web
npm run preview:web
```

Open [Desktop](http://127.0.0.1:18197/#desktop), [Mobile](http://127.0.0.1:18197/#mobile) or [Box](http://127.0.0.1:18197/#box). Keep the generated `apps/web/dist/desktop` folder together so frames, fonts and [notices](http://127.0.0.1:18197/licenses/) resolve. Stop the server with Control-C.

Preparation reads the selected files directly from this checkout. It works with an extracted source archive, too. It rebuilds the disposable `apps/web/.src` inputs and installs locked npm dependencies without lifecycle scripts. Rerun the build when the sources change. For an offline build, cache the packages first and set `npm_config_offline=true`. No Apple or Linux build tools are required.

## Walk through the views

1. In Desktop choose **Review a test run**. Confirm that the composer contains a request to check retries. Send it and allow the simulated command. Repeat the task and deny it to check the alternate outcome.
2. Open **Permissions** and check that all four choices fit. Choose **Accounts** and compare a subscription with an API key. Account actions should explain the limits of the walkthrough.
3. Choose **Changes** and inspect the retry diff. Open **Tickets board** and move a ticket. Pick another workspace and check its draft.
4. Open Mobile, choose **Prevent duplicate comments**, inspect **Changes**, open the diff and restart the demo. Check a narrow screen and both appearance settings.
5. In Box, expand the trial requirements. Follow **Licenses** and check the Desktop, Mobile, Three.js and font notices.

## What the build checks

- `app/` loads Desktop through an in-memory adapter. The tasks in `app/main.tsx` drive the real components. Update those selectors when a component changes.
- `phone/` bundles the selected Mobile views. It rejects unexpected source inputs and writes a dependency and license inventory to `phone/inventory.json`.
- `desktop-notices.json` pins the notice files used by the browser build. Update it from the verified dependency inventory when the desktop lock or notices change.
- `npm run check:web` from the root checks the generated pages, local links, notices and phone source hashes.

A working walkthrough does not verify the native apps, sign-in, pairing, model responses or Linux installation.
