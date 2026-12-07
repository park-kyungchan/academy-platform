#!/usr/bin/env bash
# Tests the install scripts of academy-mcp (modules/academy-workbench/tools/academy-mcp/install) and the read-back
# script scripts/academy-mcp-installed.sh on a temporary base with invented generations. It starts no build and reads
# nothing outside its temporary directory: the read-back after a pointer is written or restored finds no launcher in
# the temporary base and fails, which the test expects. Run by ./check.
set -euo pipefail
root=$(cd "$(dirname "$(realpath "$0")")/.." && pwd)
installed=$root/scripts/academy-mcp-installed.sh
inst=$root/modules/academy-workbench/tools/academy-mcp/install
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
# Keep any process the scripts start (the launcher read-back) inside the temporary directory.
export HOME=$tmp XDG_CONFIG_HOME=$tmp/config XDG_CACHE_HOME=$tmp/cache
fail() { echo "test-academy-mcp-install: $*" >&2; exit 1; }
# run <expected exit> <out file> <command...>: stdout to the file, stderr to <out file>.err
run() {
  local want=$1 out=$2 got=0
  shift 2
  "$@" >"$out" 2>"$out.err" || got=$?
  [ "$got" = "$want" ] || { cat "$out" "$out.err" >&2; fail "exit $got, wanted $want: ${*##*/}"; }
}
sha() { sha256sum "$1" | cut -d' ' -f1; }
A=1111111111111111111111111111111111111111
B=2222222222222222222222222222222222222222

# 1. The read-back script: the three exits and the prior line.
base=$tmp/readback
mkdir -p "$base/releases/g-own" "$base/releases/g-next" "$base/releases/g-bare"
printf '{"generation":"g-own","sourceCommit":"%s"}' "$A" >"$base/releases/g-own/provenance.json"
printf '{"generation":"g-next","priorGeneration":"g-own"}' >"$base/releases/g-next/provenance.json"
printf '{"generation":"g-bare"}' >"$base/releases/g-bare/provenance.json"
run 2 o "$installed" --base "$base" 1111111
grep -q '^no_release_record@' o.err || fail "no release record not reported"
printf '{"generation":"g-own"}' >"$base/release.json"
run 0 o "$installed" --base "$base" 1111111
[ "$(cat o)" = "$(printf 'generation g-own\ncommit %s' "$A")" ] || fail "own commit lines: $(cat o)"
run 0 o "$installed" --base "$base" "$A"
run 1 o "$installed" --base "$base" 2222222
[ "$(cat o)" = "$(printf 'generation g-own\ncommit %s' "$A")" ] || fail "other commit lines: $(cat o)"
printf '{"generation":"g-next"}' >"$base/release.json"
run 1 o "$installed" --base "$base" 1111111
[ "$(cat o)" = "$(printf 'generation g-next\ncommit %s (prior g-own)' "$A")" ] || fail "prior lines: $(cat o)"
printf '{"generation":"g-bare"}' >"$base/release.json"
run 2 o "$installed" --base "$base" 1111111
[ "$(cat o)" = "generation g-bare" ] || fail "no commit lines: $(cat o)"
# A chain longer than five steps finds no commit.
prev=g-own
for i in 1 2 3 4 5 6; do
  mkdir -p "$base/releases/g-chain$i"
  printf '{"generation":"g-chain%s","priorGeneration":"%s"}' "$i" "$prev" >"$base/releases/g-chain$i/provenance.json"
  prev=g-chain$i
done
printf '{"generation":"g-chain5"}' >"$base/release.json"
run 1 o "$installed" --base "$base" 1111111
[ "$(sed -n 2p o)" = "commit $A (prior g-own)" ] || fail "five steps: $(cat o)"
printf '{"generation":"g-chain6"}' >"$base/release.json"
run 2 o "$installed" --base "$base" 1111111
run 2 o "$installed" --base "$base"
run 2 o "$installed" --base "$base" not-hex
run 2 o "$installed" --unknown 1111111

# 2. A base with an active generation g-old and a staged generation g-new (no build, no launcher).
base=$tmp/base
for g in g-old g-new; do
  d=$base/releases/$g
  mkdir -p "$d"
  printf '{"admissionPath":"/nonexistent/%s"}' "$g" >"$d/routing.json"
  printf '[]\n' >"$d/registry.json"
  printf '{"dailyrecord":{"command":"/bin/false","args":[]}}' >"$d/endpoints.json"
  printf 'export {};\n' >"$d/server.mjs"
  printf '{"path":"%s","sha256":"%s"}' "$d/server.mjs" "$(sha "$d/server.mjs")" >"$d/bridge-pin.json"
  printf '{"schemaVersion":"academy.mcp-release/1","generation":"%s"' "$g" >"$d/release.json"
  for k in routing registry endpoints; do
    printf ',"%s":{"path":"%s","sha256":"%s"}' "$k" "$d/$k.json" "$(sha "$d/$k.json")" >>"$d/release.json"
  done
  printf '}\n' >>"$d/release.json"
done
cp "$base/releases/g-old/release.json" "$base/release.json"
mkdir -p "$tmp/arts"
snapshot() { (cd "$tmp" && find base arts -printf '%p %s %m\n' | LC_ALL=C sort && cat base/release.json); }
snapshot >before

# 3. Each install script refuses arguments it lacks or does not know, before any effect.
run 2 o python3 -I "$inst/loop_install.py"
grep -q '^usage:' o.err || fail "loop_install usage"
run 2 o python3 -I "$inst/loop_install.py" "$A" g-x none
grep -q -- '--base' o.err || fail "loop_install without --base"
run 2 o python3 -I "$inst/loop_install.py" "$A" g-x none --base "$base" --host
run 2 o python3 -I "$inst/loop_install.py" --restore "$tmp/none.json" g-x --base "$base"
run 2 o python3 -I "$inst/endpoint_install.py"
grep -q '^usage:' o.err || fail "endpoint_install usage"
run 2 o python3 -I "$inst/endpoint_install.py" "$A" g-x art --base "$base"
grep -q -- '--artifacts' o.err || fail "endpoint_install without --artifacts"
run 2 o python3 -I "$inst/endpoint_install.py" "$A" g-x art --base "$base" --artifacts "$tmp/arts" --owner-uid me
run 2 o python3 -I "$inst/endpoint_install.py" "$A" ../g-x art --base "$base" --artifacts "$tmp/arts"
run 2 o python3 -I "$inst/endpoint_install.py" "$A" g-x art --base "$base" --artifacts "$tmp/arts" --unknown
run 2 o python3 -I "$inst/registry_surface_install.py"
grep -q '^usage:' o.err || fail "registry_surface_install usage"
run 2 o python3 -I "$inst/registry_surface_install.py" g-x surface.json dailyrecord - --base "$base" --activate
grep -q -- '--commit' o.err || fail "registry_surface_install without --commit"
run 2 o python3 -I "$inst/registry_surface_install.py" g-x surface.json dailyrecord - --base "$base" --commit 1111111
run 2 o python3 -I "$inst/registry_surface_install.py" g-x surface.json dailyrecord - --commit "$A"
run 2 o python3 -I "$inst/registry_surface_install.py" g-x surface.json dailyrecord - --base "$base" --commit "$A" --host
snapshot >after
cmp -s before after || fail "a refused call changed the base"

# 4. A pointer written and restored: endpoint_install.py activates the staged g-new (its generation exists, so it
# builds nothing) and keeps the old pointer; loop_install.py --restore writes the kept pointer back.
run 1 o python3 -I "$inst/endpoint_install.py" "$A" g-new art --base "$base" --artifacts "$tmp/arts" --kept "$tmp/kept" --activate
kept=$tmp/kept/pointer.before-g-new.base.json
[ "$(head -n 1 o)" = "activated g-new previous g-old kept $kept" ] || fail "activate line: $(cat o)"
cmp -s "$base/release.json" "$base/releases/g-new/release.json" || fail "pointer not written"
cmp -s "$kept" "$base/releases/g-old/release.json" || fail "old pointer not kept"
[ -z "$(ls -A "$tmp/arts")" ] || fail "an artifact was written"
run 1 o python3 -I "$inst/loop_install.py" --restore "$kept" --base "$base"
[ "$(head -n 1 o)" = "restored g-old" ] || fail "restore line: $(cat o)"
cmp -s "$base/release.json" "$base/releases/g-old/release.json" || fail "pointer not restored"
# The default kept directory is <base>/pointers.
run 1 o python3 -I "$inst/endpoint_install.py" "$A" g-new art --base "$base" --artifacts "$tmp/arts" --activate
[ -f "$base/pointers/pointer.before-g-new.base.json" ] || fail "default kept directory"
# A restore refuses a pointer whose pins do not match.
printf 'changed\n' >>"$base/releases/g-old/registry.json"
run 1 o python3 -I "$inst/loop_install.py" --restore "$kept" --base "$base"
grep -q '^restore_hash_mismatch@registry' o.err || fail "restore of a changed pin"
cmp -s "$base/release.json" "$base/releases/g-new/release.json" || fail "a refused restore changed the pointer"
# The build archive holds apps/academy/dc-gang-a/src whole, not only its lms part.
! grep -q "'apps/academy/dc-gang-a/src/lms'" "$inst/loop_install.py" "$inst/endpoint_install.py" || fail "an install script archives only src/lms"

# 5. The option --paper-admit (specs/academy-mcp/paper-admit.md), on a scratch base with invented ids. Its refusals come
# before the build, so they run here; a success is read through --paper-admit-preview, which builds and writes nothing.
pbase=$tmp/pbase
mkdir -p "$pbase/releases/g-p"
printf '{"admissionSha256":"%s","paperScopes":[{"endpoint":"paper1","studentIds":["90001","90002"]},{"endpoint":"paper2","studentIds":["90003"]}]}' \
  "$(printf 'x' | sha256sum | cut -d' ' -f1)" >"$pbase/releases/g-p/routing.json"
printf '[]\n' >"$pbase/releases/g-p/registry.json"
printf '{}' >"$pbase/releases/g-p/endpoints.json"
printf '{"schemaVersion":"academy.mcp-release/1","generation":"g-p"' >"$pbase/releases/g-p/release.json"
for k in routing registry endpoints; do
  printf ',"%s":{"path":"%s","sha256":"%s"}' "$k" "$pbase/releases/g-p/$k.json" "$(sha "$pbase/releases/g-p/$k.json")" >>"$pbase/releases/g-p/release.json"
