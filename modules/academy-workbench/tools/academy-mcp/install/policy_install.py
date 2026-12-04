#!/usr/bin/env python3
# Moves the parent safeguard (and, with --policy, the DailyRecord authoring policy) that the dailyrecord endpoint reads
# through its pinned --dailyrecord-policy arguments to the files of a merged commit, as a new generation.
# Usage: python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/policy_install.py <commit> <generation> <artifact-name>
#          --base <dir> --artifacts <dir> [--kept <dir>] [--owner-uid <n>] [--policy] [--probe] [--activate]
# Restore: python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py --restore <kept> --base <base>.
# The source checkout is the top of the Git work tree this script lies in; the files are read with git show at <commit>,
# nothing is built. The safeguard is apps/academy/dc-gang-a/src/contracts/parentInternalLanguage.ts, qualified as the
# endpoint's loader reads it (src/dailyrecord-tools.ts: exactly one canonical line each of parentInternalLanguage and
# parentDailyRecordLines, each a regular expression bun compiles); the policy is apps/academy/dc-gang-a/docs/daily-record-authoring-policy.md
# (it holds "# DailyRecord authoring policy").
# Stage (only new paths are written): <artifacts>/<artifact-name>/ (0700) with the file(s) (0600, owned by --owner-uid when
# given); releases/<generation> with the routing, registry, surface and bridge of the pointer's generation (each checked
# against its pin) and an endpoints.json in which every endpoint whose JSON argument carries --dailyrecord-policy has the
# safeguard (and policy) path and sha256 swapped in its argv and in its pins; every other byte of the spec is kept.
# --probe: start each changed MCP endpoint exactly as the new endpoints.json does and list its tools (it waits for the
# account lock as a lesson read does). --activate: keep the old pointer's bytes under --kept (default <base>/pointers),
# swap the pointer by rename, read tools/list back through the base's launcher.
import argparse, hashlib, json, os, re, shutil, subprocess, sys
MOD = 'modules/academy-workbench/tools/academy-mcp'
SELF = os.path.realpath(__file__)
SAFEGUARD = 'apps/academy/dc-gang-a/src/contracts/parentInternalLanguage.ts'
POLICY = 'apps/academy/dc-gang-a/docs/daily-record-authoring-policy.md'
# The host's bun (the launcher's), else the one on PATH (CI).
BUN = '/usr/local/bin/bun' if os.path.isfile('/usr/local/bin/bun') else shutil.which('bun')
def name(v):
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', v) or v in ('.', '..'): raise argparse.ArgumentTypeError('%r must match [A-Za-z0-9._-]{1,64}' % v)
    return v
ap = argparse.ArgumentParser(prog='policy_install.py', allow_abbrev=False,
    usage='python3 -I policy_install.py <commit> <generation> <artifact-name> --base <dir> --artifacts <dir> [--kept <dir>] [--owner-uid <n>] [--policy] [--probe] [--activate]')
ap.add_argument('commit')
ap.add_argument('generation', type=name)
ap.add_argument('artifact_name', type=name)
ap.add_argument('--base', required=True, metavar='<dir>')
ap.add_argument('--artifacts', required=True, metavar='<dir>')
ap.add_argument('--kept', metavar='<dir>')
ap.add_argument('--owner-uid', type=int, metavar='<n>')
ap.add_argument('--policy', action='store_true')
ap.add_argument('--probe', action='store_true')
ap.add_argument('--activate', action='store_true')
o = ap.parse_args()
BASE, gen = os.path.abspath(o.base), o.generation
ARTS = os.path.abspath(o.artifacts)
KEEP = os.path.abspath(o.kept) if o.kept else os.path.join(BASE, 'pointers')
sha = lambda b: hashlib.sha256(b).hexdigest()
def wfile(path, data, owner=None):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
    if owner is not None: os.chown(path, owner, owner)
def json_arg(args):
    idx = [i for i, x in enumerate(args) if x.startswith('{')]
    return idx[0] if len(idx) == 1 else None
