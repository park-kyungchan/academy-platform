#!/usr/bin/env python3
# Installs one bridge generation of academy-mcp into an install base.
# Usage: python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py <commit> <generation> <surface.json|none> --base <dir> [--kept <dir>] [--paper-admit <endpoint>=<id>[,<id>...]]...
#        python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py --restore <kept pointer> --base <dir>
#        python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py --paper-admit-preview --base <dir> --paper-admit <endpoint>=<id>[,<id>...]...
#        Either form above also takes --check-roster-students <id>[,<id>...]: the active roster's student ids.
# The source checkout is the top of the Git work tree this script lies in; node_modules is its module's. Every activation
# keeps the previous pointer bytes under --kept (default <base>/pointers) and prints the restore command. --restore writes
# kept pointer bytes back by rename after checking every pinned file's sha256 and base, then reads tools/list back.
# Build src/neutral-server.ts at <commit> of the checkout; copy routing/registry/endpoints of the base's active generation
# (checked against the pointer's sha256); pin the surface file when given; write bridge-pin and release.json; activate the
# pointer by rename; read tools/list back through the base's launcher. The copied registry and endpoints.json of the new generation
# drop the retired tools and endpoints (RETIRED_TOOLS, RETIRED_ENDPOINTS); a surface naming a retired tool is refused; the old files stay as they are.
# --paper-admit adds student ids to the paperScopes entry of an endpoint in the copied routing.json (specs/academy-mcp/paper-admit.md);
# it is computed before any file of the base is written. --paper-admit-preview prints the sha256 of the routing.json an install
# would write and writes nothing.
# --check-roster-students fails closed, before any file of the base is written, when an id of the roster is in no paperScopes
# entry of the routing.json the call would write (roster_student_unrouted@<n>) or in more than one (roster_student_duplicate@<n>),
# so that no paper read of a roster student ends in paper_scope_unresolved (specs/academy-mcp/paper-admit.md R22-R25).
import argparse, hashlib, json, os, re, shutil, subprocess, sys, tempfile
# The retired surface (specs/academy-mcp/tool-surface.md TS-R3), pruned from the NEW generation only; the kept pointer and the
# old generation's files are never rewritten, so a restore brings the old generation back byte for byte.
# tests/tool-surface.test.ts checks these lists against src/consolidated-tools.ts (retiredToolNames, retiredEndpointNames): 38 names.
RETIRED_TOOLS = {'academy_runtime_inspect', 'academy_student_resolve', 'academy_dailytest_history', 'academy_paper_inspect',
    'academy_textbook_section_results_get', 'academy_clinic_paper_status_get', 'academy_item_lookup', 'academy_textbook_toc_get', 'academy_textbook_units_get',
    'academy_lms_schedule_get', 'academy_student_history_get',
    'academy_capabilities', 'academy_source_read_contracts', 'academy_paper_read_contracts', 'academy_dailyrecord_intake',
    'academy_dailyrecord_execution_status', 'academy_dailyrecord_reconcile', 'academy_student_metadata_get', 'academy_daily_test_inventory',
    'academy_item_section_trace', 'academy_item_answer_lookup', 'academy_textbook_catalog', 'academy_textbook_pdf',
    'academy_prestudy_report_get', 'academy_cism_weekly_get', 'academy_cism_month', 'academy_paper_headers',
    'academy_paper_definition_lookup', 'academy_printed_paper_lookup',
    # earlier bridge compositions and upstream endpoint tools (src/runtime-release.ts treated them as retired too)
    'academy_runtime_read_admission', 'academy_item_label_scope', 'academy_find_item_labels', 'academy_review_type_questions', 'academy_cism_section', 'academy_student_metadata', 'academy_textbook_section_results', 'academy_query', 'academy_source_status', 'academy_dailytest_history_with_headers', 'academy_book_report_pdf_get', 'academy_official_report_pdf_get'}
