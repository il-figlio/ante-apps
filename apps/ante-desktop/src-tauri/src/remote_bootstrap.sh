set -eu
umask 077
BASE="$HOME/.ante-host"
ENTRY="$BASE/bin/ante-host"
VERSION=@@VERSION@@
# The desktop uploads its own host package over SSH before running this
# script; nothing is downloaded here. Empty values mean nothing was uploaded.
PACKAGE_FILE=@@PACKAGE_FILE@@
PACKAGE_SHA256=@@PACKAGE_SHA256@@
UPLOAD_NAME=@@UPLOAD_NAME@@
UPLOAD_DIR="$BASE/upload"
EXISTED=0
[ -x "$ENTRY" ] && EXISTED=1
FORCE_UPGRADE=${ANTE_DESKTOP_HOST_FORCE_UPGRADE:-0}
HOST_PORT=${ANTE_DESKTOP_HOST_PORT:-3774}

if [ ! -x "$ENTRY" ] || [ "$FORCE_UPGRADE" = 1 ]; then
  case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) echo 'Ante Host supports Linux and macOS.' >&2; exit 1 ;; esac
  case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) echo 'Unsupported host architecture.' >&2; exit 1 ;; esac
  FILE="ante-host-$OS-$ARCH.tar.gz"
  [ -n "$UPLOAD_NAME" ] || { echo 'Ante Host is not installed and no package was uploaded. Reconnect to retry.' >&2; exit 1; }
  [ "$PACKAGE_FILE" = "$FILE" ] || { echo "The uploaded Ante Host package ($PACKAGE_FILE) does not match this machine ($FILE)." >&2; exit 1; }
  mkdir -p "$BASE/runtime" "$BASE/bin"
  TMP=$(mktemp -d "$BASE/runtime/.install.XXXXXXXX")
  trap 'rm -rf "$TMP"; rm -f "$UPLOAD_DIR/$UPLOAD_NAME"' EXIT
  trap 'exit 130' HUP INT TERM
  [ -f "$UPLOAD_DIR/$UPLOAD_NAME" ] || { echo 'The uploaded Ante Host package is missing. Reconnect to retry.' >&2; exit 1; }
  mv "$UPLOAD_DIR/$UPLOAD_NAME" "$TMP/$FILE"
  EXPECTED=$PACKAGE_SHA256
  case "$EXPECTED" in *[!0-9a-f]*|'') echo 'Invalid host package checksum.' >&2; exit 1 ;; esac
  [ "${#EXPECTED}" -eq 64 ] || { echo 'Invalid host package checksum.' >&2; exit 1; }
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$TMP/$FILE" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP/$FILE" | awk '{print $1}')
  else
    echo 'Install shasum or sha256sum on this host and reconnect.' >&2; exit 1
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || { echo 'Ante Host package checksum mismatch.' >&2; exit 1; }
  mkdir "$TMP/unpacked"
  tar -xzf "$TMP/$FILE" -C "$TMP/unpacked"
  [ "$("$TMP/unpacked/ante-host" --version)" = "$VERSION" ] || { echo 'Ante Host version mismatch.' >&2; exit 1; }
  DEST="$BASE/runtime/$VERSION-$OS-$ARCH-$(basename "$TMP")"
  # Concurrent installations never replace a directory used by a running host.
  mv "$TMP/unpacked" "$DEST"
  [ "$("$DEST/ante-host" --version)" = "$VERSION" ] || exit 1
  # Keep a real wrapper (rather than a symlink): it resolves the packaged Node
  # relative to the versioned executable, not this bin directory.
  printf '%s\n' "$DEST" > "$TMP/runtime-path"
  mv "$TMP/runtime-path" "$BASE/runtime-path"
  cat > "$TMP/launcher" <<'SH'
#!/bin/sh
set -eu
BASE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
RUNTIME=$(cat "$BASE/runtime-path")
exec "$RUNTIME/ante-host" "$@"
SH
  chmod 700 "$TMP/launcher"
  mv "$TMP/launcher" "$ENTRY"
fi

# A package uploaded for an install that turned out to be unnecessary.
[ -z "$UPLOAD_NAME" ] || rm -f "$UPLOAD_DIR/$UPLOAD_NAME"
if [ "$EXISTED" = 1 ] && [ "$FORCE_UPGRADE" = 1 ]; then
  "$ENTRY" service uninstall >/dev/null
fi
"$ENTRY" service install --port "$HOST_PORT" >/dev/null
"$ENTRY" connection-info
