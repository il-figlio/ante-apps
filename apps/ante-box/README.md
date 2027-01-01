# Ante Box

Experimental developer source for the 0.17.1 Node host and Linux companion programs.
The host talks to a local pairing process. The test uses a fake provider, a temporary
SQLite database and a Unix socket. It needs no phone or provider account.

<p align="center">
  <img src="../../docs/images/box-connection.png" width="364" alt="An iPhone reaches the Linux host over Tailscale">
</p>

## Check the host

Use Node.js 24 and npm on macOS or Linux. From this directory run

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run host:build
npm test
```

The host bundle, provider guard and command shim are written under `build/host/`.
The build type-checks the host before bundling it. Run `npm run typecheck` for a quick check.

## Build the Linux companions

Install Rust, cargo-zigbuild and Zig. Add the Rust target and run the build from this directory.

```sh
rustup target add x86_64-unknown-linux-gnu
npm run build:linux
```

The script targets x86-64 Linux with glibc 2.31 or newer. It prints the release
directory containing `examples/ante-box-pair` and `ante-box-shell`.

This source tree omits deployment configuration, installer, runtime downloads,
signing material and the legacy identity fixture used only by upstream Rust tests.
The two Linux build targets do not need that fixture. The host and companions
alone do not set up a working machine. Use the socket test for local development.
