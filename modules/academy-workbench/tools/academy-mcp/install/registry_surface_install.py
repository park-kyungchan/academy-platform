#!/usr/bin/env python3
# Adds tools that an installed endpoint lists to the release registry and pins a surface file, as a new generation.
# Usage: python3 -I registry_surface_install.py <generation> <surface.json> <endpoint> <tool>[,<tool>...]|- --base <dir> --commit <40 hex>
#        [--kept <dir>] [--refresh] [--compositions <entries.json>] [--activate]
# --refresh: every registry entry of <endpoint> takes the endpoint's listed definition (input schema, description), keeping its registry name;
# an entry the endpoint does not list is kept unchanged and printed. The retired tools and endpoints (RETIRED_TOOLS, RETIRED_ENDPOINTS)
# are pruned from the new generation's registry and endpoints.json and its pointer's endpointIdentities; the old generation is not touched.
# --compositions <entries.json> (the bridge has no compositions since TS-R3: the file may hold []): replace the registry entry of each entry's name, which must have the entry's endpoint and
# upstreamName, or add the entry when the registry has no entry of that name (from install/composition_entries.ts).
# --commit: the release's source commit, written as sourceCommit of the generation's provenance.json.
# Stage (new paths only): copy routing, endpoints, server.mjs and bridge-pin of the active generation (checked by sha256);
# start <endpoint> exactly as endpoints.json does and take each named tool's listed definition into a registry entry
# {endpoint, upstreamName, tool}; refuse a name already in the registry; check that every surface tool is a registry tool
# or academy_runtime_identity; write releases/<generation>. --activate: keep the old pointer under --kept (default
# <base>/pointers), swap the pointer by rename, read tools/list back through the launcher.
# Restore: python3 -I <checkout>/modules/academy-workbench/tools/academy-mcp/install/loop_install.py --restore <kept> --base <base>.
import argparse, hashlib, json, os, re, subprocess, sys
def name(v):
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', v) or v in ('.', '..'): raise argparse.ArgumentTypeError('generation must match [A-Za-z0-9._-]{1,64}')
    return v
def full_commit(v):
    if not re.fullmatch(r'[0-9a-f]{40}', v): raise argparse.ArgumentTypeError('--commit takes 40 lowercase hexadecimal characters')
    return v
ap = argparse.ArgumentParser(prog='registry_surface_install.py', allow_abbrev=False,
    usage='python3 -I registry_surface_install.py <generation> <surface.json> <endpoint> <tool>[,<tool>...]|- --base <dir> --commit <40 hex>\n'
          '       [--kept <dir>] [--refresh] [--compositions <entries.json>] [--activate]')
