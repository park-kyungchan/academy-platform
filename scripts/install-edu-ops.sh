#!/usr/bin/env bash
# Installs the root front of edu-ops: a small wrapper that runs the installed release bundle
# (/opt/edu-ops/current/edu-ops.mjs, made by modules/academy-workbench/tools/edu-ops/scripts/install-worker.sh),
# the same bundle the uid 10000 worker runs. It never points at a Git checkout, so a pull or a branch
# switch in a checkout does not change the installed CLI (installed = merged).
#   scripts/install-edu-ops.sh [<target bin>] [<bundle>]
set -euo pipefail

TARGET_BIN="${1:-/usr/local/bin/edu-ops}"
BUNDLE="${2:-/opt/edu-ops/current/edu-ops.mjs}"
BUN_BIN="${EDU_OPS_BUN_BIN:-/usr/local/bin/bun}"

case "$BUNDLE" in
  /*) ;;
  *) echo "edu_ops_bundle_not_absolute: $BUNDLE" >&2; exit 2 ;;
esac
[ -f "$BUNDLE" ] || { echo "edu_ops_bundle_missing: $BUNDLE (run install-worker.sh as root)" >&2; exit 2; }
[ -x "$BUN_BIN" ] || { echo "bun_missing: $BUN_BIN" >&2; exit 2; }

mkdir -p "$(dirname "$TARGET_BIN")"
tmp="$TARGET_BIN.tmp.$$"
trap 'rm -f "$tmp"' EXIT
printf '#!/bin/sh\n# Installed by scripts/install-edu-ops.sh: runs the installed edu-ops release bundle.\nexec %s --no-env-file %s "$@"\n' "$BUN_BIN" "$BUNDLE" >"$tmp"
chmod 0755 "$tmp"
"$tmp" --version >/dev/null
mv -f "$tmp" "$TARGET_BIN"
trap - EXIT
echo "installed: $TARGET_BIN -> $BUNDLE"