done
printf '}\n' >>"$pbase/releases/g-p/release.json"
cp "$pbase/releases/g-p/release.json" "$pbase/release.json"
psnap() { (cd "$tmp" && find pbase -printf '%p %s %m\n' | LC_ALL=C sort && cat pbase/release.json pbase/releases/g-p/routing.json); }
psnap >pbefore
# padmit_refused <code line> <args...>: an install refused with that last line of standard error, exit 1, base unchanged, no id on either stream.
padmit_refused() {
  local code=$1; shift
  run 1 po python3 -I "$inst/loop_install.py" "$A" g-q none --base "$pbase" "$@"
  [ "$(tail -n 1 po.err)" = "$code" ] || fail "paper-admit refusal: $(cat po.err), wanted $code"
  [ ! -s po ] || fail "paper-admit refusal wrote to standard output"
  psnap >pafter
  cmp -s pbefore pafter || fail "a refused paper-admit changed the base ($code)"
  ! grep -q '[0-9]\{5\}' po po.err || fail "an id in a paper-admit refusal ($code)"
}
padmit_preview() { run "$1" pv python3 -I "$inst/loop_install.py" --paper-admit-preview --base "$pbase" "${@:2}"; }
# The sha256 of the routing.json the admission of the arguments yields, computed apart from the script.
padmit_expect() {
  python3 -I - "$pbase/releases/g-p/routing.json" "$@" <<'PY'
import hashlib, json, sys
r = json.load(open(sys.argv[1]))
for a in sys.argv[2:]:
    ep, ids = a.split('=')
    for e in r['paperScopes']:
        if e['endpoint'] == ep: e['studentIds'] += ids.split(',')
print(hashlib.sha256(json.dumps(r, separators=(',', ':')).encode()).hexdigest())
PY
}

# specs/academy-mcp/paper-admit.md#R2
paper_admit_r2_form() {
  local bad
  for bad in 'paper1' '=90010' 'paper1=' 'paper1=90010,,90011' 'paper1=90010,' 'paper1= 90010' 'Paper1=90010' '1paper=90010'; do
    padmit_refused paper_admit_form --paper-admit "$bad"
  done
  padmit_preview 1 --paper-admit paper1
  [ "$(tail -n 1 pv.err)" = paper_admit_form ] || fail "r2 preview: $(cat pv.err)"
}
# specs/academy-mcp/paper-admit.md#R3
paper_admit_r3_endpoint_twice() {
  padmit_refused paper_admit_form --paper-admit paper1=90010 --paper-admit paper1=90011
}
# specs/academy-mcp/paper-admit.md#R4
paper_admit_r4_id_twice() {
  padmit_refused paper_admit_form --paper-admit paper1=90010,90010
  padmit_refused paper_admit_form --paper-admit paper1=90010 --paper-admit paper2=90010
}
# specs/academy-mcp/paper-admit.md#R5
paper_admit_r5_restore() {
  run 1 po python3 -I "$inst/loop_install.py" --restore "$pbase/release.json" --base "$pbase" --paper-admit paper1=90010
  [ "$(tail -n 1 po.err)" = paper_admit_form ] || fail "r5: $(cat po.err)"
  psnap >pafter; cmp -s pbefore pafter || fail "a refused restore with the option changed the base"
}
# specs/academy-mcp/paper-admit.md#R6
paper_admit_r6_id_invalid() {
  padmit_refused paper_admit_id_invalid@1 --paper-admit paper1=0123
  padmit_refused paper_admit_id_invalid@2 --paper-admit paper1=90010,12345678901234567
  padmit_refused paper_admit_id_invalid@3 --paper-admit paper1=90010,90011,9001x
}
# specs/academy-mcp/paper-admit.md#R7
paper_admit_r7_position_not_id() {
  padmit_refused paper_admit_id_invalid@2 --paper-admit paper1=90010,-5 --paper-admit paper2=90011
  padmit_refused paper_admit_id_invalid@1 --paper-admit paper1=90010 --paper-admit paper2=00007
  padmit_refused paper_admit_id_present@2 --paper-admit paper1=90010,90003
}
# specs/academy-mcp/paper-admit.md#R8
paper_admit_r8_no_id_printed() {
  padmit_preview 0 --paper-admit paper1=90010,90011 --paper-admit paper2=90012
  ! cat pv pv.err | sed 's/[0-9a-f]\{64\}//' | grep -q '9001' || fail "an id on standard output or error of a preview"
  padmit_preview 1 --paper-admit paper1=90001
  ! cat pv pv.err | sed 's/[0-9a-f]\{64\}//' | grep -q '9000' || fail "an id in a refused preview"
}
# specs/academy-mcp/paper-admit.md#R9
paper_admit_r9_endpoint_unknown() {
  padmit_refused paper_admit_endpoint_unknown@paper3 --paper-admit paper3=90010
  padmit_refused paper_admit_endpoint_unknown@paper3 --paper-admit paper1=90010 --paper-admit paper3=90011
  # A routing.json without paperScopes has no entry either.
  local nb=$tmp/pbase-none
  mkdir -p "$nb/releases/g-n"
  printf '{}' >"$nb/releases/g-n/routing.json"
  printf '{"schemaVersion":"academy.mcp-release/1","generation":"g-n","routing":{"path":"%s","sha256":"%s"}}\n' "$nb/releases/g-n/routing.json" "$(sha "$nb/releases/g-n/routing.json")" >"$nb/release.json"
  run 1 po python3 -I "$inst/loop_install.py" --paper-admit-preview --base "$nb" --paper-admit paper1=90010
  [ "$(tail -n 1 po.err)" = paper_admit_endpoint_unknown@paper1 ] || fail "r9 no paperScopes: $(cat po.err)"
  [ -z "$(cd "$nb" && find . -newer release.json -type f)" ] || fail "r9 wrote in the base"
}
# specs/academy-mcp/paper-admit.md#R10
paper_admit_r10_id_present() {
  padmit_refused paper_admit_id_present@1 --paper-admit paper1=90001
  padmit_refused paper_admit_id_present@2 --paper-admit paper1=90010,90003
  padmit_refused paper_admit_id_present@1 --paper-admit paper2=90002
}
# specs/academy-mcp/paper-admit.md#R11
paper_admit_r11_limit() {
  local lb=$tmp/pbase-full ids
  mkdir -p "$lb/releases/g-l"
  python3 -I - "$lb/releases/g-l/routing.json" <<'PY'
import json, sys
json.dump({'paperScopes': [{'endpoint': 'paper1', 'studentIds': [str(100000 + i) for i in range(999)]}]}, open(sys.argv[1], 'w'), separators=(',', ':'))
PY
  printf '{"schemaVersion":"academy.mcp-release/1","generation":"g-l","routing":{"path":"%s","sha256":"%s"}}\n' "$lb/releases/g-l/routing.json" "$(sha "$lb/releases/g-l/routing.json")" >"$lb/release.json"
  run 1 po python3 -I "$inst/loop_install.py" --paper-admit-preview --base "$lb" --paper-admit paper1=90010,90011
  [ "$(tail -n 1 po.err)" = paper_admit_limit ] || fail "r11: $(cat po.err)"
  run 0 po python3 -I "$inst/loop_install.py" --paper-admit-preview --base "$lb" --paper-admit paper1=90010
  grep -q ' admitted 1$' po || fail "r11 at the limit: $(cat po)"
}
# specs/academy-mcp/paper-admit.md#R12 (order of the refusals)
paper_admit_r12_order() {
  # form before an invalid id; an invalid id before an unknown endpoint; unknown endpoint before a present id; present id before the limit.
  padmit_refused paper_admit_form --paper-admit paper1=00001 --paper-admit paper1=90010
  padmit_refused paper_admit_id_invalid@1 --paper-admit paper3=00001
  padmit_refused paper_admit_endpoint_unknown@paper3 --paper-admit paper1=90001 --paper-admit paper3=90010
  padmit_refused paper_admit_id_present@1 --paper-admit paper2=90001 --paper-admit paper1=90003
}
# specs/academy-mcp/paper-admit.md#R13
paper_admit_r13_refusal_writes_nothing() {
  local kept=$tmp/pkept
  run 1 po python3 -I "$inst/loop_install.py" "$A" g-q none --base "$pbase" --kept "$kept" --paper-admit paper1=90001
  [ "$(tail -n 1 po.err)" = paper_admit_id_present@1 ] || fail "r13: $(cat po.err)"
  [ ! -e "$kept" ] || fail "r13 made the kept directory"
  [ ! -e "$pbase/releases/g-q" ] && [ -z "$(ls -A "$pbase" | grep '^\.')" ] || fail "r13 left a directory in the base"
  psnap >pafter; cmp -s pbefore pafter || fail "r13 changed the base"
}
# specs/academy-mcp/paper-admit.md#R14 (and #R20, the preview)
paper_admit_r14_ids_appended() {
  padmit_preview 0 --paper-admit paper1=90010,90011 --paper-admit paper2=90012
  [ "$(cat pv)" = "routing sha256 $(padmit_expect paper1=90010,90011 paper2=90012) admitted 3" ] || fail "r14: $(cat pv)"
  padmit_preview 0 --paper-admit paper2=90012
  [ "$(cat pv)" = "routing sha256 $(padmit_expect paper2=90012) admitted 1" ] || fail "r14 one endpoint: $(cat pv)"
}
# specs/academy-mcp/paper-admit.md#R15
paper_admit_r15_other_members_kept() {
  # admissionSha256 is kept and no member is added: the expected file is the active one with only the ids added.
  padmit_preview 0 --paper-admit paper1=90010
  [ "$(cat pv)" = "routing sha256 $(padmit_expect paper1=90010) admitted 1" ] || fail "r15: $(cat pv)"
}
# specs/academy-mcp/paper-admit.md#R19
paper_admit_r19_hash_checked() {
  printf ' ' >>"$pbase/releases/g-p/routing.json"
  padmit_preview 1 --paper-admit paper1=90010
  [ "$(tail -n 1 pv.err)" = copy_hash_mismatch@routing ] || fail "r19: $(cat pv.err)"
  # Restore the file for the cases after this one.
  python3 -I - "$pbase/releases/g-p/routing.json" <<'PY'
import sys
b = open(sys.argv[1], 'rb').read(); open(sys.argv[1], 'wb').write(b[:-1])
PY
  psnap >pafter; cmp -s pbefore pafter || fail "r19 restored file differs"
}
# specs/academy-mcp/paper-admit.md#R20
paper_admit_r20_preview_writes_nothing() {
  padmit_preview 0 --paper-admit paper1=90010
  [ "$(wc -l <pv)" = 1 ] && grep -qE '^routing sha256 [0-9a-f]{64} admitted 1$' pv || fail "r20 line: $(cat pv)"
  [ ! -s pv.err ] || fail "r20 standard error: $(cat pv.err)"
  psnap >pafter; cmp -s pbefore pafter || fail "r20 preview changed the base"
  # No positional word, and no install, with the preview.
  run 2 po python3 -I "$inst/loop_install.py" --paper-admit-preview "$A" g-q none --base "$pbase"
}
paper_admit_help() {
  python3 -I "$inst/loop_install.py" --help 2>&1 | grep -q -- '--paper-admit' || fail "help does not name --paper-admit"
}
paper_admit_r2_form
paper_admit_r3_endpoint_twice
paper_admit_r4_id_twice
paper_admit_r5_restore
paper_admit_r6_id_invalid
paper_admit_r7_position_not_id
paper_admit_r8_no_id_printed
paper_admit_r9_endpoint_unknown
paper_admit_r10_id_present
paper_admit_r11_limit
paper_admit_r12_order
paper_admit_r13_refusal_writes_nothing
paper_admit_r14_ids_appended
paper_admit_r15_other_members_kept
paper_admit_r19_hash_checked
paper_admit_r20_preview_writes_nothing
paper_admit_help
# 6. endpoint_install.py --endpoint/--entry and its test hook (specs/academy-mcp/direct-reads.md R16), on a scratch root
# with invented paths: the hook writes a fixed stub instead of a build, so no build runs and no endpoint starts.
troot=$tmp/troot
mkdir -p "$troot/arts/dr-old" "$troot/ebase/releases/g-a"
eb=$troot/ebase
printf 'export {}; // invented old dailyrecord bundle\n' >"$troot/arts/dr-old/dailyrecord-server.mjs"
hook=$troot/stub-build.sh
printf '#!/bin/sh\nprintf "stub build of %%s\\n" "$1" >"$2"\n' >"$hook"
chmod +x "$hook"
commit=$(git -C "$root" rev-parse HEAD)
python3 -I - "$eb/releases/g-a" "$troot/arts/dr-old/dailyrecord-server.mjs" <<'PY'
import hashlib, json, os, sys
d, bundle = sys.argv[1:]
sha = lambda b: hashlib.sha256(b).hexdigest()
spec = {'argv': ['/usr/local/bin/bun', bundle, '--dailyrecord-native', '/nonexistent/config.json', 'c' * 64], 'pins': {bundle: sha(open(bundle, 'rb').read()), '/nonexistent/config.json': 'c' * 64}}
prefix = ['--wait', '45', '--conflict-exit-code', '75', '/nonexistent/account.lock', '/usr/bin/python3', '/nonexistent/native-endpoint-v2.py']
ep = {'dailyrecord': {'command': '/usr/bin/flock', 'args': prefix + [json.dumps(spec)]},
      'paper1': {'command': '/usr/bin/flock', 'args': prefix + [json.dumps({'argv': ['/usr/local/bin/bun', '/nonexistent/pool-server.mjs'], 'pins': {}})]},
      'saved': {'command': '/usr/local/bin/bun', 'args': ['/nonexistent/server.mjs'], 'env': {'INVENTED': '1'}}}