ap.add_argument('generation', type=name)
ap.add_argument('surface')
ap.add_argument('endpoint')
ap.add_argument('tools')
ap.add_argument('--base', required=True, metavar='<dir>')
ap.add_argument('--commit', required=True, type=full_commit, metavar='<40 hex>')
ap.add_argument('--kept', metavar='<dir>')
ap.add_argument('--refresh', action='store_true')
ap.add_argument('--compositions', metavar='<entries.json>')
ap.add_argument('--activate', action='store_true')
o = ap.parse_args()
base, gen, surface_path, endpoint, names = os.path.abspath(o.base), o.generation, o.surface, o.endpoint, o.tools.split(',')
KEEP = os.path.abspath(o.kept) if o.kept else os.path.join(base, 'pointers')
sha = lambda b: hashlib.sha256(b).hexdigest()
def wfile(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
def tools_list(cmd):
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    msgs = [{'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'registry-install', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}]
    p.stdin.write(''.join(json.dumps(m) + '\n' for m in msgs).encode()); p.stdin.flush()
    tools = None
    for line in p.stdout:
        try: m = json.loads(line)
        except ValueError: continue
        if m.get('id') == 2: tools = m['result']['tools']; break
    p.stdin.close(); p.terminate(); err = p.stderr.read().decode()[-200:]; p.wait(timeout=30)
    if tools is None: sys.exit('tools_list_failed: ' + err.replace('\n', ' '))
    return tools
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
pointer_path = os.path.join(base, 'release.json')
old_bytes = open(pointer_path, 'rb').read(); old = json.loads(old_bytes); old_gen = old['generation']
rel = os.path.join(base, 'releases'); src = os.path.join(rel, old_gen); final = os.path.join(rel, gen)
if os.path.exists(final): sys.exit('generation_exists')
# The pointer shapes of src/runtime-release.ts: v1 has no bridge and no endpointIdentities; v2 requires both (a v2 pointer without a bridge pin is refused
# here, before anything is staged, because loadRuntimeRelease would reject the swapped pointer and the bridge would not start).
if old.get('schemaVersion') == 'academy.mcp-release/2':
    if not isinstance(old.get('bridge'), dict) or not isinstance(old.get('endpointIdentities'), dict): sys.exit('pointer_v2_bridge_missing')
elif old.get('schemaVersion') != 'academy.mcp-release/1': sys.exit('release_format_unsupported')
copies = {}
for k in ('routing', 'registry', 'endpoints'):
    if old[k]['path'] != os.path.join(src, k + '.json'): sys.exit('pointer_path_outside_base@' + k)
    b = open(old[k]['path'], 'rb').read()
    if sha(b) != old[k]['sha256']: sys.exit('copy_hash_mismatch@' + k)
    copies[k] = b
V2 = old['schemaVersion'] == 'academy.mcp-release/2'
if V2:  # v2 pins releases/<generation>/server.mjs (stable-launcher.ts:27-30, runtime-release.ts:77)
    bp = old['bridge']
    if bp.get('path') != os.path.join(src, 'server.mjs'): sys.exit('pointer_path_outside_base@bridge')
    bridge = open(bp['path'], 'rb').read()
    if not isinstance(bp.get('sha256'), str) or sha(bridge) != bp['sha256']: sys.exit('bridge_hash_mismatch')
else:
    bridge = open(os.path.join(src, 'server.mjs'), 'rb').read()
    if sha(bridge) != json.load(open(os.path.join(src, 'bridge-pin.json')))['sha256']: sys.exit('bridge_hash_mismatch')
if endpoint in RETIRED_ENDPOINTS: sys.exit('endpoint_retired@' + endpoint)
registry, pruned_tools = prune_registry(json.loads(copies['registry'])); have = {r['tool']['name'] for r in registry}
copies['endpoints'], pruned_endpoints = prune_endpoints(copies['endpoints'])
spec = json.loads(copies['endpoints'])[endpoint]
listed = {t['name']: t for t in tools_list([spec['command'], *spec['args']])}
names = [n for n in names if n != '-']
refreshed = []
if o.refresh:
    for r in registry:
        if r['endpoint'] != endpoint: continue
        if r['upstreamName'] in ('academy_endpoint_identity', 'academy_runtime_identity'): continue  # bridge-own, as --discover skips them
        if r['upstreamName'] not in listed: print('kept_not_listed', r['tool']['name']); continue
        t = dict(listed[r['upstreamName']]); t['name'] = r['tool']['name']
        if t != r['tool']: r['tool'] = t; refreshed.append(t['name'])
if o.compositions is not None:
    comp = json.load(open(o.compositions, encoding='utf-8'))
    for e in comp:
        i = next((i for i, r in enumerate(registry) if r['tool']['name'] == e['tool']['name']), None)
        if e['endpoint'] not in json.loads(copies['endpoints']): sys.exit('composition_endpoint_unknown@' + e['tool']['name'])
        if i is None: registry.append(e); refreshed.append(e['tool']['name']); continue
        if registry[i]['endpoint'] != e['endpoint'] or registry[i]['upstreamName'] != e['upstreamName']: sys.exit('composition_entry_unmatched@' + e['tool']['name'])
        if registry[i] != e: registry[i] = e; refreshed.append(e['tool']['name'])
for n in names:
    if n in have: sys.exit('tool_already_registered@' + n)
    if n not in listed: sys.exit('tool_not_listed_by_endpoint@' + n)
    registry.append({'endpoint': endpoint, 'upstreamName': n, 'tool': listed[n]})
surface_bytes = open(surface_path, 'rb').read(); surface = json.loads(surface_bytes)
retired = [t['name'] for t in surface['tools'] if t['name'] in RETIRED_TOOLS]
if retired: sys.exit('surface_names_retired_tool@' + ','.join(retired))
known = {r['tool']['name'] for r in registry} | {'academy_runtime_identity'}
unknown = [t['name'] for t in surface['tools'] if t['name'] not in known]
if unknown: sys.exit('surface_names_unknown_tool@' + ','.join(unknown))
reg_bytes = json.dumps(registry, indent=2, ensure_ascii=False).encode() + b'\n'
stage = os.path.join(rel, '.' + gen + '.staging'); os.mkdir(stage, 0o700)
files = {'routing.json': copies['routing'], 'registry.json': reg_bytes, 'endpoints.json': copies['endpoints'], 'surface.json': surface_bytes, 'server.mjs': bridge}
if not V2: files['bridge-pin.json'] = json.dumps({'path': os.path.join(final, 'server.mjs'), 'sha256': sha(bridge)}).encode()
for f, b in files.items(): wfile(os.path.join(stage, f), b)
pointer = {'schemaVersion': old['schemaVersion'], 'generation': gen}
for k, f in (('routing', 'routing.json'), ('registry', 'registry.json'), ('endpoints', 'endpoints.json'), ('surface', 'surface.json')):
    pointer[k] = {'path': os.path.join(final, f), 'sha256': sha(files[f])}
if V2:
    pointer['bridge'] = {'path': os.path.join(final, 'server.mjs'), 'sha256': sha(bridge)}
    pointer['endpointIdentities'] = {k: v for k, v in old['endpointIdentities'].items() if k not in RETIRED_ENDPOINTS}
nb = json.dumps(pointer).encode()
wfile(os.path.join(stage, 'release.json'), nb)
wfile(os.path.join(stage, 'provenance.json'), json.dumps({'generation': gen, 'sourceCommit': o.commit, 'priorGeneration': old_gen, 'registryAdded': names, 'registryPruned': pruned_tools, 'endpointsPruned': pruned_endpoints, 'registryRefreshed': refreshed, 'fromEndpoint': endpoint,
      'surface': os.path.abspath(surface_path), 'surfaceSha256': sha(surface_bytes), 'accountReads': 0, 'academyWrites': 0}).encode())
os.rename(stage, final)
print('staged', gen, 'registry', len(registry), 'added', names, 'refreshed', len(refreshed), 'pruned', len(pruned_tools), 'endpoints_pruned', pruned_endpoints, 'surface', sha(surface_bytes)[:12])
if o.activate:
    os.makedirs(KEEP, 0o700, exist_ok=True)
    keep = os.path.join(KEEP, 'pointer.before-' + gen + '.' + os.path.basename(base) + '.json')
    if not os.path.exists(keep): wfile(keep, old_bytes)
    t = os.path.join(base, '.release.json.' + str(os.getpid())); wfile(t, nb); os.rename(t, pointer_path)
    print('activated', gen, 'previous', old_gen, 'kept', keep)
    tl = tools_list(['/usr/bin/env', 'ACADEMY_MCP_INSTALL_DIR=' + base, '/usr/local/bin/bun', '--no-env-file', os.path.join(base, 'launcher.mjs')])
    ns = sorted(t['name'] for t in tl)
    print('pointer', json.load(open(pointer_path))['generation'], 'tools', len(ns), 'bytes', len(json.dumps({'tools': tl}, ensure_ascii=False, separators=(',', ':')).encode()), 'names_sha', sha('\n'.join(ns).encode())[:12])
