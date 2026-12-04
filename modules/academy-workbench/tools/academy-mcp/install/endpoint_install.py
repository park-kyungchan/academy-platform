#!/usr/bin/env python3
# Replaces the dailyrecord endpoint's bundle with a build of a merged commit, as a new generation. A pinned surface is
# copied and kept in the pointer; the previous pointer is kept under --kept (default <base>/pointers).
# Restore: python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py --restore <kept> --base <base>.
# Usage: python3 -I endpoint_install.py <commit> <generation> <artifact-name> --base <dir> --artifacts <dir> [--kept <dir>] [--owner-uid <n>]
#   [--endpoint <name>] [--entry <src file>] [--probe] [--activate]
# --endpoint/--entry (specs/academy-mcp/direct-reads.md R16, release format academy.mcp-release/1 only): the endpoint whose
# spec the new generation adds or replaces and the module source file built as its bundle <artifacts>/<artifact-name>/<endpoint>-server.mjs
# (defaults dailyrecord and src/dailyrecord-server.ts, exactly today's install). The spec is the active dailyrecord spec
# with the bundle path and pin of its argv swapped; every other endpoint keeps its parsed value. With --endpoint direct_probe
# the generation also gets the probe's caller releases/<generation>/direct-probe.mjs, built from scripts/direct-probe.ts.
# --probe on a non-MCP endpoint (direct_probe) starts it with the operation identity and compares the sha256 it answers
# with its pin. Test hook: ACADEMY_MCP_INSTALL_TEST_BUILD=<script> replaces the whole build (run as <script> <commit> <out>),
# only under ACADEMY_MCP_INSTALL_TEST_ROOT, never with --activate; provenance records testBuild.
# The source checkout is the top of the Git work tree this script lies in; node_modules is its module's.
# --memory-bindings <memoryBin> <storePath> (specs/academy-mcp/pc-executor.md PC-R2, PC-R3): the root-only edu-academy-memory store is read by the
# bridge (src/neutral-server.ts, root), never by the uid 10000 endpoint. A copied spec that still carries the option has it moved, not dropped:
# the triple is staged as releases/<generation>/memory-bindings.json (a staging run never writes <base>/memory-bindings.json) and removed from the NEW spec.
# --activate, after the staging checks and before the pointer swap, installs it as <base>/memory-bindings.json (0600; the bridge reads it) and keeps the prior
# state next to the kept pointer (--kept: memory-bindings.before-<generation>.<base name>.json, or .absent when the file did not exist), so that
# loop_install.py --restore <kept pointer> puts the exact prior state back. An existing <base>/memory-bindings.json that differs from the copied option
# refuses memory_bindings_conflict (staging and activation), never silently wins. The old generation's files are not rewritten, so a restore still starts
# the old endpoint exactly as before.
# Stage (only new paths are written): build src/dailyrecord-server.ts at <commit> from the repository root of a git archive
# (the deployed bundle's method), write it under <artifacts>/<artifact-name>/ (owned by --owner-uid when given), write
# releases/<generation> with the bridge, routing and registry of the pointer's generation and an endpoints.json whose
# dailyrecord spec names the new bundle and its pin. --probe: start the staged dailyrecord endpoint exactly as
# endpoints.json does and list its tools. --activate: keep the old pointer's bytes under --kept, swap the pointer by
# rename, read back through the launcher.
import argparse, hashlib, json, os, re, shutil, stat, subprocess, sys, tempfile
MOD = 'modules/academy-workbench/tools/academy-mcp'
SELF = os.path.realpath(__file__)
def name(v):
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', v) or v in ('.', '..'): raise argparse.ArgumentTypeError('%r must match [A-Za-z0-9._-]{1,64}' % v)
    return v
def endpoint_name(v):
    if not re.fullmatch(r'[a-z][a-z0-9_]{0,63}', v): raise argparse.ArgumentTypeError('%r must match [a-z][a-z0-9_]{0,63}' % v)
    return v