files = {'routing.json': b'{}', 'registry.json': b'[]\n', 'endpoints.json': json.dumps(ep, indent=1).encode(), 'server.mjs': b'export {};\n'}
for name, data in files.items(): open(os.path.join(d, name), 'wb').write(data)
open(os.path.join(d, 'bridge-pin.json'), 'w').write(json.dumps({'path': os.path.join(d, 'server.mjs'), 'sha256': sha(files['server.mjs'])}))
pointer = {'schemaVersion': 'academy.mcp-release/1', 'generation': 'g-a'}
for k in ('routing', 'registry', 'endpoints'): pointer[k] = {'path': os.path.join(d, k + '.json'), 'sha256': sha(files[k + '.json'])}
open(os.path.join(d, 'release.json'), 'w').write(json.dumps(pointer))
PY
cp "$eb/releases/g-a/release.json" "$eb/release.json"
# The endpoints.json a generation should hold: the old one with <endpoint>'s spec set to the old dailyrecord spec whose
# bundle is swapped for <bundle>; printed as the installer writes it.
expect_endpoints() {
  python3 -I - "$@" <<'PY'
import hashlib, json, sys
old, endpoint, bundle = sys.argv[1:]
ep = json.load(open(old)); spec = json.loads(json.dumps(ep['dailyrecord']))
i = [n for n, a in enumerate(spec['args']) if a.startswith('{')][0]; inner = json.loads(spec['args'][i])
was = [p for p in inner['argv'] if p.endswith('/dailyrecord-server.mjs')][0]
inner['argv'] = [bundle if p == was else p for p in inner['argv']]
del inner['pins'][was]; inner['pins'][bundle] = hashlib.sha256(open(bundle, 'rb').read()).hexdigest()
spec['args'][i] = json.dumps(inner); ep[endpoint] = spec
sys.stdout.write(json.dumps(ep, indent=1))
PY
}
tsnap() { (cd "$troot" && find . -printf '%p %s %m\n' | LC_ALL=C sort && cat ebase/release.json); }
einst() { env ACADEMY_MCP_INSTALL_TEST_BUILD="$hook" ACADEMY_MCP_INSTALL_TEST_ROOT="$troot" python3 -I "$inst/endpoint_install.py" "$@"; }

direct_reads_endpoint_install_the_default_call_prints_and_writes_what_it_does_today() {
  run 0 o einst "$commit" g-b art-b --base "$eb" --artifacts "$troot/arts"
  local bundle=$troot/arts/art-b/dailyrecord-server.mjs
  [ "$(cat "$bundle")" = "stub build of $commit" ] || fail "default: the hook did not build the bundle"
  [ "$(cat o)" = "staged g-b from ${commit:0:12} dailyrecord $(sha "$bundle" | cut -c1-12) at $bundle" ] || fail "default line: $(cat o)"
  expect_endpoints "$eb/releases/g-a/endpoints.json" dailyrecord "$bundle" >want-b
  cmp -s want-b "$eb/releases/g-b/endpoints.json" || fail "default endpoints.json differs from today's"
  [ ! -e "$eb/releases/g-b/direct-probe.mjs" ] || fail "default wrote a probe caller"
  python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])); assert p["dailyrecordServer"]["replaces"].endswith("/dr-old/dailyrecord-server.mjs") and p["testBuild"] is True and "endpointServer" not in p' \
    "$eb/releases/g-b/provenance.json" || fail "default provenance"
}
direct_reads_endpoint_install_the_named_endpoint_is_added() {
  run 0 o einst "$commit" g-c art-c --base "$eb" --artifacts "$troot/arts" --endpoint direct_probe --entry src/direct-probe-server.ts
  local bundle=$troot/arts/art-c/direct_probe-server.mjs
  [ "$(cat o)" = "staged g-c from ${commit:0:12} direct_probe $(sha "$bundle" | cut -c1-12) at $bundle" ] || fail "named line: $(cat o)"
  expect_endpoints "$eb/releases/g-a/endpoints.json" direct_probe "$bundle" >want-c
  cmp -s want-c "$eb/releases/g-c/endpoints.json" || fail "named endpoints.json"
  [ "$(cat "$eb/releases/g-c/direct-probe.mjs")" = "stub build of $commit" ] || fail "named: no probe caller"
  python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])); e=p["endpointServer"]; assert e=={"endpoint":"direct_probe","entry":"src/direct-probe-server.ts","path":sys.argv[2],"sha256":sys.argv[3],"replaces":None} and p["testBuild"] is True and "dailyrecordServer" not in p, p' \
    "$eb/releases/g-c/provenance.json" "$bundle" "$(sha "$bundle")" || fail "named provenance"
  # A replaced endpoint records the bundle it replaces.
  cp "$eb/releases/g-c/release.json" "$eb/release.json"
  run 0 o einst "$commit" g-d art-d --base "$eb" --artifacts "$troot/arts" --endpoint direct_probe --entry src/direct-probe-server.ts
  python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["endpointServer"]["replaces"]==sys.argv[2]' \
    "$eb/releases/g-d/provenance.json" "$bundle" || fail "replaced provenance"
  cp "$eb/releases/g-a/release.json" "$eb/release.json"
}
direct_reads_endpoint_install_other_endpoints_keep_their_parsed_value() {
  python3 -I - "$eb/releases" <<'PY' || fail "another endpoint changed its parsed value"
import json, sys
r = sys.argv[1]; load = lambda g: json.load(open(r + '/' + g + '/endpoints.json'))
a, c, d = load('g-a'), load('g-c'), load('g-d')
for e in ('dailyrecord', 'paper1', 'saved'): assert a[e] == c[e] == d[e], e
assert sorted(c) == sorted(list(a) + ['direct_probe']), sorted(c)
PY
}
direct_reads_endpoint_install_the_test_hook_refuses_activate_and_paths_outside_its_root() {
  tsnap >tb
  run 1 o env ACADEMY_MCP_INSTALL_TEST_BUILD="$hook" python3 -I "$inst/endpoint_install.py" "$commit" g-x art-x --base "$eb" --artifacts "$troot/arts"
  [ "$(tail -n 1 o.err)" = install_test_root_missing ] || fail "hook without its root: $(cat o.err)"
  run 1 o einst "$commit" g-x art-x --base "$eb" --artifacts "$tmp/arts"
  [ "$(tail -n 1 o.err)" = install_test_path_outside_root@artifacts ] || fail "artifacts outside the root: $(cat o.err)"
  run 1 o einst "$commit" g-x art-x --base "$eb" --artifacts "$troot/arts" --kept "$tmp/kept-x"
  [ "$(tail -n 1 o.err)" = install_test_path_outside_root@kept ] || fail "kept outside the root: $(cat o.err)"
  run 1 o einst "$commit" g-x art-x --base "$base" --artifacts "$troot/arts"
  [ "$(tail -n 1 o.err)" = install_test_path_outside_root@base ] || fail "base outside the root: $(cat o.err)"
  tsnap >ta; cmp -s tb ta || fail "a refused hook install wrote"
  [ ! -e "$tmp/kept-x" ] || fail "a refused hook install made its kept directory"
}
direct_reads_endpoint_install_the_default_call_prints_and_writes_what_it_does_today
direct_reads_endpoint_install_the_named_endpoint_is_added
direct_reads_endpoint_install_other_endpoints_keep_their_parsed_value
direct_reads_endpoint_install_the_test_hook_refuses_activate_and_paths_outside_its_root
# 7. TS-R3 pruning (tool_surface_r3_retired_tools_and_endpoints_pruned_by_installer): a new generation installed by
# registry_surface_install.py drops the retired tools and the endpoints paper1, paper2 and saved from registry.json,
# endpoints.json and the pointer's endpointIdentities, takes --compositions with [], and loop_install.py --restore brings the
# previous generation back byte for byte. The endpoint is a stub that only lists tools; nothing leaves the temporary directory.
for f in "$inst"/*.py; do python3 -I -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$f" || fail "syntax of ${f##*/}"; done
prune_root=$tmp/prune
mkdir -p "$prune_root/releases/g-old" "$prune_root/pointers"
cat >"$prune_root/stub.py" <<'PY'
import json, sys
tools = [{'name': n, 'description': 'stub', 'inputSchema': {'type': 'object'}} for n in ('academy_student_get', 'academy_paper_get')]
for line in sys.stdin:
    m = json.loads(line)
    if m.get('method') == 'initialize': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': '2025-06-18', 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'stub', 'version': '1'}}}), flush=True)
    elif m.get('method') == 'tools/list': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'tools': tools}}), flush=True)
