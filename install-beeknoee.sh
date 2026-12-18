#!/usr/bin/env bash
# Beeknoee one-liner installer (macOS / Linux).
# Usage: BEEKNOEE_API_KEY="sk-bee-..." bash -c "curl -fsSL https://github.com/vodacthe/agy-xingchi/releases/latest/download/install-beeknoee.sh | bash"
set -euo pipefail
tmp=$(mktemp "${TMPDIR:-/tmp}/agy-xingchi-install.XXXXXX.sh")
trap 'rm -f "$tmp"' EXIT
curl -fsSL https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.sh -o "$tmp"
args=(--provider beeknoee)
if [ -n "${BEEKNOEE_API_KEY:-}" ]; then args+=(--api-key "$BEEKNOEE_API_KEY"); fi
args+=("$@")
bash "$tmp" "${args[@]}"
