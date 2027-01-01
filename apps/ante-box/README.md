# Ante Box

An experimental Linux host for [Ante Mobile](../ante-mobile/README.md). Your checkout and agent stay on a machine you manage. The iPhone connects over Tailscale.

**The installer is in private testing.** You can run a local reply test today. It needs no phone, Linux server or provider account.

**[Download Box source](https://antigma.clnk.dev/box.txz)** · 699 KB · [Verify and extract](../../CONTRIBUTING.md#download-source-without-git)

```sh
curl -fO https://antigma.clnk.dev/box.txz
```

## Test a host restart

The host finishes reading a file but the agent sends no answer. After a restart, should the phone report a reply?

The [reply test](host/box-reply.test.ts) checks that the host still reports `reply: missing`. It catches duplicate work on retry and checks that the next complete response gets `reply: present`.

Use **Node.js 24** and npm on macOS or Linux. Switch from the Node 22 environment used for Desktop and Mobile. From the extracted folder or [Box checkout](../../CONTRIBUTING.md#box), run the following command.

```sh
npm run check:box
```

[![Local check output showing the Box host build and one passing reply test](../../docs/tours/box-test.png)](../../docs/tours/box-test.png)

<details>
<summary>Replay the test output · 9 seconds</summary>

![Abbreviated output from the local host check with a simulated provider and temporary database.](../../docs/tours/box.gif)

[Open the replay](../../docs/tours/box.gif)

</details>

The check installs locked dependencies, builds the host and exercises a Unix socket with a temporary SQLite database and a simulated provider. It leaves the machine without a running Box service.

For the planned iPhone connection and Linux requirements, [build the browser preview](../web/README.md) from a full checkout. Choose **Box** and expand **What do I need for the trial?**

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

The [build script](scripts/box-listener.sh) targets x86-64 Linux with glibc 2.31 or newer. It prints the directory containing `examples/ante-box-pair` and `ante-box-shell`. These binaries alone cannot run a Box. The deployment runtime, installer and host setup are outside this source preview.

[Source limits](../../CONTRIBUTING.md) · [License](LICENSE) · [Notice](NOTICE)