PY
mk_prune_base() {  # mk_prune_base <root> <v2|v1|v2-no-bridge>: the invented old generation g-old and its pointer, in the pointer shape of src/runtime-release.ts
mkdir -p "$1/releases/g-old" "$1/pointers"; [ "$1" = "$prune_root" ] || cp "$prune_root/stub.py" "$1/stub.py"
python3 -I - "$1" "$2" <<'PY'
import hashlib, json, sys
b = sys.argv[1]; mode = sys.argv[2]; d = b + '/releases/g-old'
tool = lambda n: {'name': n, 'description': 'old', 'inputSchema': {'type': 'object'}}
ent = lambda ep, up, n: {'endpoint': ep, 'upstreamName': up, 'tool': tool(n)}
reg = [ent('dailyrecord', 'academy_student_get', 'academy_student_get'), ent('dailyrecord', 'academy_runtime_inspect', 'academy_runtime_inspect'),
       ent('dailyrecord', 'academy_student_metadata_get', 'academy_student_metadata_get'), ent('dailyrecord', 'academy_item_lookup', 'academy_item_lookup'),
       ent('paper1', 'academy_paper_get', 'academy_paper_get'), ent('paper2', 'academy_paper_get', 'class2_academy_paper_get'), ent('saved', 'academy_x', 'saved_academy_x')]
sha = lambda c: hashlib.sha256(c).hexdigest()
eps, refs = {}, {}
for ep in ('dailyrecord', 'paper1', 'paper2', 'saved'):
    entry = b + '/stub.py'
    if mode == 'v1':
        eps[ep] = {'command': sys.executable, 'args': ['-I', entry]}
        continue
    manifest = {'schemaVersion': 'academy.endpoint-identity/1', 'endpoint': ep, 'semanticContractVersion': 'fixture/1',
                'launchArgumentsSha256': sha(b'[]'), 'artifacts': [{'role': 'entry', 'path': entry, 'sha256': sha(open(entry, 'rb').read())}]}
    path = b + '/' + ep + '-identity.json'
    raw = json.dumps(manifest).encode()
    open(path, 'wb').write(raw)
    refs[ep] = {'path': path, 'sha256': sha(raw)}
    eps[ep] = {'command': sys.executable, 'args': ['-I', entry, '--runtime-identity', path, sha(raw)]}
files = {'routing.json': b'{"paperScopes":[]}', 'registry.json': (json.dumps(reg, indent=2) + '\n').encode(), 'endpoints.json': json.dumps(eps).encode(), 'server.mjs': b'export {};\n'}
for f, c in files.items(): open(d + '/' + f, 'wb').write(c)
open(d + '/bridge-pin.json', 'w').write(json.dumps({'path': d + '/server.mjs', 'sha256': sha(files['server.mjs'])}))
p = {'schemaVersion': 'academy.mcp-release/' + ('1' if mode == 'v1' else '2'), 'generation': 'g-old'}
for k in ('routing', 'registry', 'endpoints'): p[k] = {'path': d + '/' + k + '.json', 'sha256': sha(files[k + '.json'])}
if mode != 'v1':
    p['endpointIdentities'] = refs
if mode == 'v2':  # v2 pins releases/<generation>/server.mjs (stable-launcher.ts:27-30, runtime-release.ts:77)
    p['bridge'] = {'path': d + '/server.mjs', 'sha256': sha(files['server.mjs'])}
open(d + '/release.json', 'w').write(json.dumps(p))
open(b + '/release.json', 'w').write(json.dumps(p))
open(b + '/surface.json', 'w').write(json.dumps({'schemaVersion': 'academy.mcp-surface/1', 'tools': [tool('academy_student_get'), tool('academy_runtime_identity')]}))
open(b + '/surface-bad.json', 'w').write(json.dumps({'tools': [{'name': 'academy_item_lookup'}]}))
PY
}
mk_prune_base "$prune_root" v2
printf '[]\n' >"$prune_root/entries.json"
old_snap() { (cd "$prune_root/releases/g-old" && sha256sum *.json server.mjs); }
old_snap >"$prune_root/old.sha"
# a surface naming a retired tool is refused before anything is written
run 1 o python3 -I "$inst/registry_surface_install.py" g-bad "$prune_root/surface-bad.json" dailyrecord - --base "$prune_root" --commit "$A"
grep -q '^surface_names_retired_tool@academy_item_lookup' o.err || fail "retired tool in surface: $(cat o.err)"
[ ! -e "$prune_root/releases/g-bad" ] || fail "a refused install staged a generation"
# a retired endpoint cannot be the install's endpoint
run 1 o python3 -I "$inst/registry_surface_install.py" g-bad "$prune_root/surface.json" paper1 - --base "$prune_root" --commit "$A"
grep -q '^endpoint_retired@paper1' o.err || fail "retired endpoint: $(cat o.err)"
# the new generation (the launcher read-back after the pointer swap fails in the scratch base, which is expected)
run 1 o python3 -I "$inst/registry_surface_install.py" g-new "$prune_root/surface.json" dailyrecord academy_paper_get --base "$prune_root" --commit "$A" --refresh --compositions "$prune_root/entries.json" --activate
grep -q '^staged g-new' o || fail "no staged line: $(cat o)"
grep -q '^activated g-new previous g-old' o || fail "no activated line: $(cat o)"
python3 -I - "$prune_root" <<'PY' || fail "new generation content"
import json, os, sys
b = sys.argv[1]; d = b + '/releases/g-new'
names = sorted(r['tool']['name'] for r in json.load(open(d + '/registry.json')))
assert names == ['academy_paper_get', 'academy_student_get'], names
assert all(r['endpoint'] == 'dailyrecord' for r in json.load(open(d + '/registry.json')))
assert sorted(json.load(open(d + '/endpoints.json'))) == ['dailyrecord']
assert [t['name'] for t in json.load(open(d + '/surface.json'))['tools']] == ['academy_student_get', 'academy_runtime_identity']
p = json.load(open(b + '/release.json')); assert p['generation'] == 'g-new' and list(p['endpointIdentities']) == ['dailyrecord'], p
# BL-3: a v2 pointer copies server.mjs into releases/<gen>/server.mjs and pins it (matching stable-launcher.ts:27-30 and runtime-release.ts:77)
old = json.load(open(b + '/releases/g-old/release.json'))
assert p['schemaVersion'] == 'academy.mcp-release/2' and p['bridge'] == {'path': d + '/server.mjs', 'sha256': old['bridge']['sha256']}, p
assert set(p) == {'schemaVersion', 'generation', 'routing', 'endpoints', 'registry', 'surface', 'bridge', 'endpointIdentities'}, sorted(p)
assert os.path.exists(d + '/server.mjs') and not os.path.exists(d + '/bridge-pin.json')
pr = json.load(open(d + '/provenance.json')); assert 'paper1' in pr['endpointsPruned'] and 'saved_academy_x' in pr['registryPruned'], pr
PY
# rollback: the old generation is intact and --restore brings its pointer back byte for byte
old_snap >"$prune_root/old.after"; cmp -s "$prune_root/old.sha" "$prune_root/old.after" || fail "the old generation changed"
kept=$prune_root/pointers/pointer.before-g-new.prune.json
[ -f "$kept" ] || fail "no kept pointer"
run 1 o python3 -I "$inst/loop_install.py" --restore "$kept" --base "$prune_root"
[ "$(head -n 1 o)" = "restored g-old" ] || fail "restore line: $(cat o)"
cmp -s "$prune_root/release.json" "$prune_root/releases/g-old/release.json" || fail "pointer not restored"
grep -q 'paper2' "$prune_root/releases/g-old/endpoints.json" && grep -q 'class2_academy_paper_get' "$prune_root/releases/g-old/registry.json" || fail "old generation lost its retired entries"
# BL-3 / MJ-7: the other pointer shapes of src/runtime-release.ts. A v1 pointer stays v1 (no bridge, no endpointIdentities: the strict v1 schema rejects both);
# a v2 pointer without a bridge pin is refused before anything is staged; loop_install.py --restore brings a v1 pointer back too.
v1root=$tmp/prune-v1; mk_prune_base "$v1root" v1
run 1 o python3 -I "$inst/registry_surface_install.py" g-v1 "$v1root/surface.json" dailyrecord academy_paper_get --base "$v1root" --commit "$A" --refresh --compositions "$prune_root/entries.json" --activate
grep -q '^activated g-v1 previous g-old' o || fail "v1: no activated line: $(cat o)"
python3 -I - "$v1root" <<'PY' || fail "v1 pointer shape"
import json, sys
p = json.load(open(sys.argv[1] + '/release.json'))
assert p['schemaVersion'] == 'academy.mcp-release/1' and p['generation'] == 'g-v1' and set(p) == {'schemaVersion', 'generation', 'routing', 'endpoints', 'registry', 'surface'}, sorted(p)
PY
run 1 o python3 -I "$inst/loop_install.py" --restore "$v1root/pointers/pointer.before-g-v1.prune-v1.json" --base "$v1root"
[ "$(head -n 1 o)" = "restored g-old" ] || fail "v1 restore line: $(cat o)"
cmp -s "$v1root/release.json" "$v1root/releases/g-old/release.json" || fail "v1 pointer not restored"
nbroot=$tmp/prune-nobridge; mk_prune_base "$nbroot" v2-no-bridge
run 1 o python3 -I "$inst/registry_surface_install.py" g-nb "$nbroot/surface.json" dailyrecord academy_paper_get --base "$nbroot" --commit "$A" --refresh --compositions "$prune_root/entries.json" --activate
grep -q '^pointer_v2_bridge_missing' o.err || fail "v2 without bridge: $(cat o.err)"
[ ! -e "$nbroot/releases/g-nb" ] && [ ! -e "$nbroot/releases/.g-nb.staging" ] && [ "$(ls "$nbroot/pointers" | wc -l)" = 0 ] || fail "a refused v2 install wrote something"
# a v2 pointer whose pinned bridge changed is refused too
printf 'export {}; // tampered\n' >"$prune_root/releases/g-old/server.mjs"
run 1 o python3 -I "$inst/registry_surface_install.py" g-tb "$prune_root/surface.json" dailyrecord academy_paper_get --base "$prune_root" --commit "$A" --refresh --compositions "$prune_root/entries.json"
grep -q '^bridge_hash_mismatch' o.err || fail "tampered bridge: $(cat o.err)"
# MJ-7: the prune functions of both installers, as written in the files, run on a registry and an endpoints.json: every one of the 41 retired names and the
# three retired endpoints go, every other entry stays, and a file without a retired endpoint comes back byte for byte.
python3 -I - "$inst/loop_install.py" "$inst/registry_surface_install.py" <<'PY' || fail "retired pruning of an installer"
import json, sys
RETIRED = None
for path, end in ((sys.argv[1], '\nMOD = '), (sys.argv[2], '\npointer_path = ')):
    text = open(path, encoding='utf8').read()
    code = text[text.index('RETIRED_TOOLS = {'):text.index(end)]
    ns = {'json': json}; exec(code, ns)
    assert len(ns['RETIRED_TOOLS']) == 41 and ns['RETIRED_ENDPOINTS'] == {'paper1', 'paper2', 'saved'}, path
    assert RETIRED is None or RETIRED == ns['RETIRED_TOOLS'], 'the two installers carry different retired lists'
    RETIRED = ns['RETIRED_TOOLS']
    for extra in ('academy_query', 'academy_item_label_scope', 'academy_source_status', 'academy_dailytest_history_with_headers'): assert extra in RETIRED, extra
    tool = lambda n: {'name': n, 'description': 'x', 'inputSchema': {'type': 'object'}}
    entry = lambda ep, up, n: {'endpoint': ep, 'upstreamName': up, 'tool': tool(n)}
    reg = [entry('dailyrecord', n, n) for n in sorted(RETIRED)] + [entry('paper1', 'academy_x', 'academy_x'), entry('paper2', 'academy_x', 'class2_academy_x'), entry('saved', 'academy_y', 'saved_academy_y'),
           entry('dailyrecord', 'academy_student_get', 'academy_student_get'), entry('dailyrecord', 'academy_old_upstream', 'academy_kept_alias'),
           entry('dailyrecord', 'academy_runtime_inspect', 'academy_public_alias')]
    keep, gone = ns['prune_registry'](reg)
    assert [r['tool']['name'] for r in keep] == ['academy_student_get', 'academy_kept_alias'], [r['tool']['name'] for r in keep]
    assert len(gone) == len(reg) - 2, len(gone)
    eps = {k: {'command': '/bin/false', 'args': []} for k in ('dailyrecord', 'paper1', 'paper2', 'saved', 'direct_probe')}
    raw, names = ns['prune_endpoints'](json.dumps(eps).encode())
    assert names == ['paper1', 'paper2', 'saved'] and sorted(json.loads(raw)) == ['dailyrecord', 'direct_probe'], names
    plain = json.dumps({'dailyrecord': eps['dailyrecord']}).encode()
    assert ns['prune_endpoints'](plain) == (plain, [])