def entry_file(v):
    if not re.fullmatch(r'src/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ts', v): raise argparse.ArgumentTypeError('%r must be src/<file>.ts of the module' % v)
    return v
NON_MCP = ('direct_probe',)
ap = argparse.ArgumentParser(prog='endpoint_install.py', allow_abbrev=False,
    usage='python3 -I endpoint_install.py <commit> <generation> <artifact-name> --base <dir> --artifacts <dir> [--kept <dir>] [--owner-uid <n>] [--endpoint <name>] [--entry <src file>] [--probe] [--activate]')
ap.add_argument('commit')
ap.add_argument('generation', type=name)
ap.add_argument('artifact_name', type=name)
ap.add_argument('--base', required=True, metavar='<dir>')
ap.add_argument('--artifacts', required=True, metavar='<dir>')
ap.add_argument('--kept', metavar='<dir>')
ap.add_argument('--owner-uid', type=int, metavar='<n>')
ap.add_argument('--endpoint', type=endpoint_name, metavar='<name>')
ap.add_argument('--entry', type=entry_file, metavar='<src file>')
ap.add_argument('--probe', action='store_true')
ap.add_argument('--activate', action='store_true')
o = ap.parse_args()
base, commit, gen, art_name = os.path.abspath(o.base), o.commit, o.generation, o.artifact_name
ARTS = os.path.abspath(o.artifacts)
KEEP = os.path.abspath(o.kept) if o.kept else os.path.join(base, 'pointers')
OWNER = o.owner_uid
NAMED = o.endpoint is not None
EP = o.endpoint or 'dailyrecord'
ENTRY = o.entry or 'src/dailyrecord-server.ts'
TEST_BUILD = os.environ.get('ACADEMY_MCP_INSTALL_TEST_BUILD')
if TEST_BUILD is not None:
    # The test hook stages only, under its root (R16): every refusal before any write.
    if o.activate: sys.exit('install_test_build_no_activate')
    root = os.environ.get('ACADEMY_MCP_INSTALL_TEST_ROOT')
    if not root: sys.exit('install_test_root_missing')
    root = os.path.realpath(root)
    for opt, path in (('base', base), ('artifacts', ARTS), ('kept', KEEP)):
        real = os.path.realpath(path)
        if real != root and not real.startswith(root + os.sep): sys.exit('install_test_path_outside_root@' + opt)
sha = lambda b: hashlib.sha256(b).hexdigest()
def wfile(path, data, owner=None):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
    if owner is not None: os.chown(path, owner, owner)
pointer_path = os.path.join(base, 'release.json')
old_bytes = open(pointer_path, 'rb').read(); old = json.loads(old_bytes); old_gen = old['generation']
if NAMED and old.get('schemaVersion') != 'academy.mcp-release/1': sys.exit('release_format_unsupported')
rel = os.path.join(base, 'releases'); final = os.path.join(rel, gen)
for k in ('routing', 'registry', 'endpoints'):
    if old[k]['path'] != os.path.join(rel, old_gen, k + '.json'): sys.exit('pointer_path_outside_base@' + k)
def spec_bundle(spec, endpoint):
    paths = [p for p in spec['argv'] if p.endswith('/' + endpoint + '-server.mjs')]
    if len(paths) != 1 or paths[0] not in spec['pins']: sys.exit('endpoint_bundle_unqualified')
    return paths[0]
def json_arg(args):
    idx = [i for i, x in enumerate(args) if x.startswith('{')]
    if len(idx) != 1: sys.exit('endpoint_spec_unqualified')
    return idx[0]
def read_mb():
    # The bytes of <base>/memory-bindings.json, None when absent; a link or a non-regular file is never read.
    path = os.path.join(base, 'memory-bindings.json')
    try: st = os.lstat(path)
    except FileNotFoundError: return None
    if not stat.S_ISREG(st.st_mode): sys.exit('memory_bindings_unqualified@' + path)
    return open(path, 'rb').read()
