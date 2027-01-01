# Contributing

[Check existing issues](https://github.com/il-figlio/ante-apps/issues) before filing a bug. Include the platform, app version, steps, actual result and expected result. For changes to a screen, include a screenshot using fictional data.

Keep the app directories together. Desktop and Mobile import shared packages by relative path. Mobile also checks Desktop’s transport contract and generates release notes from both changelogs. Box keeps a separate host and Rust workspace while its Linux behavior is under test.

## Local checks

Run these commands from the repository root. Use Node.js 22.23.3 and npm 10 for Desktop, Mobile and Web. Use Node.js 24 for the [Box host](apps/ante-box/README.md). Each app check installs dependencies using its own lockfile. A dependency update should include a matching lockfile and any necessary changes to attribution.

| Command | Coverage |
| --- | --- |
| `npm test` | Layout, locked npm inputs, versions, notes, privacy text and notices. No install required |
| `npm run check:desktop` | Client and host types, focused delivery tests, web and host builds, both shared packages |
| `npm run check:mobile` | Both changelogs, TypeScript, lint, Vitest and notice tests |
| `npm run check:box` | Host types and build, then a local socket test with a simulated provider |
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
