#!/usr/bin/env bash
# Thin installer for CLI-agnostic `edu-ops` binary symlink.
set -euo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd)"
TARGET_BIN="${1:-/usr/local/bin/edu-ops}"
SOURCE_BIN="$REPO_ROOT/modules/academy-workbench/tools/edu-ops/bin/edu-ops"

if [ ! -x "$SOURCE_BIN" ]; then
  echo "edu_ops_source_missing: $SOURCE_BIN" >&2
  exit 2
fi

mkdir -p "$(dirname "$TARGET_BIN")"
ln -sfn "$SOURCE_BIN" "$TARGET_BIN"
echo "installed: $TARGET_BIN -> $SOURCE_BIN"
"$TARGET_BIN" --version