PY
# PC-R3: an older dailyrecord spec that carries --memory-bindings has the option moved to the bridge's base-level file (<base>/memory-bindings.json),
# never kept in the uid 10000 endpoint's new spec; the old generation and its restore stay byte-identical.
mroot=$tmp/mroot
mkdir -p "$mroot/arts/dr-old" "$mroot/ebase/releases/g-a"
printf 'export {}; // invented old dailyrecord bundle\n' >"$mroot/arts/dr-old/dailyrecord-server.mjs"
python3 -I - "$mroot/ebase/releases/g-a" "$mroot/arts/dr-old/dailyrecord-server.mjs" <<'PY'
import hashlib, json, os, sys
d, bundle = sys.argv[1:]
sha = lambda b: hashlib.sha256(b).hexdigest()
config = d + '/synthetic-config.json'
open(config, 'wb').write(b'{}')
config_sha = sha(b'{}')
launcher = d + '/native-endpoint-v2.py'
open(launcher, 'w').write('raise SystemExit(1)\n')
spec = {'argv': ['/usr/local/bin/bun', bundle, '--memory-bindings', '/usr/local/bin/edu-academy-memory', '/var/lib/academy-read/store.sqlite', '--dailyrecord-native', config, config_sha],
        'pins': {bundle: sha(open(bundle, 'rb').read()), config: config_sha}}
