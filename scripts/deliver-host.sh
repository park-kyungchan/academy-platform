#!/usr/bin/env bash
# Build and atomically install host binaries (`edu`, `edu-academy-memory`) and optionally refill the Bun cache.
#   scripts/deliver-host.sh [--root <dir>] [--cache <dir>] [--no-build]
#   scripts/deliver-host.sh --undo [--root <dir>]
set -euo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "$(realpath "$0")")/.." && pwd -P)
BINS=(edu edu-academy-memory)
DISK_FLOOR_MIB=10240

usage="usage: scripts/deliver-host.sh [--root <dir>] [--cache <dir>] [--no-build] | --undo [--root <dir>]"
root="/usr/local/bin"
cache_arg=""
no_build=0
undo=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --root)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "$usage" >&2; exit 2; }
      root=$2
      shift 2
      ;;
    --cache)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "$usage" >&2; exit 2; }
      cache_arg=$2
      shift 2
      ;;
    --no-build)
      no_build=1
      shift
      ;;
    --undo)
      undo=1
      shift
      ;;
    *)
      echo "$usage" >&2
      exit 2
      ;;
  esac
done

while [[ "$root" != / && "$root" == */ ]]; do
  root=${root%/}
done
[ -n "$root" ] || { echo "$usage" >&2; exit 2; }

if [ "$undo" -eq 1 ] && { [ -n "$cache_arg" ] || [ "$no_build" -eq 1 ]; }; then
  echo "$usage" >&2
  exit 2
fi

sha256_of() {
  sha256sum "$1" | cut -d' ' -f1
}

check_health() {
  local bin=$1 name=$2 out rc=0
  out=$("$bin" --version 2>/dev/null) || rc=$?
  [ "$rc" -eq 0 ] || return 1
  [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] || return 1
  case "$out" in
    "$name "*) [ -n "${out#"$name "}" ] || return 1 ;;
    *) return 1 ;;
  esac
}

if [ "$undo" -eq 1 ]; then
  restored=0
  for name in "${BINS[@]}"; do
    dst="$root/$name"
    prev="$dst.prev"
    tmp_restore="$dst.undo.$$"
    [ -f "$prev" ] && [ ! -L "$prev" ] || continue
    prev_sha=$(sha256_of "$prev")
    install -m 0755 -- "$prev" "$tmp_restore"
    tmp_sha=$(sha256_of "$tmp_restore")
    if [ "$prev_sha" != "$tmp_sha" ]; then
      rm -f -- "$tmp_restore"
      echo "sha256_mismatch@deliver-host.sh:$LINENO: $prev" >&2
      exit 1
    fi
    mv -f -- "$tmp_restore" "$dst"
    rm -f -- "$prev"
    echo "deliver-host: restored $dst from $prev"
    restored=$((restored + 1))
  done
  if [ "$restored" -eq 0 ]; then
    echo "deliver-host: nothing to restore in $root" >&2
    exit 1
  fi
  exit 0
fi

# Startup recovery: restore .prev if <name> is missing, and clear stale staging files.
if [ -d "$root" ]; then
  for name in "${BINS[@]}"; do
    dst="$root/$name"
    prev="$dst.prev"
    rm -f -- "$dst.new" "$dst.prev.tmp" "$dst.recover"
    if [ ! -e "$dst" ] && [ ! -L "$dst" ] && [ -f "$prev" ] && [ ! -L "$prev" ]; then
      install -m 0755 -- "$prev" "$dst.recover"
      mv -f -- "$dst.recover" "$dst"
      echo "deliver-host: recovered missing $dst from $prev"
    fi
  done
fi

if [ "$no_build" -eq 0 ]; then
  free=$(df -BM --output=avail "$REPO_ROOT" | tail -n 1 | tr -dc 0-9)
  if [ "$free" -lt "$DISK_FLOOR_MIB" ]; then
    echo "disk_floor@deliver-host.sh:$LINENO: ${free} MiB free, ${DISK_FLOOR_MIB} needed" >&2
    exit 3
  fi
  lock=${HOST_CARGO_LOCK:-/var/lib/agent-platform/build.lock}
  export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
  if [ "${CI:-}" != true ] && { [ -e "$lock" ] || mkdir -p -- "$(dirname "$lock")" 2>/dev/null; }; then
    (cd "$REPO_ROOT" && flock "$lock" cargo build --release --locked -p edu -p edu-academy-memory)
  else
    (cd "$REPO_ROOT" && cargo build --release --locked -p edu -p edu-academy-memory)
  fi