mb = None
if not os.path.exists(final):
    REPO = subprocess.run(['git', '-C', os.path.dirname(SELF), 'rev-parse', '--show-toplevel'], capture_output=True, text=True, check=True).stdout.strip()
    rev = lambda: subprocess.run(['git', '-C', REPO, 'rev-parse', commit + '^{commit}'], capture_output=True, text=True, check=True).stdout.strip()
    sources = [ENTRY] + (['scripts/direct-probe.ts'] if EP == 'direct_probe' else [])
    built = []
    if TEST_BUILD is not None:
        full = rev()
        tmp = tempfile.mkdtemp(prefix='.build-', dir=base)
        try:
            for i, _ in enumerate(sources):
                out = os.path.join(tmp, 'out%d.mjs' % i)
                subprocess.run([TEST_BUILD, full, out], check=True, stdout=subprocess.DEVNULL)
                built.append(open(out, 'rb').read())
        finally:
            shutil.rmtree(tmp)
    else:
        DEPS = os.path.join(REPO, MOD, 'node_modules')
        if not os.path.isdir(DEPS): sys.exit('module_node_modules_missing@' + DEPS)
        full = rev()
        tmp = tempfile.mkdtemp(prefix='.build-', dir=base)
        try:
            arch = subprocess.run(['git', '-C', REPO, 'archive', full, MOD, 'apps/academy/dc-gang-a/src'], capture_output=True, check=True).stdout
            subprocess.run(['tar', '-x', '-C', tmp], input=arch, check=True)
            os.symlink(DEPS, os.path.join(tmp, MOD, 'node_modules'))
            APP_DEPS = os.path.join(REPO, 'apps/academy/dc-gang-a/node_modules')
            if os.path.isdir(APP_DEPS): os.symlink(APP_DEPS, os.path.join(tmp, 'apps/academy/dc-gang-a/node_modules'))
            for i, source in enumerate(sources):
                out = os.path.join(tmp, 'out%d.mjs' % i)
                subprocess.run(['/usr/local/bin/bun', 'build', MOD + '/' + source, '--target=bun', '--outfile=' + out], cwd=tmp, check=True, stdout=subprocess.DEVNULL)
                built.append(open(out, 'rb').read())
        finally:
            shutil.rmtree(tmp)
    bundle = built[0]
    art = os.path.join(ARTS, art_name); new_path = os.path.join(art, EP + '-server.mjs')
    os.mkdir(art, 0o700)
    if OWNER is not None: os.chown(art, OWNER, OWNER)
    wfile(new_path, bundle, OWNER)
    src = os.path.join(rel, old_gen); ep = json.loads(open(os.path.join(src, 'endpoints.json'), 'rb').read())
    if sha(open(os.path.join(src, 'endpoints.json'), 'rb').read()) != old['endpoints']['sha256']: sys.exit('copy_hash_mismatch@endpoints')
    # The new spec is the active dailyrecord spec (prefix, native endpoint script, JSON argument) with its bundle swapped.
    new_spec = json.loads(json.dumps(ep['dailyrecord']))
    args = new_spec['args']; i = json_arg(args)
    spec = json.loads(args[i])
    dr_bundle = spec_bundle(spec, 'dailyrecord')
    spec['argv'] = [new_path if p == dr_bundle else p for p in spec['argv']]
    del spec['pins'][dr_bundle]; spec['pins'][new_path] = sha(bundle)
    # PC-R3: a copied `--memory-bindings <bin> <store>` moves to the bridge's base-level file; the new spec (uid 10000) never carries it.
    moved = []
    def without_memory(items):
        out, k = [], 0
        while k < len(items):
            if items[k] == '--memory-bindings':
                if k + 2 >= len(items): sys.exit('memory_bindings_arguments_invalid')
                moved.append((items[k + 1], items[k + 2])); k += 3; continue
            out.append(items[k]); k += 1
        return out
    spec['argv'] = without_memory(spec['argv'])
    args[i] = json.dumps(spec)
    new_spec['args'] = without_memory(args)
    i = json_arg(new_spec['args']); new_spec['args'][i] = json.dumps(spec)
    if moved:
        if len(set(moved)) != 1 or not all(os.path.isabs(x) for x in moved[0]): sys.exit('memory_bindings_arguments_invalid')
        mb_path = os.path.join(base, 'memory-bindings.json')
        mb = json.dumps({'schemaVersion': 'academy.memory-bindings/1', 'memoryBin': moved[0][0], 'storePath': moved[0][1]}).encode()
        if read_mb() not in (None, mb): sys.exit('memory_bindings_conflict@' + mb_path)
    replaced = None
    if EP in ep:
        prior = ep[EP]['args']; replaced = spec_bundle(json.loads(prior[json_arg(prior)]), EP)
    ep[EP] = new_spec
    ep_bytes = json.dumps(ep, indent=1).encode()
    stage = os.path.join(rel, '.' + gen + '.staging'); os.mkdir(stage, 0o700)
    for k in ('routing', 'registry') + (('surface',) if 'surface' in old else ()):
        b = open(os.path.join(src, k + '.json'), 'rb').read()
        if sha(b) != old[k]['sha256']: sys.exit('copy_hash_mismatch@' + k)
        wfile(os.path.join(stage, k + '.json'), b)
    bridge = open(os.path.join(src, 'server.mjs'), 'rb').read()
    if sha(bridge) != json.load(open(os.path.join(src, 'bridge-pin.json')))['sha256']: sys.exit('bridge_hash_mismatch')
    wfile(os.path.join(stage, 'server.mjs'), bridge)
    wfile(os.path.join(stage, 'endpoints.json'), ep_bytes)
    if mb is not None: wfile(os.path.join(stage, 'memory-bindings.json'), mb)
    wfile(os.path.join(stage, 'bridge-pin.json'), json.dumps({'path': os.path.join(final, 'server.mjs'), 'sha256': sha(bridge)}).encode())
    if EP == 'direct_probe': wfile(os.path.join(stage, 'direct-probe.mjs'), built[1])
    record = {'path': new_path, 'sha256': sha(bundle), 'replaces': replaced}
    prov = {'generation': gen, 'sourceCommit': full, 'sourceBranch': 'main', 'serverSha256': sha(bridge)}
    if NAMED: prov['endpointServer'] = dict({'endpoint': EP, 'entry': ENTRY}, **record)
    else: prov['dailyrecordServer'] = record
    prov.update({'priorGeneration': old_gen, 'accountReads': 0, 'academyWrites': 0})
    if TEST_BUILD is not None: prov['testBuild'] = True
    if mb is not None: prov['memoryBindingsSha256'] = sha(mb)
    wfile(os.path.join(stage, 'provenance.json'), json.dumps(prov).encode())
    nb = old_bytes.replace(('/' + old_gen + '/').encode(), ('/' + gen + '/').encode()).replace(('"' + old_gen + '"').encode(), ('"' + gen + '"').encode())
    if nb.count(old['endpoints']['sha256'].encode()) != 1: sys.exit('pointer_rewrite_unqualified')
    nb = nb.replace(old['endpoints']['sha256'].encode(), sha(ep_bytes).encode())
    if json.loads(nb)['generation'] != gen or nb.count(gen.encode()) != (5 if 'surface' in old else 4): sys.exit('pointer_rewrite_unqualified')
    wfile(os.path.join(stage, 'release.json'), nb)
    os.rename(stage, final)
    print('staged', gen, 'from', full[:12], EP, sha(bundle)[:12], 'at', new_path)
    if mb is not None: print('memory-bindings staged', os.path.join(final, 'memory-bindings.json'), '(written to', os.path.join(base, 'memory-bindings.json'), 'only with --activate)')
