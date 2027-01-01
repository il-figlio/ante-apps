# Ante Box

**Experimental Linux host for [Ante Mobile](../ante-mobile/README.md).** Box keeps the checkout and the agent on a Linux machine you manage. An iPhone connects to it over Tailscale. The installer is in private testing.

<p align="center">
  <img src="../../docs/images/box-connection.png" width="364" alt="Connection from an iPhone over Tailscale to a Linux machine">
</p>

## Did the agent actually reply?

A host can accept a request and finish a tool call without producing an answer. [The local test](host/box-reply.test.ts) follows a phone request across a host restart. It checks that a retry avoids duplicate work and that a missing or partial reply stays distinguishable from a complete one.

With Node.js 24 and npm on macOS or Linux, run this from the repository root.

```sh
npm run check:box
```

This installs locked dependencies, builds the host and runs the test with a simulated provider, a temporary SQLite database and a Unix socket. You need neither a phone nor a provider account.

## Develop the host

In `apps/ante-box`, after the first check, run `npm run typecheck` for a quick check or use the following commands to rebuild and retest.

```sh
npm run host:build
npm test
```

The host bundle, provider guard and command shim go in `build/host/`.

## Build the Linux companions

Install Rust, cargo-zigbuild and Zig on macOS or Linux. From `apps/ante-box`, add the target and build.

```sh
rustup target add x86_64-unknown-linux-gnu
npm run build:linux
```

The [build script](scripts/box-listener.sh) targets x86-64 Linux with glibc 2.31 or newer. It prints the directory containing `examples/ante-box-pair` and `ante-box-shell`. A working deployment also needs a runtime, installation and host configuration.

[Source limits](../../CONTRIBUTING.md) · [License](LICENSE) · [Notice](NOTICE)
