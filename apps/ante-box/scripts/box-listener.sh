#!/bin/bash
# Builds the Ante Box pairing service and command wrapper for Linux x86_64, glibc 2.31 and later, on a Mac or
# on Linux, and prints their folder. Needs cargo-zigbuild, zig and the Rust target
# x86_64-unknown-linux-gnu.
set -euo pipefail
cd "$(dirname "$0")/.."
target=x86_64-unknown-linux-gnu
# Without this the program would name the folders of whoever built it.
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src --remap-path-prefix=$(cd ../../packages/mobile-link && pwd)=/mobile-link --remap-path-prefix=$(rustc --print sysroot)=/rust"
cargo-zigbuild zigbuild --release --locked --target $target.2.31 -p ante-box-pair >&2
cargo-zigbuild zigbuild --release --locked --target $target.2.31 -p ante-box-shell >&2
echo "${CARGO_TARGET_DIR:-$PWD/target}/$target/release"