fi

target_dir="${CARGO_TARGET_DIR:-$REPO_ROOT/target}"
for name in "${BINS[@]}"; do
  src="$target_dir/release/$name"
  if [ ! -f "$src" ] || [ ! -x "$src" ]; then
    echo "binary_missing@deliver-host.sh:$LINENO: $src" >&2
    exit 1
  fi
done

mkdir -p -- "$root"

updated_bins=()
rollback() {
  local name dst prev
  for name in "${updated_bins[@]:-}"; do
    [ -n "$name" ] || continue
    dst="$root/$name"
    prev="$dst.prev"
    rm -f -- "$dst.new" "$dst.prev.tmp"
    if [ -f "$prev" ] && [ ! -L "$prev" ]; then
      install -m 0755 -- "$prev" "$dst.recover"
      mv -f -- "$dst.recover" "$dst"
      echo "deliver-host: rolled back $dst from $prev" >&2
    else
      rm -f -- "$dst"
      echo "deliver-host: removed failed fresh install $dst" >&2
    fi
  done
}

for name in "${BINS[@]}"; do
  src="$target_dir/release/$name"
  dst="$root/$name"
  new="$dst.new"
  prev="$dst.prev"

  src_sha=$(sha256_of "$src")
  if [ -f "$dst" ] && [ ! -L "$dst" ]; then
    dst_sha=$(sha256_of "$dst")
    if [ "$src_sha" = "$dst_sha" ] && check_health "$dst" "$name"; then
      echo "deliver-host: $name: up-to-date"
      continue
    fi
  fi

  install -m 0755 -- "$src" "$new"
  if [ "$(sha256_of "$new")" != "$src_sha" ]; then
    rm -f -- "$new"
    echo "sha256_mismatch@deliver-host.sh:$LINENO: $new" >&2
    rollback
    exit 1
  fi

  if [ -f "$dst" ] || [ -L "$dst" ]; then
    cur_sha=$(sha256_of "$dst")
    install -m 0755 -- "$dst" "$prev.tmp"
    if [ "$(sha256_of "$prev.tmp")" != "$cur_sha" ]; then
      rm -f -- "$new" "$prev.tmp"
      echo "sha256_mismatch@deliver-host.sh:$LINENO: $prev.tmp" >&2
      rollback
      exit 1
    fi
    mv -f -- "$prev.tmp" "$prev"
  fi

  mv -f -- "$new" "$dst"
  updated_bins+=("$name")

  if ! check_health "$dst" "$name"; then
    echo "health_check_failed@deliver-host.sh:$LINENO: $dst --version" >&2
    rollback
    exit 1
  fi
  echo "deliver-host: installed $dst ($("$dst" --version))"
done

cache_dir="${cache_arg:-${BUN_INSTALL_CACHE_DIR:-}}"
if [ -n "$cache_dir" ]; then
  command -v bun >/dev/null || { echo "bun_missing@deliver-host.sh:$LINENO: bun is not on PATH" >&2; exit 4; }
  mkdir -p -- "$cache_dir"
  export BUN_INSTALL_CACHE_DIR="$cache_dir"
  prune=(\( -path ./imported -o -path ./.git -o -path ./target -o -name node_modules \) -prune)
  while IFS= read -r lockfile; do
    dir=$(dirname "$lockfile")
    dir=${dir#./}
    (cd "$REPO_ROOT/$dir" && bun install --frozen-lockfile --ignore-scripts </dev/null)
    echo "deliver-host: bun cache refilled for $dir"
  done < <(cd "$REPO_ROOT" && find . "${prune[@]}" -o -type f -name bun.lock -print | LC_ALL=C sort)
fi

echo "deliver-host: ok"
