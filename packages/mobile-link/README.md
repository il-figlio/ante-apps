# mobile-link

The encrypted connection between Ante Mobile and a host. All three apps build this one copy.

| App | How it uses the crate |
| --- | --- |
| [Desktop](../../apps/ante-desktop/src-tauri/Cargo.toml) | Cargo path dependency, serves paired phones |
| [Box](../../apps/ante-box/crates/box-pair/Cargo.toml) | Cargo path dependency, serves paired phones and one-time codes |
| [Mobile](../../apps/ante-mobile/scripts/build-native-link.mjs) | Native library for iOS and Android, built with the lockfile in this folder |

From the repository root, run its tests with Rust installed.

```sh
npm run check:link
```

One test compares the security words with [Mobile's list](../../apps/ante-mobile/src/features/connection/phraseWords.ts), so keep `apps/ante-mobile` in a sparse checkout. The saved-identity test needs a fixture with a private key. The public source omits it, and the test reports that it was skipped.

After a dependency change, update the lockfiles here, in `apps/ante-desktop` and in `apps/ante-box`.
