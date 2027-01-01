# Contributing

Keep the app directories together. Desktop and Mobile import shared packages by relative path. Mobile also checks Desktop’s transport contract and generates release notes from both changelogs. Box keeps a separate host and Rust workspace while its Linux behavior is under test.

## Local checks

Run commands from the repository root. Use `npm --prefix apps/ante-desktop run test:web:all` after the focused Desktop check for all included web tests. Use npm with each app’s own lockfile. A dependency update should include a matching lockfile and any necessary changes to attribution.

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

## Changes and evidence

Start with a small reproduction. Record the platform, relevant version and what a person should see. Distinguish a browser walkthrough, a simulated host and a physical device. For a paired send, check the reply on both screens, reconnect and verify that the message did not appear twice. For interface changes, check a narrow window, keyboard navigation and both color schemes.

Keep existing compatibility data and notices intact. Use fictional examples. Exclude local workspace paths, personal data, invitations, account details, signing settings and build products from patches and screenshots. Avoid using a developer build alongside a production profile on the same account. See each app’s native prerequisites before building.
