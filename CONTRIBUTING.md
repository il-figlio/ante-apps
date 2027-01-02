# Contributing

[Check existing issues](https://github.com/il-figlio/ante-apps/issues) before filing a bug. Include the platform, app version, steps, actual result and expected result. For changes to a screen, include a screenshot using fictional data.

## Download source without Git

Pick one command in an empty folder. Each archive includes the app, shared files, lockfiles and notices from [`51a5692d95dd`](https://github.com/il-figlio/ante-apps/tree/51a5692d95dd68c533f5eb1ffb7b128f35157921). The download runs no code and installs nothing.

| Source | Size | Download |
| --- | --- | --- |
| [Desktop](https://antigma.clnk.dev/desktop.txz) | 4.47 MB | `curl -fO https://antigma.clnk.dev/desktop.txz` |
| [Mobile](https://antigma.clnk.dev/mobile.txz) | 3.14 MB | `curl -fO https://antigma.clnk.dev/mobile.txz` |
| [Box](https://antigma.clnk.dev/box.txz) | 699 KB | `curl -fO https://antigma.clnk.dev/box.txz` |

<details>
<summary>Verify the download before extracting</summary>

Compare the output of `shasum -a 256 desktop.txz` on macOS or `sha256sum desktop.txz` on Linux with the matching line. Substitute the filename you chose.

```text
f093f29cc517772df24dc036e6fc45b81973fcb21716b0040e660da358f653ed  box.txz
b792ebb0ca68f390213e53100f3575d66227c5403913d7c7764a7a0a94c245a1  desktop.txz
475013a3b692ff3096d0f5dfacea8746e62c61668797273c1f9012662e9ede29  mobile.txz
```

[Download all three checksums](https://antigma.clnk.dev/sources.sha256)

</details>

Run `tar -xf desktop.txz` with your filename, then open the README in the extracted folder. On Linux, `tar` may need `xz`. The app checks install dependencies and run project scripts.

## Work on one app

[GitHub forks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/about-forks) include the repository. [Fork Ante Apps](https://github.com/il-figlio/ante-apps/fork) once to contribute. Use your fork’s clone URL below, or keep the public URL to explore the code.

```sh
git clone --filter=blob:none --sparse https://github.com/il-figlio/ante-apps.git
cd ante-apps
```

Pick one block. [Sparse checkout](https://git-scm.com/docs/git-sparse-checkout) limits the files on disk. Git still tracks the full project. Keep the paths as shown.

### Desktop

Node.js 22.23.3 and npm 10. Desktop needs the shared identity, model and connection packages.

```sh
git sparse-checkout set scripts apps/ante-desktop packages/ante-identity packages/ante-models \
  packages/mobile-link
npm run check:desktop
```

### Mobile

Node.js 22.23.3 and npm 10. Mobile shares identity, release notes and the [Rust connection package](packages/mobile-link/README.md) with Desktop. Its permission test also reads a Desktop source file. You can skip the Desktop UI.

```sh
git sparse-checkout set scripts apps/ante-mobile packages/ante-identity packages/mobile-link \
  apps/ante-desktop/scripts apps/ante-desktop/src-tauri apps/ante-desktop/licenses
npm run check:mobile
```

### Box

Node.js 24 and npm on macOS or Linux. Box has its own host and Rust workspace, and shares the connection package.

```sh
git sparse-checkout set scripts apps/ante-box packages/mobile-link
npm run check:box
```

### Start an independent project

For a fresh history, start from a clean, freshly cloned sparse checkout. Run the following commands **before editing**. Use a new destination. The example uses the Mobile selection above.

```sh
mkdir ../ante-mobile-source &&
  git checkout-index --all --prefix=../ante-mobile-source/ &&
  (cd ../ante-mobile-source && git init -b main)
```

This copies the selected tracked files, including shared inputs, root checks and license notices. It leaves Git history and installed dependencies behind. Use the matching `check:mobile`, `check:desktop` or `check:box` command. Some root scripts and guide links refer to files outside this selection. The new project has no GitHub fork relationship.

For pull requests, stay in the original fork. Run `git sparse-checkout disable` in that checkout to restore all files before running repository-wide checks or building the browser preview.

## Local checks

Run these commands from the repository root. Use Node.js 22.23.3 and npm 10 for Desktop, Mobile and Web. Use Node.js 24 for the [Box host](apps/ante-box/README.md). Each app check installs dependencies using its own lockfile. A dependency update should include a matching lockfile and any necessary changes to attribution.

| Command | Coverage |
| --- | --- |
| `npm test` | Layout, locked npm inputs, versions, notes, privacy text and notices. No install required |
| `npm run check:desktop` | Client and host types, focused delivery tests, web and host builds, both shared packages |
| `npm run check:mobile` | Both changelogs, TypeScript, lint, Vitest and notice tests |
| `npm run check:box` | Host types and build, then a local socket test with a simulated provider |
| `npm run check:link` | Connection package shared by Desktop, Mobile and Box. Needs Rust |
| `npm run build:web` | Browser preview, bundled notices, entry points and Mobile input checks |
| `npm run check:web` | Check the existing preview after a build |

If either changelog changes, run `npm --prefix apps/ante-mobile run changelog` and review both generated JSON files. Use `npm run check:notes` to check for stale output without writing files.

For a new model, check the provider’s own identifier, the subscription and API key paths, the display name and icon, and the model the agent actually uses. Do not infer availability from a label in the picker. The [model package](packages/ante-models/README.md) describes its data and tests.

## Desktop and shared packages

After `npm run check:desktop`, use `npm --prefix apps/ante-desktop run test:web:all` for all included web tests. External accounts and live model sessions stay off by default. From `apps/ante-desktop`, rerun just the shared tests with the same dependencies.

```sh
node_modules/.bin/vitest run --root ../../packages/ante-identity
node_modules/.bin/vitest run --root ../../packages/ante-models
```

The Mobile notes generator imports [Desktop’s changelog reader](apps/ante-desktop/scripts/changelog.mjs). Keep both changelogs in their respective directories.

## Browser changes

Use the [browser preview](apps/web/README.md) for interface changes. From the repository root, `npm run check:web` checks the generated pages, local links, notices and Mobile input hashes. Inside Desktop, the same script name refers to types and focused delivery tests.

- [Desktop tasks](apps/web/app/main.tsx) exercise the React interface through an in-memory adapter. Update their selectors if a component changes.
- [Mobile](apps/web/phone) bundles selected screens. The build checks its source inputs and generates a dependency and license inventory.
- [Desktop notices](apps/web/desktop-notices.json) pin the files used by the preview. Review them against the dependency inventory when the lockfile or notices change.

Try both approval outcomes, switch workspaces, move a ticket and check the draft. Check the permission choices, account labels, Mobile diff and restart action. Review the Box requirements and bundled notices.

## Native and distribution limits

- **Desktop** targets Apple silicon. The debug build uses an ICNS icon. The snapshot omits release configuration, updater keys, optional authoring material, model weights and signed artifacts. Some native identity and updater tests need omitted fixtures.
- **Mobile** omits distribution workflows, signing configuration, internal profiling, device fixtures and cross-product tests that require a separate host. Native builds, physical pairing and Android behavior need separate verification. Before distribution, replace the reserved address `support@example.invalid` in the installer request and privacy notice. Verify the publisher, contact and bundled copy of the [draft privacy policy](apps/ante-mobile/docs/PRIVACY.md).
- **Box** omits the installer, runtime downloads, deployment configuration and signing material. The omitted identity fixture is used by upstream Rust tests. Neither Linux build target requires it.

## Changes and evidence

Distinguish a browser walkthrough, a simulated host and a physical device. For a paired send, check the reply on both screens, reconnect and verify that the message did not appear twice. For interface changes, check a narrow window, keyboard navigation and both color schemes.

Keep existing compatibility data and notices intact. Use fictional examples. Exclude local workspace paths, personal data, invitations, account details, signing settings and build products from patches and screenshots. Avoid using a developer build alongside a production profile on the same account. Review the [Desktop](apps/ante-desktop/README.md), [Mobile](apps/ante-mobile/README.md) or [Box](apps/ante-box/README.md) guide before building.
