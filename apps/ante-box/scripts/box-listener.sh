#!/bin/bash
# Builds the Ante Box pairing service and command wrapper for Linux x86_64, glibc 2.31 and later, on a Mac or
# on Linux, and prints their folder. Needs cargo-zigbuild, zig and the Rust target
# x86_64-unknown-linux-gnu. Other examples to build with it can be given as arguments.
set -euo pipefail
cd "$(dirname "$0")/.."
target=x86_64-unknown-linux-gnu
# Without this the program would name the folders of whoever built it.
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src --remap-path-prefix=$(rustc --print sysroot)=/rust"
examples=(--example ante-box-pair)
for name in "$@"; do examples+=(--example "$name"); done
cargo-zigbuild zigbuild --release --locked --target $target.2.31 -p ante-desktop-mobile-link "${examples[@]}" >&2
cargo-zigbuild zigbuild --release --locked --target $target.2.31 -p ante-box-shell >&2
echo "${CARGO_TARGET_DIR:-$PWD/target}/$target/release"