def mcp_tools(cmd, env=None):
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    msgs = [{'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'install-readback', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}]
    p.stdin.write(''.join(json.dumps(m) + '\n' for m in msgs).encode()); p.stdin.flush()
    names = None
    for line in p.stdout:
        try: m = json.loads(line)
        except ValueError: continue
        if m.get('id') == 2: names = sorted(t['name'] for t in m['result']['tools']); break
    p.stdin.close(); p.terminate(); err = p.stderr.read().decode()[-200:]; p.wait(timeout=30)
    if names is None: sys.exit('readback_failed: ' + err.replace('\n', ' '))
    return names
def identity(e):
    # The operation identity of a non-MCP endpoint: the sha256 of its bundle, no LMS request (R16).
    p = subprocess.run([e['command'], *e['args']], input=b'{"operation":"identity"}', capture_output=True, timeout=120)
    try: answer = json.loads(p.stdout.decode().splitlines()[0])
    except (ValueError, IndexError): sys.exit('readback_failed: identity')
    spec = json.loads(e['args'][json_arg(e['args'])])
    if answer.get('sha256') != spec['pins'][spec_bundle(spec, EP)]: sys.exit('release_endpoint_identity_mismatch')
    return answer['sha256']
if o.probe:
    for g in (old_gen, gen):
        eps = json.load(open(os.path.join(rel, g, 'endpoints.json')))
        if EP not in eps: continue
        e = eps[EP]
        if EP in NON_MCP:
            print('probe', EP, 'of', g, 'identity', identity(e)[:12])
            continue
        n = mcp_tools([e['command'], *e['args']])
        print('probe', EP, 'of', g, 'tools', len(n), 'names_sha', sha('\n'.join(n).encode())[:12])
if o.activate and old_gen != gen:
    # The staged memory-bindings.json (when the generation carries one) becomes <base>/memory-bindings.json before the pointer swap; the prior state is kept first.
    # A conflict refuses before anything is written.
    staged_mb = os.path.join(final, 'memory-bindings.json'); mb_new = open(staged_mb, 'rb').read() if os.path.isfile(staged_mb) else None
    mb_path = os.path.join(base, 'memory-bindings.json'); mb_prior = read_mb() if mb_new is not None else None
    if mb_new is not None and mb_prior not in (None, mb_new): sys.exit('memory_bindings_conflict@' + mb_path)
    os.makedirs(KEEP, 0o700, exist_ok=True)
    keep = os.path.join(KEEP, 'pointer.before-' + gen + '.' + os.path.basename(base) + '.json')
    if not os.path.exists(keep): wfile(keep, old_bytes)
    nb = open(os.path.join(final, 'release.json'), 'rb').read()
    if mb_new is not None:
        mkeep = os.path.join(KEEP, 'memory-bindings.before-' + gen + '.' + os.path.basename(base))
        if not (os.path.exists(mkeep + '.json') or os.path.exists(mkeep + '.absent')): wfile(mkeep + ('.absent' if mb_prior is None else '.json'), b'' if mb_prior is None else mb_prior)
        if mb_prior is None:
            t = os.path.join(base, '.memory-bindings.json.' + str(os.getpid())); wfile(t, mb_new); os.rename(t, mb_path)
            print('memory-bindings written', mb_path)
    t = os.path.join(base, '.release.json.' + str(os.getpid()))
    try: wfile(t, nb); os.rename(t, pointer_path)
    except BaseException:
        if mb_new is not None and mb_prior is None and os.path.exists(mb_path): os.unlink(mb_path)  # the file this run wrote, nothing else
        raise
    print('activated', gen, 'previous', old_gen, 'kept', keep)
    n = mcp_tools(['/usr/bin/env', 'ACADEMY_MCP_INSTALL_DIR=' + base, '/usr/local/bin/bun', '--no-env-file', os.path.join(base, 'launcher.mjs')])
    print('pointer', json.load(open(pointer_path))['generation'], 'tools', len(n), 'names_sha', sha('\n'.join(n).encode())[:12])