RETIRED_ENDPOINTS = {'paper1', 'paper2', 'saved'}
def prune_registry(reg):
    keep = [r for r in reg if r['endpoint'] not in RETIRED_ENDPOINTS and r['tool']['name'] not in RETIRED_TOOLS and r['upstreamName'] not in RETIRED_TOOLS]
    return keep, [r['tool']['name'] for r in reg if r not in keep]
def prune_endpoints(raw):
    e = json.loads(raw)
    if not isinstance(e, dict) or not (RETIRED_ENDPOINTS & set(e)): return raw, []
    gone = sorted(RETIRED_ENDPOINTS & set(e))
    return json.dumps({k: v for k, v in e.items() if k not in RETIRED_ENDPOINTS}, indent=2).encode() + b'\n', gone
MOD = 'modules/academy-workbench/tools/academy-mcp'
SELF = os.path.realpath(__file__)
def generation(v):
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', v) or v in ('.', '..'): raise argparse.ArgumentTypeError('generation must match [A-Za-z0-9._-]{1,64}')
    return v
ap = argparse.ArgumentParser(prog='loop_install.py', allow_abbrev=False,
    usage='python3 -I loop_install.py <commit> <generation> <surface.json|none> --base <dir> [--kept <dir>] [--paper-admit <endpoint>=<id>[,<id>...]]...\n'
          '       python3 -I loop_install.py --restore <kept pointer> --base <dir>\n'
          '       python3 -I loop_install.py --paper-admit-preview --base <dir> --paper-admit <endpoint>=<id>[,<id>...]...')
ap.add_argument('install', nargs='*', help='<commit> <generation> <surface.json|none>')
ap.add_argument('--restore', metavar='<kept pointer>')
ap.add_argument('--base', required=True, metavar='<dir>')
ap.add_argument('--kept', metavar='<dir>')
ap.add_argument('--paper-admit', action='append', default=[], metavar='<endpoint>=<id>[,<id>...]')
ap.add_argument('--paper-admit-preview', action='store_true')
ap.add_argument('--check-roster-students', metavar='<id>[,<id>...]')
o = ap.parse_args()
if o.paper_admit_preview and o.restore is None:
    if o.install: ap.error('--paper-admit-preview takes no <commit> <generation> <surface.json|none>')
elif (o.restore is None and len(o.install) != 3) or (o.restore is not None and o.install): ap.error('give <commit> <generation> <surface.json|none>, or --restore <kept pointer>')
# The option's own checks, in the order of specs/academy-mcp/paper-admit.md#R12: form (R2, R3, R4, R5), then ids (R6). A refusal is
# its code alone on standard error with exit 1; it names a position, never an id.
def parse_admit(specs):
    parsed = []
    for s in specs:
        m = re.fullmatch(r'([a-z][a-z0-9_]{0,63})=([^,\s]+(?:,[^,\s]+)*)', s)
        if not m: sys.exit('paper_admit_form')
        parsed.append((m.group(1), m.group(2).split(',')))
    if len({e for e, _ in parsed}) != len(parsed): sys.exit('paper_admit_form')
    flat = [i for _, ids in parsed for i in ids]
    if len(set(flat)) != len(flat): sys.exit('paper_admit_form')
    if o.restore is not None and (specs or o.paper_admit_preview): sys.exit('paper_admit_form')
    for _, ids in parsed:
        for n, i in enumerate(ids, 1):
            if not re.fullmatch(r'[1-9][0-9]{0,15}', i): sys.exit('paper_admit_id_invalid@%d' % n)
    return parsed
ADMIT = parse_admit(o.paper_admit)
# The roster ids of --check-roster-students: one or more ids joined by single commas, each 1 to 16 digits, the first not 0, no id twice.
def parse_roster(spec):
    if spec is None: return None
    if o.restore is not None or not re.fullmatch(r'[^,\s]+(?:,[^,\s]+)*', spec): sys.exit('roster_students_form')
    ids = spec.split(',')
    if len(set(ids)) != len(ids): sys.exit('roster_students_form')
    for n, i in enumerate(ids, 1):
        if not re.fullmatch(r'[1-9][0-9]{0,15}', i): sys.exit('roster_student_id_invalid@%d' % n)
    return ids