def mcp_tools(cmd, env=None):
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    msgs = [{'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'policy-readback', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}]
    p.stdin.write(''.join(json.dumps(m) + '\n' for m in msgs).encode()); p.stdin.flush()
    result = None
    for line in p.stdout:
        try: m = json.loads(line)
        except ValueError: continue
        if m.get('id') == 2: result = m.get('result'); break
    p.stdin.close(); p.terminate(); err = p.stderr.read().decode()[-200:]; p.wait(timeout=30)
    if not result: sys.exit('readback_failed: ' + err.replace('\n', ' ')[-160:])
    return result
# The sources at the commit, qualified before any write.
REPO = subprocess.run(['git', '-C', os.path.dirname(SELF), 'rev-parse', '--show-toplevel'], capture_output=True, text=True, check=True).stdout.strip()
r = subprocess.run(['git', '-C', REPO, 'rev-parse', '--verify', '--quiet', o.commit + '^{commit}'], capture_output=True, text=True)
if r.returncode != 0: sys.exit('commit_unknown')
full = r.stdout.strip()
def show(path):
    r = subprocess.run(['git', '-C', REPO, 'show', full + ':' + path], capture_output=True)
    if r.returncode != 0: sys.exit('source_missing@' + path)
    return r.stdout
if not BUN: sys.exit('bun_missing')
guard = show(SAFEGUARD)
text = guard.decode('utf-8')
lines = {k: re.findall(r'^export const ' + k + r'=/(.+)/([imsu]*);$', text, re.M) for k in ('parentInternalLanguage', 'parentDailyRecordLines')}
for k, found in lines.items():
    if len(found) != 1: sys.exit('safeguard_unqualified@' + k)
    c = subprocess.run([BUN, '-e', 'new RegExp(process.argv[1], process.argv[2])', found[0][0], found[0][1]], capture_output=True)
    if c.returncode != 0: sys.exit('safeguard_regex_invalid@' + k)
policy = show(POLICY) if o.policy else None
if policy is not None and b'# DailyRecord authoring policy' not in policy: sys.exit('policy_unqualified')
# The active generation and its pins.
pointer_path = os.path.join(BASE, 'release.json')
if not os.path.isfile(pointer_path): sys.exit('base_pointer_missing@' + BASE)
old_bytes = open(pointer_path, 'rb').read(); old = json.loads(old_bytes); old_gen = old['generation']
if old.get('schemaVersion') != 'academy.mcp-release/1': sys.exit('release_format_unsupported')
rel = os.path.join(BASE, 'releases'); final = os.path.join(rel, gen); src = os.path.join(rel, old_gen)
if os.path.exists(final): sys.exit('generation_exists@' + final)
art = os.path.join(ARTS, o.artifact_name)
if os.path.lexists(art): sys.exit('artifact_exists@' + art)
copies = {}
for k in ('routing', 'registry', 'endpoints', 'surface'):
    if k not in old: continue
    if old[k]['path'] != os.path.join(src, k + '.json'): sys.exit('pointer_path_outside_base@' + k)
    b = open(old[k]['path'], 'rb').read()
    if sha(b) != old[k]['sha256']: sys.exit('copy_hash_mismatch@' + k)
    copies[k] = b
pin = json.loads(open(os.path.join(src, 'bridge-pin.json'), 'rb').read())
bridge = open(os.path.join(src, 'server.mjs'), 'rb').read()
if pin.get('path') != os.path.join(src, 'server.mjs') or pin.get('sha256') != sha(bridge): sys.exit('bridge_hash_mismatch')
# The new endpoints.json: the --dailyrecord-policy quadruple of each spec that carries one, and its pins.
new_guard = os.path.join(art, 'parentInternalLanguage.ts'); new_policy = os.path.join(art, 'daily-record-authoring-policy.md')
eps = json.loads(copies['endpoints']); changed = []; replaced = None
for ep_name, spec in eps.items():
    args = spec.get('args') if isinstance(spec, dict) else None
    i = json_arg(args) if isinstance(args, list) else None
    if i is None: continue
    inner = json.loads(args[i]); argv = inner.get('argv'); pins = inner.get('pins')
    if not isinstance(argv, list) or '--dailyrecord-policy' not in argv: continue
    if argv.count('--dailyrecord-policy') != 1 or not isinstance(pins, dict): sys.exit('policy_argument_unqualified@' + ep_name)
    j = argv.index('--dailyrecord-policy')
    if j + 4 >= len(argv): sys.exit('policy_argument_unqualified@' + ep_name)
    swaps = [(j + 3, new_guard, sha(guard))] + ([(j + 1, new_policy, sha(policy))] if policy is not None else [])
    for pos, path, digest in swaps:
        old_path, old_sha = argv[pos], argv[pos + 1]
        if pins.get(old_path) != old_sha: sys.exit('policy_pin_mismatch@' + ep_name)
        if pos == j + 3: replaced = replaced or {'path': old_path, 'sha256': old_sha}
        argv[pos], argv[pos + 1] = path, digest
        if old_path not in argv: pins.pop(old_path)
        pins[path] = digest
    args[i] = json.dumps(inner); changed.append(ep_name)
if not changed: sys.exit('policy_argument_missing')
if replaced['sha256'] == sha(guard) and policy is None: sys.exit('safeguard_unchanged')
ep_bytes = json.dumps(eps, indent=1).encode()
# Stage: the artifact directory, then the generation.
os.mkdir(art, 0o700)
if o.owner_uid is not None: os.chown(art, o.owner_uid, o.owner_uid)
wfile(new_guard, guard, o.owner_uid)
if policy is not None: wfile(new_policy, policy, o.owner_uid)
stage = os.path.join(rel, '.' + gen + '.staging'); os.mkdir(stage, 0o700)
pointer = {'schemaVersion': 'academy.mcp-release/1', 'generation': gen}
for k, b in copies.items():
    if k == 'endpoints': b = ep_bytes
    wfile(os.path.join(stage, k + '.json'), b)
    pointer[k] = {'path': os.path.join(final, k + '.json'), 'sha256': sha(b)}
wfile(os.path.join(stage, 'server.mjs'), bridge)
wfile(os.path.join(stage, 'bridge-pin.json'), json.dumps({'path': os.path.join(final, 'server.mjs'), 'sha256': sha(bridge)}).encode())
prov = {'generation': gen, 'sourceCommit': full, 'priorGeneration': old_gen, 'serverSha256': sha(bridge), 'endpointsChanged': changed,
        'parentSafeguard': {'path': new_guard, 'sha256': sha(guard), 'replaces': replaced['path'], 'replacesSha256': replaced['sha256']},
        'accountReads': 0, 'academyWrites': 0}
if policy is not None: prov['dailyrecordPolicy'] = {'path': new_policy, 'sha256': sha(policy)}
wfile(os.path.join(stage, 'provenance.json'), json.dumps(prov).encode())
pbytes = json.dumps(pointer, indent=2).encode() + b'\n'
wfile(os.path.join(stage, 'release.json'), pbytes)
os.rename(stage, final)
print('staged', gen, 'from', full[:12], 'safeguard', sha(guard)[:12], 'replaces', replaced['sha256'][:12], 'endpoints', ','.join(changed),
      *(['policy', sha(policy)[:12]] if policy is not None else []))
if o.probe:
    for ep_name in changed:
        e = eps[ep_name]
        if ep_name == 'direct_probe': continue
        res = mcp_tools([e['command'], *e['args']])
        print('probe', ep_name, 'of', gen, 'tools', len(res['tools']))
if not o.activate: sys.exit(0)
os.makedirs(KEEP, 0o700, exist_ok=True)
kept = os.path.join(KEEP, 'pointer.before-%s.%s.json' % (gen, os.path.basename(BASE)))
wfile(kept, old_bytes)
t = os.path.join(BASE, '.release.json.' + str(os.getpid())); wfile(t, pbytes); os.rename(t, pointer_path)
print('restore with: python3 -I %s --restore %s --base %s' % (os.path.join(os.path.dirname(SELF), 'loop_install.py'), kept, BASE))
print('activated', gen, 'previous', old_gen, 'kept', kept)
res = mcp_tools(['/usr/bin/env', 'ACADEMY_MCP_INSTALL_DIR=' + BASE, BUN, '--no-env-file', os.path.join(BASE, 'launcher.mjs')])
names = sorted(t['name'] for t in res['tools'])
print('pointer', gen, 'tools', len(names), 'names_sha', sha('\n'.join(names).encode())[:12])
