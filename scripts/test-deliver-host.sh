#!/usr/bin/env bash
# Tests scripts/deliver-host.sh in a scratch temporary directory without root or host mutation:
# forward install, idempotency, failed-readback auto-rollback, startup .prev recovery, and --undo.
set -euo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "$(realpath "$0")")/.." && pwd -P)
DELIVER="$REPO_ROOT/scripts/deliver-host.sh"

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

unset BUN_INSTALL_CACHE_DIR CARGO_TARGET_DIR

fail() {
  echo "test-deliver-host: FAILED: $*" >&2
  exit 1
}

sha() {
  sha256sum "$1" | cut -d' ' -f1
}

write_stub() {
  local path=$1 version_out=$2 exit_code=${3:-0}
  mkdir -p -- "$(dirname "$path")"
  cat > "$path" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then
  printf '%s\n' "$version_out"
  exit $exit_code
fi
exit 0
EOF
  chmod 0755 "$path"
}

target="$tmp/target"
root="$tmp/bin"

# 1. Usage errors and missing release binaries.
rc=0
"$DELIVER" --bogus >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] || fail "expected exit 2 on unknown option, got $rc"

rc=0
"$DELIVER" --undo --no-build --root "$root" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] || fail "expected exit 2 on --undo + --no-build, got $rc"

rc=0
CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] || fail "expected non-zero when release binaries are missing"

# 2. Fresh forward install (v1).
write_stub "$target/release/edu" "edu 0.0.0-v1"
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-v1"

CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null
[ "$("$root/edu" --version)" = "edu 0.0.0-v1" ] || fail "v1 edu version mismatch"
[ "$("$root/edu-academy-memory" --version)" = "edu-academy-memory 0.0.0-v1" ] || fail "v1 memory version mismatch"
[ ! -e "$root/edu.prev" ] || fail "fresh install should not create edu.prev"
[ ! -e "$root/edu.new" ] || fail "stale edu.new left behind"

edu_v1_sha=$(sha "$root/edu")
mem_v1_sha=$(sha "$root/edu-academy-memory")

# 3. Upgrade forward install (v1 -> v2).
write_stub "$target/release/edu" "edu 0.0.0-v2"
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-v2"

CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null
[ "$("$root/edu" --version)" = "edu 0.0.0-v2" ] || fail "v2 edu version mismatch"
[ "$("$root/edu-academy-memory" --version)" = "edu-academy-memory 0.0.0-v2" ] || fail "v2 memory version mismatch"
[ "$(sha "$root/edu.prev")" = "$edu_v1_sha" ] || fail "edu.prev does not match v1"
[ "$(sha "$root/edu-academy-memory.prev")" = "$mem_v1_sha" ] || fail "edu-academy-memory.prev does not match v1"

edu_v2_sha=$(sha "$root/edu")
mem_v2_sha=$(sha "$root/edu-academy-memory")

# 4. Idempotency: re-running with v2 keeps v2 installed and preserves v1 in .prev.
out=$(CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build)
grep -q "deliver-host: edu: up-to-date" <<<"$out" || fail "expected edu up-to-date line"
grep -q "deliver-host: edu-academy-memory: up-to-date" <<<"$out" || fail "expected edu-academy-memory up-to-date line"
[ "$(sha "$root/edu")" = "$edu_v2_sha" ] || fail "idempotent run changed edu"
[ "$(sha "$root/edu.prev")" = "$edu_v1_sha" ] || fail "idempotent run overwrote edu.prev"
[ "$(sha "$root/edu-academy-memory.prev")" = "$mem_v1_sha" ] || fail "idempotent run overwrote memory.prev"

# 5. Failed-readback auto-rollback: edu v3 passes, edu-academy-memory fails readback -> both revert to v2.
write_stub "$target/release/edu" "edu 0.0.0-v3"
write_stub "$target/release/edu-academy-memory" "wrong-package 0.0.0-bad"

rc=0
CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "expected exit 1 on failed health readback, got $rc"
[ "$("$root/edu" --version)" = "edu 0.0.0-v2" ] || fail "edu did not roll back to v2"
[ "$("$root/edu-academy-memory" --version)" = "edu-academy-memory 0.0.0-v2" ] || fail "memory did not roll back to v2"
[ "$(sha "$root/edu")" = "$edu_v2_sha" ] || fail "edu sha mismatch after rollback"
[ "$(sha "$root/edu-academy-memory")" = "$mem_v2_sha" ] || fail "memory sha mismatch after rollback"
[ ! -e "$root/edu.new" ] && [ ! -e "$root/edu-academy-memory.new" ] || fail "stale .new after rollback"

# Also test non-zero --version exit code triggering rollback.
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-bad" 7
write_stub "$target/release/edu" "edu 0.0.0-v2"
rc=0
CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "expected exit 1 on non-zero --version, got $rc"
[ "$(sha "$root/edu-academy-memory")" = "$mem_v2_sha" ] || fail "memory sha mismatch after exit-code rollback"

# 6. Startup recovery when <name> is missing and <name>.prev exists.
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-v2"
rm -f -- "$root/edu"
out=$(CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build)
grep -q "deliver-host: recovered missing $root/edu from $root/edu.prev" <<<"$out" || fail "expected startup recovery line"
[ "$("$root/edu" --version)" = "edu 0.0.0-v2" ] || fail "startup recovery + install did not restore edu v2"

# 7. --undo restores .prev (v1) over current (v2), and second --undo exits 1.
# Reset .prev to v1 cleanly by installing v1 then v2 first.
write_stub "$target/release/edu" "edu 0.0.0-v1"
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-v1"
CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null
write_stub "$target/release/edu" "edu 0.0.0-v2"
write_stub "$target/release/edu-academy-memory" "edu-academy-memory 0.0.0-v2"
CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" --no-build >/dev/null

"$DELIVER" --undo --root "$root" >/dev/null
[ "$(sha "$root/edu")" = "$edu_v1_sha" ] || fail "--undo did not restore edu v1"
[ "$(sha "$root/edu-academy-memory")" = "$mem_v1_sha" ] || fail "--undo did not restore memory v1"
[ ! -e "$root/edu.prev" ] && [ ! -e "$root/edu-academy-memory.prev" ] || fail "--undo left .prev behind"

rc=0
"$DELIVER" --undo --root "$root" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "expected exit 1 when nothing to undo, got $rc"

# 8. Build path with HOST_CARGO_LOCK and a cargo shim (no real cargo build).
shim="$tmp/shim"
mkdir -p "$shim"
cat > "$shim/cargo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "$tmp/cargo.args"
EOF
chmod 0755 "$shim/cargo"
: > "$tmp/build.lock"
PATH="$shim:$PATH" HOST_CARGO_LOCK="$tmp/build.lock" CARGO_TARGET_DIR="$target" "$DELIVER" --root "$root" >/dev/null
[ "$(cat "$tmp/cargo.args")" = "build --release --locked -p edu -p edu-academy-memory" ] || fail "unexpected cargo args: $(cat "$tmp/cargo.args")"
[ "$("$root/edu" --version)" = "edu 0.0.0-v2" ] || fail "build path did not install edu v2"

echo "test-deliver-host: ok"
