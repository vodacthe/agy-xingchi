#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required." >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found v$NODE_MAJOR)." >&2
  exit 1
fi

REPO="vodacthe/agy-xingchi"
VERSION="${AGY_XINGCHI_VERSION:-latest}"
if [ "$VERSION" = "latest" ]; then
  URL="https://github.com/$REPO/releases/latest/download/agy-xingchi-bundle.tar.gz"
else
  URL="https://github.com/$REPO/releases/download/$VERSION/agy-xingchi-bundle.tar.gz"
fi

INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/agy-xingchi/app"
BIN_DIR="$HOME/.local/bin"
TMP_ARCHIVE=$(mktemp "${TMPDIR:-/tmp}/agy-xingchi.XXXXXX.tar.gz")
TMP_EXTRACT=$(mktemp -d "${TMPDIR:-/tmp}/agy-xingchi.XXXXXX")
trap 'rm -rf "$TMP_ARCHIVE" "$TMP_EXTRACT"' EXIT

echo "Downloading agy-xingchi ($VERSION)..."
curl -fsSL "$URL" -o "$TMP_ARCHIVE"
tar -xzf "$TMP_ARCHIVE" -C "$TMP_EXTRACT"

if [ -f "$TMP_EXTRACT/bin/agy-xingchi.mjs" ]; then
  node "$TMP_EXTRACT/bin/agy-xingchi.mjs" proxy stop >/dev/null 2>&1 || true
fi
rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$BIN_DIR"
cp -R "$TMP_EXTRACT/." "$INSTALL_DIR/"
tar -xzf "$TMP_ARCHIVE" -C "$INSTALL_DIR"
chmod +x "$INSTALL_DIR/bin/agy-xingchi.mjs"
ln -sf "$INSTALL_DIR/bin/agy-xingchi.mjs" "$BIN_DIR/agy-xingchi"

export PATH="$BIN_DIR:$PATH"
exec "$BIN_DIR/agy-xingchi" install "$@"
