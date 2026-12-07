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
# safeguard (and policy) path and sha256 swapped in its argv and in its pins. In v2 the affected manifests are repinned.
# --probe reads tools/list or the identity operation of each changed endpoint. --activate keeps the old pointer's bytes under --kept (default <base>/pointers),
# swap the pointer by rename, read tools/list back through the base's launcher.
import argparse, json, os, re, subprocess, sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import endpoint_install as release

SELF = os.path.realpath(__file__)
SAFEGUARD = 'apps/academy/dc-gang-a/src/contracts/parentInternalLanguage.ts'
POLICY = 'apps/academy/dc-gang-a/docs/daily-record-authoring-policy.md'
BUN = release.BUN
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
sha = release.sha
art = os.path.join(ARTS, o.artifact_name)
release.scratch_paths(base=BASE, artifacts=art, kept=KEEP, generation=os.path.join(BASE, 'releases', gen))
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
# Read the entire old v2 graph before editing any artifact.
old = release.active_graph(BASE)
if os.path.lexists(os.path.join(BASE, 'releases', gen)):
    sys.exit('generation_exists@' + gen)
if os.path.lexists(art):
    sys.exit('artifact_exists@' + art)
if o.probe or o.activate:
    release.guard_spawn(BASE, (old,))
new_guard = os.path.join(art, 'parentInternalLanguage.ts')
new_policy = os.path.join(art, 'daily-record-authoring-policy.md')
eps = old.endpoints.copy()
identities = old.pointer['endpointIdentities'].copy() if old.v2 else None
updates = {}
replaced = None
for ep_name, spec in eps.items():
    command, prefix, inner = release.specification(spec)
    if inner is None:
        continue
    argv, pins = release.without_identity(inner['argv'], inner['pins'])
    if '--dailyrecord-policy' not in argv:
        continue
    if ep_name == 'dailyrecord':
        argv = [arg for arg in argv if arg != '--no-session-cache']
    if argv.count('--dailyrecord-policy') != 1:
        sys.exit('policy_argument_unqualified@' + ep_name)
    j = argv.index('--dailyrecord-policy')
    if j + 4 >= len(argv):
        sys.exit('policy_argument_unqualified@' + ep_name)
    swaps = [(j + 3, new_guard, sha(guard))]
    if policy is not None:
        swaps.append((j + 1, new_policy, sha(policy)))
    for pos, path, digest in swaps:
        old_path, old_sha = argv[pos:pos+2]
        if pins.get(old_path) != old_sha:
            sys.exit('policy_pin_mismatch@' + ep_name)
        if pos == j + 3 and replaced is None:
            replaced = {'path': old_path, 'sha256': old_sha}
        argv[pos:pos+2] = [path, digest]
        if old_path not in argv:
            del pins[old_path]
        pins[path] = digest
    updates[ep_name] = (prefix, inner, argv, pins)
if not updates:
    sys.exit('policy_argument_missing')
if replaced['sha256'] == sha(guard) and policy is None:
    sys.exit('safeguard_unchanged')
release.artifact_dir(art, o.owner_uid)
release.wfile(new_guard, guard, o.owner_uid)
if policy is not None:
    release.wfile(new_policy, policy, o.owner_uid)
for ep_name, (prefix, inner, argv, pins) in updates.items():
    spec = eps[ep_name]
    if old.v2:
        manifest = old.manifests[ep_name]
        entry = next(a['path'] for a in manifest['artifacts'] if a['role'] == 'entry')
        eps[ep_name], identities[ep_name] = release.write_wrapped(
            {**spec, 'args': prefix}, ep_name, argv, pins, entry, manifest['launcher'],
            os.path.join(art, ep_name + '-manifest.json'), o.owner_uid, manifest)
    else:
        eps[ep_name] = {**spec, 'args': [*prefix, json.dumps({**inner, 'argv': argv, 'pins': pins})]}
files = {**old.files, 'endpoints.json': json.dumps(eps, indent=1).encode()}
prov = {'generation': gen, 'sourceCommit': full, 'priorGeneration': old.generation,
        'serverSha256': sha(files['server.mjs']), 'endpointsChanged': list(updates),
        'parentSafeguard': {'path': new_guard, 'sha256': sha(guard), 'replaces': replaced['path'],
                            'replacesSha256': replaced['sha256']}, 'accountReads': 0, 'academyWrites': 0}
if policy is not None:
    prov['dailyrecordPolicy'] = {'path': new_policy, 'sha256': sha(policy)}
target = release.save_generation(old, gen, files, prov, identities)
print('staged', gen, 'from', full[:12], 'safeguard', sha(guard)[:12], 'replaces', replaced['sha256'][:12],
      'endpoints', ','.join(updates), *(['policy', sha(policy)[:12]] if policy is not None else []))
if o.probe:
    release.guard_spawn(BASE, (old, target))
    for ep_name in updates:
        release.probe(target, ep_name)
if o.activate:
    kept = release.activate(old, target, KEEP)
    print('restore with: python3 -I %s --restore %s --base %s' %
          (os.path.join(os.path.dirname(SELF), 'loop_install.py'), kept, BASE))
    release.readback(BASE, gen)