prefix = ['--wait', '45', '--conflict-exit-code', '75', d + '/account.lock', '/usr/bin/python3', launcher]
ep = {'dailyrecord': {'command': '/usr/bin/flock', 'args': prefix + [json.dumps(spec)]}}
files = {'routing.json': b'{}', 'registry.json': b'[]\n', 'endpoints.json': json.dumps(ep, indent=1).encode(), 'server.mjs': b'export {};\n'}
for name, data in files.items(): open(os.path.join(d, name), 'wb').write(data)
open(os.path.join(d, 'bridge-pin.json'), 'w').write(json.dumps({'path': os.path.join(d, 'server.mjs'), 'sha256': sha(files['server.mjs'])}))
pointer = {'schemaVersion': 'academy.mcp-release/1', 'generation': 'g-a'}
for k in ('routing', 'registry', 'endpoints'): pointer[k] = {'path': os.path.join(d, k + '.json'), 'sha256': sha(files[k + '.json'])}
open(os.path.join(d, 'release.json'), 'w').write(json.dumps(pointer))
PY
cp "$mroot/ebase/releases/g-a/release.json" "$mroot/ebase/release.json"
mb_before=$(cd "$mroot/ebase/releases/g-a" && sha256sum endpoints.json release.json)
direct_reads_install_preserves_bridge_memory_bindings() {
  local mbf=$mroot/ebase/memory-bindings.json other='{"schemaVersion":"academy.memory-bindings/1","memoryBin":"/usr/local/bin/other-memory","storePath":"/var/lib/other/store.sqlite"}'
  local hookenv=(env ACADEMY_MCP_INSTALL_TEST_BUILD="$hook" ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp")
  # MJ-8: a staging run (no --activate) never writes <base>/memory-bindings.json; the generation carries it.
  run 0 o "${hookenv[@]}" python3 -I "$inst/endpoint_install.py" "$commit" g-m art-m --base "$mroot/ebase" --artifacts "$mroot/arts"
  grep -q '^memory-bindings staged ' o || fail "memory-bindings: no staged line: $(cat o)"
  [ ! -e "$mbf" ] || fail "memory-bindings: a staging run wrote the base file"
  python3 -I - "$mroot/ebase" <<'PY' || fail "memory-bindings content"
import json, os, stat, sys
b = sys.argv[1]
mb = json.load(open(b + '/releases/g-m/memory-bindings.json'))
assert mb == {'schemaVersion': 'academy.memory-bindings/1', 'memoryBin': '/usr/local/bin/edu-academy-memory', 'storePath': '/var/lib/academy-read/store.sqlite'}, mb
assert stat.S_IMODE(os.stat(b + '/releases/g-m/memory-bindings.json').st_mode) == 0o600
new = open(b + '/releases/g-m/endpoints.json').read()
assert '--memory-bindings' not in new and 'academy-read' not in new, 'the uid 10000 spec still carries the store'
old = json.load(open(b + '/releases/g-a/endpoints.json'))['dailyrecord']['args'][-1]
assert '--memory-bindings' in old, 'the old generation was rewritten'
PY
  [ "$(cd "$mroot/ebase/releases/g-a" && sha256sum endpoints.json release.json)" = "$mb_before" ] || fail "memory-bindings: the old generation changed"
  # An existing base file that differs from the copied option refuses (staging and activation), and writes nothing.
  printf '%s' "$other" >"$mbf"; chmod 600 "$mbf"
  run 1 o "${hookenv[@]}" python3 -I "$inst/endpoint_install.py" "$commit" g-c art-c --base "$mroot/ebase" --artifacts "$mroot/arts"
  grep -q '^memory_bindings_conflict@' o.err || fail "memory-bindings: no conflict at staging: $(cat o.err)"
  [ ! -e "$mroot/ebase/releases/g-c" ] && [ ! -e "$mroot/ebase/releases/.g-c.staging" ] || fail "memory-bindings: a refused staging left a generation"
  run 1 o env ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp" python3 -I "$inst/endpoint_install.py" "$commit" g-m art-m --base "$mroot/ebase" --artifacts "$mroot/arts" --activate
  grep -q '^memory_bindings_conflict@' o.err || fail "memory-bindings: no conflict at activation: $(cat o.err)"
  cmp -s "$mroot/ebase/release.json" "$mroot/ebase/releases/g-a/release.json" || fail "memory-bindings: a refused activation moved the pointer"
  [ "$(cat "$mbf")" = "$other" ] && [ ! -e "$mroot/ebase/pointers" ] || fail "memory-bindings: a refused activation changed the file or kept something"
  rm -f "$mbf"
  # Activation (the read-back through the launcher fails in the scratch base, which is expected): the file is written, 0600, after the check, and the prior state (absent) is kept.
  run 1 o env ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp" python3 -I "$inst/endpoint_install.py" "$commit" g-m art-m --base "$mroot/ebase" --artifacts "$mroot/arts" --activate
  grep -q '^memory-bindings written ' o && grep -q '^activated g-m previous g-a' o || fail "memory-bindings: activation lines: $(cat o)"
  cmp -s "$mbf" "$mroot/ebase/releases/g-m/memory-bindings.json" || fail "memory-bindings: the activated file is not the staged one"
  [ "$(stat -c %a "$mbf")" = 600 ] || fail "memory-bindings: file mode $(stat -c %a "$mbf")"
  [ -f "$mroot/ebase/pointers/memory-bindings.before-g-m.ebase.absent" ] && [ -f "$mroot/ebase/pointers/pointer.before-g-m.ebase.json" ] || fail "memory-bindings: no kept prior state"
  # Restore: the kept pointer is back and the file is gone again (it did not exist before the install).
  run 1 o env ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp" python3 -I "$inst/loop_install.py" --restore "$mroot/ebase/pointers/pointer.before-g-m.ebase.json" --base "$mroot/ebase"
  grep -q '^memory-bindings removed ' o && [ "$(grep -c '^restored g-a' o)" = 1 ] || fail "memory-bindings: restore lines: $(cat o)"
  [ ! -e "$mbf" ] && cmp -s "$mroot/ebase/release.json" "$mroot/ebase/releases/g-a/release.json" || fail "memory-bindings: restore did not bring the prior state back"
  # An equal existing file stays as it is; its bytes are kept and a restore writes them back.
  cp "$mroot/ebase/releases/g-m/memory-bindings.json" "$mbf"; chmod 600 "$mbf"; local before; before=$(sha "$mbf")
  rm -f "$mroot/ebase/pointers/pointer.before-g-m.ebase.json" "$mroot/ebase/pointers/memory-bindings.before-g-m.ebase.absent"
  run 1 o env ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp" python3 -I "$inst/endpoint_install.py" "$commit" g-m art-m --base "$mroot/ebase" --artifacts "$mroot/arts" --activate
  [ "$(sha "$mbf")" = "$before" ] && [ -f "$mroot/ebase/pointers/memory-bindings.before-g-m.ebase.json" ] || fail "memory-bindings: an equal file changed or its state was not kept"
  printf 'x' >"$mbf"   # whatever the file became since, a restore puts the kept bytes back
  run 1 o env ACADEMY_MCP_INSTALL_TEST_ROOT="$tmp" python3 -I "$inst/loop_install.py" --restore "$mroot/ebase/pointers/pointer.before-g-m.ebase.json" --base "$mroot/ebase"
  [ "$(sha "$mbf")" = "$before" ] && grep -q '^memory-bindings restored ' o || fail "memory-bindings: restore of an existing file: $(cat o)"
}
direct_reads_install_preserves_bridge_memory_bindings
# 9. policy_install.py: the --dailyrecord-policy safeguard of every spec that carries one moves to the commit's file, in a
# new generation; nothing else of a spec changes; refusals write nothing; --activate keeps the old pointer and
# loop_install.py --restore brings it back (the launcher read-back fails in the scratch base, which is expected).
policy_install_moves_the_pinned_safeguard() {
  local proot=$tmp/policy pb C want d g a
  pb=$proot/pbase; C=$(git -C "$root" rev-parse HEAD)
  want=$(git -C "$root" show "$C:apps/academy/dc-gang-a/src/contracts/parentInternalLanguage.ts" | sha256sum | cut -d' ' -f1)
  d=$pb/releases/g-a; mkdir -p "$d" "$proot/arts"
  printf '{}' >"$d/routing.json"; printf '[]\n' >"$d/registry.json"; printf 'export {};\n' >"$d/server.mjs"
  printf '{"path":"%s","sha256":"%s"}' "$d/server.mjs" "$(sha "$d/server.mjs")" >"$d/bridge-pin.json"
  python3 -I - "$d/endpoints.json" <<'PY'
import hashlib, json, pathlib, sys
d = pathlib.Path(sys.argv[1]).parent
pins = {}
for basename, data in [('dailyrecord-server.mjs', b'export {};'), ('policy.md', b'Old policy'), ('parentInternalLanguage.ts', b'Old safeguard')]:
    path = d / basename
    path.write_bytes(data)
    pins[str(path)] = hashlib.sha256(data).hexdigest()
entry, policy, safeguard = pins
inner = {'argv': ['--no-env-file', entry, '--dailyrecord-policy', policy, pins[policy], safeguard, pins[safeguard], '--other', 'x'], 'pins': pins}
spec = lambda: {'command': '/bin/false', 'args': ['--wait', '45', json.dumps(inner)]}
open(sys.argv[1], 'w').write(json.dumps({'dailyrecord': spec(), 'direct_probe': spec(), 'other': {'command': '/bin/false', 'args': []}}, indent=1))
PY
  printf '{"schemaVersion":"academy.mcp-release/1","generation":"g-a"' >"$d/release.json"
  for k in routing registry endpoints; do printf ',"%s":{"path":"%s","sha256":"%s"}' "$k" "$d/$k.json" "$(sha "$d/$k.json")" >>"$d/release.json"; done
  printf '}\n' >>"$d/release.json"; cp "$d/release.json" "$pb/release.json"
  local prior_guard; prior_guard=$(sha "$d/parentInternalLanguage.ts")
  local before; before=$(cd "$proot" && find pbase arts -printf '%p %s %m\n' | LC_ALL=C sort; cat pbase/release.json)
  run 2 o python3 -I "$inst/policy_install.py"
  grep -q '^usage:' o.err || fail "policy_install usage"
  run 2 o python3 -I "$inst/policy_install.py" "$C" g-b sg --base "$pb"
  grep -q -- '--artifacts' o.err || fail "policy_install without --artifacts"
  run 2 o python3 -I "$inst/policy_install.py" "$C" ../g-b sg --base "$pb" --artifacts "$proot/arts"
  run 1 o python3 -I "$inst/policy_install.py" 0000000000000000000000000000000000000000 g-b sg --base "$pb" --artifacts "$proot/arts"
  grep -q '^commit_unknown' o.err || fail "policy_install unknown commit: $(cat o.err)"
  [ "$(cd "$proot" && find pbase arts -printf '%p %s %m\n' | LC_ALL=C sort; cat pbase/release.json)" = "$before" ] || fail "policy_install: a refusal wrote something"
  # Staging: only new paths; both specs that carry the option change, the third does not.
  run 0 o python3 -I "$inst/policy_install.py" "$C" g-b sg --base "$pb" --artifacts "$proot/arts"
  grep -q "^staged g-b from ${C:0:12} safeguard ${want:0:12} replaces ${prior_guard:0:12} endpoints dailyrecord,direct_probe" o || fail "policy_install staged line: $(cat o)"
  cmp -s "$pb/release.json" "$d/release.json" || fail "policy_install: staging moved the pointer"
  [ "$(stat -c %a "$proot/arts/sg")" = 700 ] && [ "$(stat -c %a "$proot/arts/sg/parentInternalLanguage.ts")" = 600 ] || fail "policy_install: artifact modes"
  [ "$(sha "$proot/arts/sg/parentInternalLanguage.ts")" = "$want" ] || fail "policy_install: artifact is not the commit's file"
  python3 -I - "$pb/releases/g-b/endpoints.json" "$d/endpoints.json" "$proot/arts/sg/parentInternalLanguage.ts" "$want" <<'PY' || fail "policy_install: new endpoints.json"
import json, sys
new, old, path, want = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])), sys.argv[3], sys.argv[4]
assert new['other'] == old['other']
for ep in ('dailyrecord', 'direct_probe'):
    assert new[ep]['args'][:2] == old[ep]['args'][:2]
    a, b = json.loads(new[ep]['args'][2]), json.loads(old[ep]['args'][2])
    j = a['argv'].index('--dailyrecord-policy')
    assert a['argv'][j+3:j+5] == [path, want] and a['argv'][:j+3] == b['argv'][:j+3] and a['argv'][j+5:] == b['argv'][j+5:]
    old_guard = b['argv'][j+3]
    assert old_guard not in a['pins'] and a['pins'][path] == want
    assert {k: v for k, v in a['pins'].items() if k != path} == {k: v for k, v in b['pins'].items() if k != old_guard}
PY
  python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])); assert p["path"]==sys.argv[2]' "$pb/releases/g-b/bridge-pin.json" "$pb/releases/g-b/server.mjs" || fail "policy_install: bridge pin of the new generation"
  run 1 o python3 -I "$inst/policy_install.py" "$C" g-b sg2 --base "$pb" --artifacts "$proot/arts"
  grep -q '^generation_exists@' o.err || fail "policy_install: generation exists"
  run 1 o python3 -I "$inst/policy_install.py" "$C" g-c sg --base "$pb" --artifacts "$proot/arts"
  grep -q '^artifact_exists@' o.err || fail "policy_install: artifact exists"
  # Activation and restore.
  run 1 o python3 -I "$inst/policy_install.py" "$C" g-c sg3 --base "$pb" --artifacts "$proot/arts" --kept "$proot/kept" --activate
  grep -q '^activated g-c previous g-a' o || fail "policy_install activation: $(cat o o.err)"
  python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["generation"]=="g-c"' "$pb/release.json" || fail "policy_install: pointer not swapped"
  run 1 o python3 -I "$inst/loop_install.py" --restore "$proot/kept/pointer.before-g-c.pbase.json" --base "$pb"
  cmp -s "$pb/release.json" "$d/release.json" || fail "policy_install: restore did not bring g-a back"
  # A base whose specs carry no --dailyrecord-policy: refused before any write.
  python3 -I -c 'import json,sys; json.dump({"dailyrecord":{"command":"/bin/false","args":["{\"argv\": [], \"pins\": {}}"]}}, open(sys.argv[1],"w"))' "$proot/e.json"
  g=$pb/releases/g-a; a=$(sha "$g/endpoints.json")
  cp "$proot/e.json" "$g/endpoints.json"
  python3 -I -c 'import json,sys,hashlib; p=json.load(open(sys.argv[1])); p["endpoints"]["sha256"]=hashlib.sha256(open(sys.argv[2],"rb").read()).hexdigest(); json.dump(p, open(sys.argv[1],"w"))' "$pb/release.json" "$g/endpoints.json"
  run 1 o python3 -I "$inst/policy_install.py" "$C" g-d sg4 --base "$pb" --artifacts "$proot/arts"
  grep -q '^policy_argument_missing' o.err || fail "policy_install: no policy argument: $(cat o.err)"
  [ ! -e "$pb/releases/g-d" ] && [ ! -e "$proot/arts/sg4" ] || fail "policy_install: a refusal wrote a generation or an artifact"
}
policy_install_moves_the_pinned_safeguard