ROSTER = parse_roster(o.check_roster_students)
if o.restore is None and not o.paper_admit_preview:
    try: generation(o.install[1])
    except argparse.ArgumentTypeError as e: ap.error(str(e))
BASE = os.path.abspath(o.base)
KEEP = os.path.abspath(o.kept) if o.kept else os.path.join(BASE, 'pointers')
sha = lambda b: hashlib.sha256(b).hexdigest()
def wfile(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
def readback():
    p = subprocess.Popen(['/usr/bin/env', 'ACADEMY_MCP_INSTALL_DIR=' + BASE, '/usr/local/bin/bun', '--no-env-file', os.path.join(BASE, 'launcher.mjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    msgs = [{'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'loop-readback', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}]
    p.stdin.write(''.join(json.dumps(m) + '\n' for m in msgs).encode()); p.stdin.flush()
    result = None
    for line in p.stdout:
        try: m = json.loads(line)
        except ValueError: continue
        if m.get('id') == 2: result = m.get('result'); break
    p.stdin.close(); p.terminate(); err = p.stderr.read().decode()[-300:]; p.wait(timeout=20)
    if not result: sys.exit('readback_failed: ' + err.replace('\n', ' ')[-160:])
    names = [t['name'] for t in result['tools']]
    compact = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode()
    print('tools', len(names), 'bytes', len(compact), 'names_sha', sha('\n'.join(sorted(names)).encode())[:12])
if o.restore is not None:
    b = open(o.restore, 'rb').read(); ptr = json.loads(b)
    if ptr.get('schemaVersion') not in ('academy.mcp-release/1', 'academy.mcp-release/2'): sys.exit('restore_pointer_schema_unexpected')
    if ptr['schemaVersion'] == 'academy.mcp-release/2':  # the pinned bridge artifact of a v2 pointer must still match its pin
        bp = ptr.get('bridge')
        if not isinstance(bp, dict) or not isinstance(bp.get('path'), str) or sha(open(bp['path'], 'rb').read()) != bp.get('sha256'): sys.exit('restore_hash_mismatch@bridge')
    for k in ('routing', 'registry', 'endpoints', 'surface'):
        if k not in ptr: continue
        if not ptr[k]['path'].startswith(os.path.join(BASE, 'releases') + '/'): sys.exit('restore_outside_base@' + k)
        if sha(open(ptr[k]['path'], 'rb').read()) != ptr[k]['sha256']: sys.exit('restore_hash_mismatch@' + k)
    # memory-bindings.json (install/endpoint_install.py --activate keeps its prior state beside the kept pointer): back to that exact state, before the pointer.
    kname = os.path.basename(o.restore); mkeep = os.path.join(os.path.dirname(os.path.abspath(o.restore)), 'memory-bindings.' + kname[len('pointer.'):-len('.json')]) if kname.startswith('pointer.before-') and kname.endswith('.json') else None
    mb_path = os.path.join(BASE, 'memory-bindings.json')
    if mkeep is not None and (os.path.isfile(mkeep + '.json') or os.path.isfile(mkeep + '.absent')):
        if os.path.isfile(mkeep + '.json'):
            prior = open(mkeep + '.json', 'rb').read()
            if os.path.lexists(mb_path) and not os.path.isfile(mb_path): sys.exit('restore_memory_bindings_unqualified')
            t = os.path.join(BASE, '.memory-bindings.json.' + str(os.getpid())); wfile(t, prior); os.rename(t, mb_path); print('memory-bindings restored', mb_path)
        elif os.path.lexists(mb_path):
            if not os.path.isfile(mb_path): sys.exit('restore_memory_bindings_unqualified')
            os.unlink(mb_path); print('memory-bindings removed (absent before the install)', mb_path)
    t = os.path.join(BASE, '.release.json.' + str(os.getpid())); wfile(t, b); os.rename(t, os.path.join(BASE, 'release.json'))
    print('restored', ptr['generation']); readback(); sys.exit(0)
PREVIEW = o.paper_admit_preview
if not PREVIEW:
    commit, gen, surface = o.install
    rel = os.path.join(BASE, 'releases'); final = os.path.join(rel, gen)
if not os.path.isfile(os.path.join(BASE, 'release.json')): sys.exit('base_pointer_missing@' + BASE)
if not PREVIEW and os.path.exists(final): sys.exit('generation_exists@' + final)
host = json.load(open(os.path.join(BASE, 'release.json')))
if host['schemaVersion'] != 'academy.mcp-release/1': sys.exit('host_pointer_schema_unexpected')
# The admission: the active routing.json, after its sha256 matches the pointer's, with the ids added (R9, R10, R11, R14, R15, R19).
# None when no id is admitted: the copy is then the active file byte for byte.
def admit():
    b = open(host['routing']['path'], 'rb').read()
    if sha(b) != host['routing']['sha256']: sys.exit('copy_hash_mismatch@routing')
    if not ADMIT: return None
    try: r = json.loads(b)
    except ValueError: sys.exit('routing_invalid')
    scopes = r.get('paperScopes') if isinstance(r, dict) else None
    entries = {}
    for e in scopes if isinstance(scopes, list) else []:
        if isinstance(e, dict) and isinstance(e.get('endpoint'), str) and isinstance(e.get('studentIds'), list): entries.setdefault(e['endpoint'], e)
    for ep, _ in ADMIT:
        if ep not in entries: sys.exit('paper_admit_endpoint_unknown@' + ep)
    present = {i for e in entries.values() for i in e['studentIds']}
    for _, ids in ADMIT:
        for n, i in enumerate(ids, 1):
            if i in present: sys.exit('paper_admit_id_present@%d' % n)
    for ep, ids in ADMIT:
        if len(entries[ep]['studentIds']) + len(ids) > 1000: sys.exit('paper_admit_limit')
    for ep, ids in ADMIT: entries[ep]['studentIds'] = entries[ep]['studentIds'] + ids
    return json.dumps(r, ensure_ascii=False, separators=(',', ':')).encode()
ADMITTED = admit() if (ADMIT or PREVIEW) else None
# The routing an install with these options writes covers every roster student exactly once (R23, R24).
def check_roster():
    if ROSTER is None: return
    b = ADMITTED if ADMITTED is not None else open(host['routing']['path'], 'rb').read()
    if sha(open(host['routing']['path'], 'rb').read()) != host['routing']['sha256'] and ADMITTED is None: sys.exit('copy_hash_mismatch@routing')
    try: r = json.loads(b)
    except ValueError: sys.exit('routing_invalid')
    scopes = r.get('paperScopes') if isinstance(r, dict) else None
    counts = {}
    for e in scopes if isinstance(scopes, list) else []:
        for i in (e.get('studentIds') if isinstance(e, dict) and isinstance(e.get('studentIds'), list) else []): counts[i] = counts.get(i, 0) + 1
    for n, i in enumerate(ROSTER, 1):
        if i not in counts: sys.exit('roster_student_unrouted@%d' % n)
        if counts[i] > 1: sys.exit('roster_student_duplicate@%d' % n)
check_roster()
if PREVIEW:
    print('routing sha256 %s admitted %d' % (sha(ADMITTED if ADMITTED is not None else open(host['routing']['path'], 'rb').read()), sum(len(ids) for _, ids in ADMIT))); sys.exit(0)
REPO = subprocess.run(['git', '-C', os.path.dirname(SELF), 'rev-parse', '--show-toplevel'], capture_output=True, text=True, check=True).stdout.strip()
DEPS = os.path.join(REPO, MOD, 'node_modules')
if not os.path.isdir(DEPS): sys.exit('module_node_modules_missing@' + DEPS)
full = subprocess.run(['git', '-C', REPO, 'rev-parse', commit + '^{commit}'], capture_output=True, text=True, check=True).stdout.strip()
tmp = tempfile.mkdtemp(prefix='.build-', dir=BASE)
try:
    arch = subprocess.run(['git', '-C', REPO, 'archive', full, MOD, 'apps/academy/dc-gang-a/src'], capture_output=True, check=True).stdout
    subprocess.run(['tar', '-x', '-C', tmp], input=arch, check=True)
    mdir = os.path.join(tmp, MOD); os.symlink(DEPS, os.path.join(mdir, 'node_modules'))
    out = os.path.join(tmp, 'server.mjs')
    subprocess.run(['/usr/local/bin/bun', 'build', 'src/neutral-server.ts', '--target=bun', '--outfile=' + out], cwd=mdir, check=True, stdout=subprocess.DEVNULL)
    server = open(out, 'rb').read()
finally:
    shutil.rmtree(tmp)
stage = os.path.join(rel, '.' + gen + '.staging'); os.mkdir(stage, 0o700)
pointer = {'schemaVersion': 'academy.mcp-release/1', 'generation': gen}
for k in ('routing', 'registry', 'endpoints'):
    b = open(host[k]['path'], 'rb').read()
    if sha(b) != host[k]['sha256']: sys.exit('copy_hash_mismatch@' + k)
    if k == 'routing' and ADMITTED is not None: b = ADMITTED
    if k == 'registry':
        kept_reg, gone = prune_registry(json.loads(b))
        if gone: b = json.dumps(kept_reg, indent=2, ensure_ascii=False).encode() + b'\n'
    if k == 'endpoints': b = prune_endpoints(b)[0]
    wfile(os.path.join(stage, k + '.json'), b)
    pointer[k] = {'path': os.path.join(final, k + '.json'), 'sha256': sha(b)}
if surface != 'none':
    b = open(surface, 'rb').read(); retired = [t['name'] for t in json.loads(b)['tools'] if t['name'] in RETIRED_TOOLS]
    if retired: shutil.rmtree(stage); sys.exit('surface_names_retired_tool@' + ','.join(retired))
    wfile(os.path.join(stage, 'surface.json'), b)
    pointer['surface'] = {'path': os.path.join(final, 'surface.json'), 'sha256': sha(b)}
wfile(os.path.join(stage, 'server.mjs'), server)
wfile(os.path.join(stage, 'bridge-pin.json'), json.dumps({'path': os.path.join(final, 'server.mjs'), 'sha256': sha(server)}).encode())
wfile(os.path.join(stage, 'provenance.json'), json.dumps({'generation': gen, 'sourceCommit': full, 'surface': surface, 'hostGeneration': host['generation'], 'serverSha256': sha(server)}).encode())
pbytes = json.dumps(pointer, indent=2).encode() + b'\n'
wfile(os.path.join(stage, 'release.json'), pbytes)
os.rename(stage, final)
os.makedirs(KEEP, 0o700, exist_ok=True)
kept = os.path.join(KEEP, 'pointer.before-%s.%s.json' % (gen, os.path.basename(BASE)))
wfile(kept, open(os.path.join(BASE, 'release.json'), 'rb').read())
t = os.path.join(BASE, '.release.json.' + str(os.getpid())); wfile(t, pbytes); os.rename(t, os.path.join(BASE, 'release.json'))
if ADMITTED is not None: print('routing sha256 %s admitted %d' % (pointer['routing']['sha256'], sum(len(ids) for _, ids in ADMIT)))
print('restore with: python3 -I %s --restore %s --base %s' % (SELF, kept, BASE))
print('activated', gen, 'from', full[:12], 'server', sha(server)[:12], 'surface', pointer.get('surface', {}).get('sha256', 'none')[:12])
readback()
