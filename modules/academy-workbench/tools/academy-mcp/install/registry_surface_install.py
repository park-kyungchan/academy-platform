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
import argparse, json, os, re, sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import endpoint_install as release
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
release.scratch_paths(base=base, kept=KEEP, generation=os.path.join(base, 'releases', gen))
old = release.active_graph(base)
if os.path.lexists(os.path.join(base, 'releases', gen)):
    sys.exit('generation_exists')
if endpoint in RETIRED_ENDPOINTS or endpoint in release.NON_MCP:
    sys.exit('endpoint_retired@' + endpoint)
registry, pruned_tools = prune_registry(old.registry)
have = {r['tool']['name'] for r in registry}
files = old.files.copy()
files['endpoints.json'], pruned_endpoints = prune_endpoints(files['endpoints.json'])
eps = json.loads(files['endpoints.json'])
if endpoint not in eps:
    sys.exit('endpoint_unknown@' + endpoint)
spec = eps[endpoint]
release.guard_spawn(base, (old,))
listed = {t['name']: t for t in release.tools_list([spec['command'], *spec['args']], 'tools_list_failed',
                                                  env=release.env_for(spec), cwd=spec.get('cwd'))}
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
        if e['endpoint'] not in eps or e['endpoint'] in release.NON_MCP: sys.exit('composition_endpoint_unknown@' + e['tool']['name'])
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
release.validate_surface(surface, {r['tool']['name'] for r in registry})
files['registry.json'] = json.dumps(registry, indent=2, ensure_ascii=False).encode() + b'\n'
files['surface.json'] = surface_bytes
identities = {k: v for k, v in old.pointer['endpointIdentities'].items() if k not in RETIRED_ENDPOINTS} if old.v2 else None
prov = {'generation': gen, 'sourceCommit': o.commit, 'priorGeneration': old.generation,
        'registryAdded': names, 'registryPruned': pruned_tools, 'endpointsPruned': pruned_endpoints,
        'registryRefreshed': refreshed, 'fromEndpoint': endpoint, 'surface': os.path.abspath(surface_path),
        'surfaceSha256': release.sha(surface_bytes), 'accountReads': 0, 'academyWrites': 0}
target = release.save_generation(old, gen, files, prov, identities)
print('staged', gen, 'registry', len(registry), 'added', names, 'refreshed', len(refreshed),
      'pruned', len(pruned_tools), 'endpoints_pruned', pruned_endpoints, 'surface', release.sha(surface_bytes)[:12])
if o.activate:
    release.activate(old, target, KEEP)
    release.readback(base, gen)