# V2 qualification uses only synthetic endpoint configs, files, launchers and lock paths.
mk_v2_base() {
  local r=$1
  mkdir -p "$r/base/releases/v1" "$r/artifacts" "$r/legacy"
  local bun; bun=$(command -v bun)
  cat >"$r/native-endpoint-v2.py" <<'PY'
import json, os, shutil, sys
from pathlib import Path
argv = json.loads(sys.argv[-1])['argv']
with Path(__file__).with_name('spawned').open('a') as out:
    out.write('native\n')
if argv[0] == '--no-env-file':
    argv.insert(0, shutil.which('bun'))
os.execv(argv[0], argv)
PY
  cat >"$r/pc-render-endpoint.py" <<'PY'
import json, os, shutil, sys
argv = json.loads(sys.argv[-1])['argv']
bun = shutil.which('bun')
os.execv(bun, [bun, *argv])
PY
  cat >"$r/mcp.mjs" <<'JS'
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
const base = process.env.ACADEMY_MCP_INSTALL_DIR;
for await (const line of createInterface({input: process.stdin})) {
  const {id, method} = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') result = {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
  if (method === 'tools/list') result = {tools: []};
  if (method === 'tools/call') {
    const release = JSON.parse(readFileSync(base+'/release.json','utf8'));
    const {dailyrecord} = JSON.parse(readFileSync(release.endpoints.path,'utf8'));
    const args = JSON.parse(dailyrecord.args.at(-1)).argv;
    const manifest = args[args.indexOf('--runtime-identity')+1];
    const lockPath = JSON.parse(readFileSync(manifest,'utf8')).accountLockPath;
    result = {structuredContent:{schemaVersion:release.schemaVersion,generation:release.generation,
      lockPath,sessionCacheActive:!args.includes('--no-session-cache')}};
  }
  console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
}
JS
  cat >"$r/non-mcp.mjs" <<'JS'
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const [flag, path, expected] = process.argv.slice(2);
if (flag !== '--runtime-identity' || digest(readFileSync(path)) !== expected) process.exit(1);
const manifest = JSON.parse(readFileSync(path,'utf8'));
const input = await new Response(Bun.stdin.stream()).json();
if (input.operation !== 'identity') process.exit(1);
console.log(JSON.stringify({operation:'identity',sha256:digest(readFileSync(process.argv[1])),
  endpointIdentity:{status:'qualified',endpoint:manifest.endpoint,manifestSha256:expected}}));
JS
  cat >"$r/build" <<'SH_BUILD'
#!/bin/sh
set -eu
case ${2##*/} in
  server.mjs) src=src/neutral-server.ts; fallback=mcp.mjs ;;
  pc_render-server.mjs) src=src/pc-render-server.ts; fallback=non-mcp.mjs ;;
  direct_probe-server.mjs) src=src/direct-probe-server.ts; fallback=non-mcp.mjs ;;
  direct-probe.mjs) src=scripts/direct-probe.ts; fallback=mcp.mjs ;;
  *) src=; fallback=mcp.mjs ;;
esac
if [ -n "$src" ] && [ -d "$FIXTURE_MODULE/node_modules" ]; then
  "$PATH_BUN_FIXTURE" build "$FIXTURE_MODULE/$src" --target=bun --outfile="$2"
else
  cp "$(dirname "$0")/$fallback" "$2"
fi
SH_BUILD
  chmod +x "$r/build"
  cat >"$r/base/launcher.mjs" <<'JS'
import {readFileSync} from 'node:fs';
const base = process.env.ACADEMY_MCP_INSTALL_DIR;
const pointer = JSON.parse(readFileSync(base+'/release.json','utf8'));
const child = Bun.spawn([process.execPath,'--no-env-file',base+'/releases/'+pointer.generation+'/server.mjs'],
  {stdin:'inherit',stdout:'inherit',stderr:'inherit'});
process.on('SIGTERM',()=>child.kill());
process.exit(await child.exited);
JS
  cp "$r/mcp.mjs" "$r/legacy/dailyrecord-server.mjs"
  cp "$r/mcp.mjs" "$r/base/releases/v1/server.mjs"
  python3 -I - "$r" "$bun" <<'PY'
import hashlib, json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
base = root / 'base'
gen = base / 'releases/v1'
def pin(file):
    return {'path': str(file), 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()}
def write(file, data):
    file.write_text(json.dumps(data) + '\n')
    return pin(file)
legacy = root / 'legacy'
files = {name: legacy / name for name in ('policy.md', 'guard.ts', 'config.json', 'pc-key', 'known-hosts')}
for name, file in files.items():
    file.write_text('synthetic ' + name + '\n')
bundle = legacy / 'dailyrecord-server.mjs'
policy, guard, config, pc_key, known_hosts = files.values()
pins = {p['path']: p['sha256'] for p in map(pin, (bundle, policy, guard, config))}
argv = [sys.argv[2], '--no-env-file', str(bundle),
        '--dailyrecord-policy', str(policy), pins[str(policy)], str(guard), pins[str(guard)],
        '--dailyrecord-native', str(config), pins[str(config)],
        '--pc-executor', 'fixture@fixture.invalid', str(pc_key), str(known_hosts), 'C:\\Fixture',
        '--no-session-cache', '--memory-bindings', str(root / 'memory'), str(root / 'store')]
prefix = ['--wait', '45', '--conflict-exit-code', '75', str(root / 'prior.lock'),
          '/usr/bin/python3', '-I', str(root / 'native-endpoint-v2.py')]
spec = {'command': '/usr/bin/flock', 'args': [*prefix, json.dumps({'argv': argv, 'pins': pins})],
        'env': {'PATH_BUN_FIXTURE': sys.argv[2]}}
pointer = {'schemaVersion': 'academy.mcp-release/1', 'generation': 'v1'}
pointer['routing'] = write(gen / 'routing.json', {})
pointer['endpoints'] = write(gen / 'endpoints.json', {'dailyrecord': spec})
pointer['registry'] = write(gen / 'registry.json', [])
pointer['surface'] = write(gen / 'surface.json', {'schemaVersion': 'academy.mcp-surface/1',
    'tools': [{'name': 'academy_runtime_identity', 'description': 'Build identity'}]})
write(gen / 'bridge-pin.json', pin(gen / 'server.mjs'))
write(gen / 'release.json', pointer)
write(base / 'release.json', pointer)
PY
}
v2env() {
  local r=$1; shift
  env ACADEMY_MCP_INSTALL_TEST_ROOT="$r" PATH_BUN_FIXTURE="$(command -v bun)" FIXTURE_MODULE="$(dirname "$inst")" "$@"
}
v2stage() {
  local r=$1 gen=$2; shift 2
  v2env "$r" env ACADEMY_MCP_INSTALL_TEST_BUILD="$r/build" python3 -I "$inst/endpoint_install.py"     "$commit" "$gen" "$gen" --format 2 --base "$r/base" --artifacts "$r/artifacts"     --pc-render-launcher "$r/pc-render-endpoint.py" "$@"
}

v2_invalid_graph_preserves_pointer() {
  local r=$tmp/v2-invalid b=$tmp/v2-invalid/base
  mk_v2_base "$r"
  run 0 o v2env "$r" env ACADEMY_MCP_INSTALL_TEST_BUILD="$r/build" python3 -I "$inst/endpoint_install.py" \
    "$commit" canonical canonical --format 2 --base "$b" --artifacts "$r/artifacts"
  cmp -s "$inst/pc-render-endpoint.py" "$b/releases/canonical/pc-render-endpoint.py" || fail "default PC launcher differs from source"
  python3 -I - "$b/releases/canonical/endpoints.json" <<'PY'
import json,sys
e = json.load(open(sys.argv[1]))
for name in ('dailyrecord', 'direct_probe'):
    a = e[name]['args']
    assert a[:5] == ['--wait','45','--conflict-exit-code','75','/var/lib/academy-read/native-academy-account.lock']
    assert '--no-session-cache' not in json.loads(a[-1])['argv']
assert e['pc_render']['command'] != '/usr/bin/flock'
PY
  [ ! -e "$r/spawned" ] || fail "canonical lock check spawned an endpoint"
  run 1 o v2env "$r" python3 -I "$inst/endpoint_install.py" "$commit" canonical canonical \
    --format 2 --base "$b" --artifacts "$r/artifacts" --probe
  grep -q '^install_test_path_outside_root@account-lock' o.err && [ ! -e "$r/spawned" ] ||
    fail "v2 target lock was not confined before any probe"
  run 1 o v2stage "$r" outside-lock --account-lock "$tmp/outside.lock" --probe
  grep -q '^install_test_path_outside_root@account-lock' o.err || fail "outside lock override refusal"
  run 1 o v2env "$r" python3 -I "$inst/endpoint_install.py" "$commit" outside-pc outside-pc --format 2     --base "$b" --artifacts "$r/artifacts" --pc-render-launcher "$tmp/pc-render-endpoint.py" --probe
  grep -q '^install_test_path_outside_root@pc-render-launcher' o.err || fail "outside PC override refusal"
  mkdir "$tmp/launcher-outside"
  cp "$r/native-endpoint-v2.py" "$tmp/launcher-outside/"
  run 0 o v2stage "$r" outside-launcher --account-lock "$r/account.lock" \
    --native-launcher "$tmp/launcher-outside/native-endpoint-v2.py"
  run 1 o v2env "$r" python3 -I "$inst/endpoint_install.py" "$commit" outside-launcher outside-launcher \
    --format 2 --base "$b" --artifacts "$r/artifacts" --probe
  grep -q '^install_test_path_outside_root@launcher' o.err && [ ! -e "$r/spawned" ] &&
    [ ! -e "$tmp/launcher-outside/spawned" ] || fail "v2 target launcher was not confined before any probe"
  run 0 o v2stage "$r" v2 --account-lock "$r/account.lock"
  local d=$b/releases/v2 m=$r/artifacts/v2/dailyrecord-manifest.json
  cp "$b/release.json" "$r/before.pointer"
  cp "$b/releases/v1/endpoints.json" "$r/legacy-v1-endpoints.json"
  cp "$d/memory-bindings.json" "$b/memory-bindings.json"
  cp "$b/memory-bindings.json" "$r/before.memory"
  local activate=(python3 -I "$inst/endpoint_install.py" "$commit" v2 v2 --base "$b" --artifacts "$r/artifacts" --activate)
  run 1 o env -u ACADEMY_MCP_INSTALL_TEST_ROOT "${activate[@]}"
  grep -q '^install_test_root_missing' o.err || fail "testBuild activated without its root"
  cp "$d/endpoints.json" "$r/endpoints"
  cp "$d/release.json" "$r/release"
  local fault
  for fault in wrong-launcher misplaced-json pin-drift unreadable-manifest prior-lock prior-launcher missing-caller textbook; do
    cp "$r/endpoints" "$d/endpoints.json"
    cp "$r/release" "$d/release.json"
    python3 -I - "$r" "$fault" <<'PY'
import hashlib, json, sys
from pathlib import Path
r, fault = Path(sys.argv[1]), sys.argv[2]
base = r / 'base'
prior = fault.startswith('prior-')
d = base / 'releases' / ('v1' if prior else 'v2')
pointer = base / 'release.json' if prior else d / 'release.json'
p = json.loads(pointer.read_bytes())
ep = Path(p['endpoints']['path'])
specs = json.loads(ep.read_bytes())
args = specs['dailyrecord']['args']
if fault == 'wrong-launcher':
    args[-2] = str(r / 'wrong.py')
elif fault == 'misplaced-json':
    args.insert(0, args.pop())
elif fault == 'pin-drift':
    spec = json.loads(args[-1])
    spec['pins'][spec['argv'][2]] = '0' * 64
    args[-1] = json.dumps(spec)
elif fault == 'unreadable-manifest':
    Path(p['endpointIdentities']['dailyrecord']['path']).chmod(0o600)
elif fault == 'prior-lock':
    args[4] = str(r.parent / 'outside.lock')
elif fault == 'prior-launcher':
    args[-2] = str(r.parent / 'native-endpoint-v2.py')
elif fault == 'missing-caller':
    (d / 'direct-probe.mjs').rename(r / 'direct-probe.mjs')
elif fault == 'textbook':
    p['textbookStructure']['sha256'] = '0' * 64
ep.write_text(json.dumps(specs))
p['endpoints']['sha256'] = hashlib.sha256(ep.read_bytes()).hexdigest()
pointer.write_text(json.dumps(p))
PY
    cp "$b/release.json" "$r/at-refusal.pointer"
    run 1 o v2env "$r" "${activate[@]}" --probe
    case "$fault" in
      prior-lock) grep -q '^install_test_path_outside_root@account-lock' o.err ;;
      prior-launcher) grep -q '^install_test_path_outside_root@launcher' o.err ;;
      missing-caller) grep -q '^direct_probe_caller_missing' o.err ;;
      textbook) grep -q '^copy_hash_mismatch@textbookStructure' o.err ;;
      *) grep -q '^release_endpoint_identity_mismatch' o.err ;;
    esac || fail "$fault: $(cat o.err)"
    cmp -s "$r/at-refusal.pointer" "$b/release.json" && cmp -s "$r/before.memory" "$b/memory-bindings.json" ||
      fail "$fault changed the active files"
    [ ! -e "$r/spawned" ] || fail "$fault spawned an endpoint"
    if [ "$fault" = wrong-launcher ]; then
      cp "$d/release.json" "$b/release.json"
      run 1 o v2env "$r" python3 -I "$inst/endpoint_install.py" "$commit" invalid-named invalid-named \
        --base "$b" --artifacts "$r/artifacts" --endpoint direct_probe
      grep -q '^release_endpoint_identity_mismatch' o.err && [ ! -e "$b/releases/invalid-named" ] &&
        cmp -s "$d/release.json" "$b/release.json" && cmp -s "$r/before.memory" "$b/memory-bindings.json" ||
        fail "a named install mutated an invalid v2 base"
      cp "$r/before.pointer" "$b/release.json"
    fi
    chmod 644 "$m"
    if [ "$fault" = missing-caller ]; then mv "$r/direct-probe.mjs" "$d/"; fi
    if [[ "$fault" == prior-* ]]; then
      # Reset the mutated prior graph and verify the before-state for the next refusal.
      cp "$r/legacy-v1-endpoints.json" "$b/releases/v1/endpoints.json"
      cp "$r/before.pointer" "$b/release.json"
    fi
  done
}
v2_scratch_identity_and_restore() {
  local r=$tmp/v2-use b=$tmp/v2-use/base
  mk_v2_base "$r"
  run 0 o v2stage "$r" v2 --account-lock "$r/account.lock"
  run 0 o v2env "$r" python3 -I "$inst/endpoint_install.py" "$commit" v2 v2     --format 2 --base "$b" --artifacts "$r/artifacts" --probe --activate
  grep -q '^probe direct_probe of v2 identity ' o && grep -q '^probe pc_render of v2 identity ' o ||
    fail "v2 non-MCP identity probes: $(cat o o.err)"
  run 0 o v2env "$r" python3 -I "$inst/policy_install.py" "$commit" policy policy     --base "$b" --artifacts "$r/artifacts" --policy --probe --activate
  grep -q '^activated policy previous v2' o || fail "policy on v2: $(cat o o.err)"
  run 0 o v2env "$r" python3 -I "$inst/registry_surface_install.py" surface "$b/releases/policy/surface.json" dailyrecord -     --base "$b" --commit "$commit" --activate
  run 0 o v2env "$r" env ACADEMY_MCP_INSTALL_TEST_BUILD="$r/build" python3 -I "$inst/endpoint_install.py"     "$commit" named named --endpoint pc_render --entry src/pc-render-server.ts --base "$b" --artifacts "$r/artifacts" --probe --activate
  grep -q '^probe pc_render of named identity ' o && grep -q '^activated named previous surface' o ||
    fail "named v2 install: $(cat o o.err)"
  run 0 o v2env "$r" env ACADEMY_MCP_INSTALL_TEST_BUILD="$r/build" python3 -I "$inst/loop_install.py" "$commit" loop none     --base "$b" --format 2 --artifacts "$r/artifacts" --artifact-name loop --account-lock "$r/account.lock"     --native-launcher "$r/native-endpoint-v2.py" --pc-render-launcher "$r/pc-render-endpoint.py"
  cmp -s "$b/release.json" "$b/releases/named/release.json" || fail "loop staging moved the pointer"
  [ -f "$b/releases/loop/direct-probe.mjs" ] || fail "loop assembly omitted the probe caller"
  python3 -I - "$b" "$r/account.lock" "$(command -v bun)" <<'PY'
import hashlib, json, os, stat, subprocess, sys
from pathlib import Path
base, lock, bun = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
release = json.loads((base / 'release.json').read_bytes())
assert release['schemaVersion'] == 'academy.mcp-release/2'
assert release['generation'] == 'named'
assert release['textbookStructure']['sha256'] == hashlib.sha256(Path(release['textbookStructure']['path']).read_bytes()).hexdigest()
eps = json.loads(Path(release['endpoints']['path']).read_bytes())
assert (base / 'releases/named/direct-probe.mjs').is_file()
for name, ref in release['endpointIdentities'].items():
    mf = Path(ref['path'])
    assert stat.S_IMODE(mf.stat().st_mode) in (0o644, 0o444)
    manifest = json.loads(mf.read_bytes())
    wrapped = json.loads(eps[name]['args'][-1])
    assert wrapped['pins'] == {**{a['path']: a['sha256'] for a in manifest['artifacts']}, str(mf): ref['sha256']}
    if name == 'pc_render':
        assert 'accountLockPath' not in manifest and '--pc-executor' in wrapped['argv']
    else:
        assert manifest['accountLockPath'] == lock and '--pc-executor' not in wrapped['argv']
assert not any(r['endpoint'] in {'direct_probe', 'pc_render'} for r in json.loads(Path(release['registry']['path']).read_bytes()))
assert [t['name'] for t in json.loads(Path(release['surface']['path']).read_bytes())['tools']] == ['academy_runtime_identity']
requests = [{'id':1,'method':'initialize','params':{'protocolVersion':'2025-06-18','capabilities':{},'clientInfo':{'name':'fixture','version':'1'}}},
            {'method':'notifications/initialized'}, {'id':2,'method':'tools/call','params':{'name':'academy_runtime_identity','arguments':{}}}]
with subprocess.Popen([bun, '--no-env-file', str(base / 'launcher.mjs')], env={**os.environ, 'ACADEMY_MCP_INSTALL_DIR': str(base)},
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
    child.stdin.write(''.join(json.dumps({'jsonrpc':'2.0', **m}) + '\n' for m in requests))
    child.stdin.flush()
    for line in child.stdout:
        msg = json.loads(line)
        if msg.get('id') == 2:
            identity = msg['result']['structuredContent']
            assert identity['sessionCacheActive'] is True and identity['lockPath'] == lock
            assert identity['generation'] == release['generation'] and identity['schemaVersion'] == release['schemaVersion']
            break
    else:
        raise AssertionError('runtime identity response missing')
    child.terminate()
PY
  cp "$b/release.json" "$r/v2.pointer"; cp "$b/memory-bindings.json" "$r/v2.memory"
  run 0 o v2env "$r" python3 -I "$inst/loop_install.py" --restore "$b/pointers/pointer.before-v2.base.json" --base "$b"
  cmp -s "$b/release.json" "$b/releases/v1/release.json" && [ ! -e "$b/memory-bindings.json" ] ||
    fail "v2 to v1 did not restore exact prior state"
  local kept; kept=$(sed -n 's/^kept //p' o)
  cp "$b/releases/named/server.mjs" "$r/bridge.original"
  printf '\n// fixture drift\n' >>"$b/releases/named/server.mjs"
  run 1 o v2env "$r" python3 -I "$inst/loop_install.py" --restore "$kept" --base "$b"
  grep -q '^restore_hash_mismatch@bridge' o.err && cmp -s "$b/release.json" "$b/releases/v1/release.json" &&
    [ ! -e "$b/memory-bindings.json" ] || fail "refused v2 restore changed the v1 state"
  cp "$r/bridge.original" "$b/releases/named/server.mjs"
  run 0 o v2env "$r" python3 -I "$inst/loop_install.py" --restore "$kept" --base "$b"
  cmp -s "$b/release.json" "$r/v2.pointer" && cmp -s "$b/memory-bindings.json" "$r/v2.memory" ||
    fail "v1 to v2 did not restore exact prior state"
}
v2_invalid_graph_preserves_pointer
v2_scratch_identity_and_restore
echo "test-academy-mcp-install: ok"
