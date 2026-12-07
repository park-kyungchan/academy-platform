#!/usr/bin/env python3
"""Stage or activate an endpoint update, or assemble an explicit v2 release.

The other installers import the graph and activation routines here so all four
validate the same release before they replace the pointer.
"""
import argparse
import errno
import fcntl
import hashlib
import json
import os
import re
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

MOD = 'modules/academy-workbench/tools/academy-mcp'
SELF = os.path.realpath(__file__)
V1, V2 = ('academy.mcp-release/1', 'academy.mcp-release/2')
NON_MCP = ('direct_probe', 'pc_render')
BUN = '/usr/local/bin/bun' if os.path.isfile('/usr/local/bin/bun') else shutil.which('bun')
CANONICAL_LOCK = '/var/lib/academy-read/native-academy-account.lock'
LOCK_PREFIX = ['--wait', '45', '--conflict-exit-code', '75']
FLOCK = '/usr/bin/flock'
PYTHON = '/usr/bin/python3'
NATIVE = 'native-endpoint-v2.py'
PC = 'pc-render-endpoint.py'
PIN_LIMIT = 8 * 1024 * 1024
IDENTITY_MISMATCH = 'release_endpoint_identity_mismatch'
TEST_BUILD = os.environ.get('ACADEMY_MCP_INSTALL_TEST_BUILD')
TEST_ROOT = os.environ.get('ACADEMY_MCP_INSTALL_TEST_ROOT')
GRAPH_FILES = ('routing', 'registry', 'endpoints', 'surface')
ROLES = {'entry', 'source', 'policy', 'admission', 'config', 'dependency'}


def name(value):
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}', value) or value in ('.', '..'):
        raise argparse.ArgumentTypeError('name must match [A-Za-z0-9._-]{1,64}')
    return value


def endpoint_name(value):
    if not re.fullmatch(r'[a-z][a-z0-9_]{0,63}', value):
        raise argparse.ArgumentTypeError('invalid endpoint name')
    return value


def entry_file(value):
    if not re.fullmatch(r'src/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ts', value):
        raise argparse.ArgumentTypeError('entry must be src/<file>.ts of the module')
    return value


def sha(data):
    return hashlib.sha256(data).hexdigest()


def compact(value):
    # Match JSON.stringify for the argument arrays and prefix objects hashed by Bun.
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def pin(path, data):
    return {'path': path, 'sha256': sha(data)}


def assign_owner(path, owner):
    if owner is None:
        return
    try:
        os.chown(path, owner, owner)
    except OSError as error:
        if error.errno not in (errno.EINVAL, errno.EPERM) or not TEST_ROOT:
            raise
        # Some scratch user namespaces do not map the endpoint UID/GID.
        for mapping in ('uid_map', 'gid_map'):
            ranges = [tuple(map(int, row.split())) for row in Path('/proc/self/' + mapping).read_text().splitlines()]
            if not any(start <= owner < start + length for start, _, length in ranges):
                return
        raise


def wfile(path, data, owner=None, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, 'wb') as f:
        os.fchmod(f.fileno(), mode)
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    assign_owner(path, owner)


def read_file(path, code, limit=PIN_LIMIT, modes=None, owned=False):
    try:
        if not isinstance(path, str) or not os.path.isabs(path) or os.path.realpath(path) != path:
            sys.exit(code)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as f:
            before = os.fstat(fd)
            mode = stat.S_IMODE(before.st_mode)
            if not stat.S_ISREG(before.st_mode) or mode & 0o022 or (modes and mode not in modes) or before.st_size > limit:
                sys.exit(code)
            if owned and (before.st_uid != os.geteuid() or before.st_nlink != 1):
                sys.exit(code)
            data = f.read(limit + 1)
            after = os.fstat(fd)
            if (len(data), after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
                    before.st_size, before.st_size, before.st_mtime_ns, before.st_ctime_ns):
                sys.exit(code)
            return data
    except (OSError, ValueError):
        sys.exit(code)


def unique_members(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('duplicate JSON member')
    return obj


def parse(raw, code):
    try:
        return json.loads(raw, object_pairs_hook=unique_members)
    except (ValueError, TypeError):
        sys.exit(code)


def is_sha(value):
    return isinstance(value, str) and bool(re.fullmatch(r'[a-f0-9]{64}', value))


def is_absolute(value):
    return isinstance(value, str) and '\0' not in value and os.path.isabs(value)


def read_pin(ref, code, expected=None, **options):
    if not isinstance(ref, dict) or set(ref) != {'path', 'sha256'} or not is_sha(ref['sha256']):
        sys.exit(code)
    if expected is not None and ref['path'] != expected:
        sys.exit(code)
    data = read_file(ref['path'], code, **options)
    if sha(data) != ref['sha256']:
        sys.exit(code)
    return data


def json_index(args, code=IDENTITY_MISMATCH):
    indexes = [i for i, arg in enumerate(args) if arg.lstrip().startswith(('{', '['))]
    if not indexes:
        return None
    if len(indexes) != 1 or indexes[0] != len(args) - 1:
        sys.exit(code)
    return indexes[0]


def specification(spec, code=IDENTITY_MISMATCH):
    if not isinstance(spec, dict):
        sys.exit(code)
    command, args = spec.get('command'), spec.get('args')
    if not isinstance(command, str) or not command or not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        sys.exit(code)
    i = json_index(args, code)
    if i is None:
        return command, args, None
    inner = parse(args[i], code)
    if not isinstance(inner, dict) or not isinstance(inner.get('argv'), list) or not all(isinstance(a, str) for a in inner['argv']) or not isinstance(inner.get('pins'), dict):
        sys.exit(code)
    return command, args[:i], inner


def lock_prefix(command, args):
    if command == FLOCK:
        if args[:1] == ['--nonblock'] and len(args) >= 2 and is_absolute(args[1]):
            return args[1], 2
        if args[:4] in (LOCK_PREFIX, ['--conflict-exit-code', '75', '--wait', '45']) and len(args) >= 5 and is_absolute(args[4]):
            return args[4], 5
    return None, 0


def launcher_path(executable):
    if executable[:1] == [PYTHON]:
        executable = executable[2 if executable[1:2] == ['-I'] else 1:]
    if len(executable) != 1 or not is_absolute(executable[0]):
        sys.exit(IDENTITY_MISMATCH)
    return executable[0]


def manifest_artifacts(manifest):
    if not isinstance(manifest, dict) or not {'schemaVersion', 'endpoint', 'semanticContractVersion', 'launchArgumentsSha256', 'artifacts'} <= set(manifest):
        sys.exit(IDENTITY_MISMATCH)
    if set(manifest) - {'schemaVersion', 'endpoint', 'semanticContractVersion', 'launchArgumentsSha256', 'launchPrefixSha256', 'accountLockPath', 'launcher', 'runtimeManifestPath', 'artifacts'}:
        sys.exit(IDENTITY_MISMATCH)
    artifacts = manifest['artifacts']
    if (manifest['schemaVersion'] != 'academy.endpoint-identity/1' or not is_sha(manifest['launchArgumentsSha256'])
            or not isinstance(manifest['semanticContractVersion'], str) or not re.fullmatch(r'[A-Za-z0-9._/-]{1,100}', manifest['semanticContractVersion'])
            or not isinstance(artifacts, list) or not 1 <= len(artifacts) <= 128):
        sys.exit(IDENTITY_MISMATCH)
    for key in ('accountLockPath', 'runtimeManifestPath'):
        if key in manifest and not is_absolute(manifest[key]):
            sys.exit(IDENTITY_MISMATCH)
    if 'runtimeManifestPath' in manifest and 'launchPrefixSha256' not in manifest:
        sys.exit(IDENTITY_MISMATCH)
    if 'launchPrefixSha256' in manifest and not is_sha(manifest['launchPrefixSha256']):
        sys.exit(IDENTITY_MISMATCH)
    paths = set()
    entries = []
    for artifact in artifacts:
        if (not isinstance(artifact, dict) or set(artifact) - {'path', 'sha256', 'role', 'runtimePath'}
                or artifact.get('role') not in ROLES or not is_absolute(artifact.get('path'))):
            sys.exit(IDENTITY_MISMATCH)
        path = artifact['path']
        runtime = artifact.get('runtimePath', path)
        if not is_absolute(runtime) or {path, runtime} & paths or ('runtimePath' in artifact and 'runtimeManifestPath' not in manifest):
            sys.exit(IDENTITY_MISMATCH)
        paths.update((path, runtime))
        if artifact['role'] == 'entry':
            entries.append(artifact)
    if len(entries) != 1:
        sys.exit(IDENTITY_MISMATCH)
    return artifacts, entries[0]


def verify_manifest(endpoint, spec, ref, command, prefix, inner):
    modes = (0o644, 0o444) if inner is not None else None
    manifest = parse(read_pin(ref, IDENTITY_MISMATCH, modes=modes), IDENTITY_MISMATCH)
    artifacts, entry = manifest_artifacts(manifest)
    if manifest['endpoint'] != endpoint:
        sys.exit(IDENTITY_MISMATCH)
    argv = spec['args'] if inner is None else inner['argv']
    entry_path = entry.get('runtimePath', entry['path'])
    if argv.count(entry_path) != 1 or argv.count('--runtime-identity') != 1:
        sys.exit(IDENTITY_MISMATCH)
    ix = argv.index(entry_path)
    manifest_path = manifest.get('runtimeManifestPath', ref['path'])
    if argv[ix+1:ix+4] != ['--runtime-identity', manifest_path, ref['sha256']] or sha(compact(argv[ix+4:])) != manifest['launchArgumentsSha256']:
        sys.exit(IDENTITY_MISMATCH)
    if inner is None:
        prefix = prefix[:ix]
    lock, lock_size = lock_prefix(command, prefix)
    lock_path = manifest.get('accountLockPath')
    if lock_path is not None and lock_path != lock:
        sys.exit(IDENTITY_MISMATCH)
    if endpoint == 'direct_probe' and (lock_path is None or prefix[:4] != LOCK_PREFIX):
        sys.exit(IDENTITY_MISMATCH)
    pc = endpoint == 'pc_render'
    if pc and (lock_path is not None or any(os.path.basename(a) == 'flock' for a in [command, *prefix])):
        sys.exit(IDENTITY_MISMATCH)
    if 'launchPrefixSha256' in manifest and sha(compact({'command': command, 'prefixArgs': prefix})) != manifest['launchPrefixSha256']:
        sys.exit(IDENTITY_MISMATCH)
    if inner is not None:
        path = launcher_path([command, *prefix] if pc else prefix[lock_size:])
        if (not pc and (lock is None or lock_path is None)) or os.path.basename(path) != (PC if pc else NATIVE):
            sys.exit(IDENTITY_MISMATCH)
        read_pin(manifest.get('launcher'), IDENTITY_MISMATCH, path)
        pins = {a['path']: a.get('sha256') for a in artifacts}
        if (set(inner) != {'argv', 'pins'} or manifest_path != ref['path'] or any(a.get('runtimePath', a['path']) != a['path'] for a in artifacts)
                or ref['path'] in pins or path in pins or inner['pins'] != {**pins, ref['path']: ref['sha256']}):
            sys.exit(IDENTITY_MISMATCH)
        prelude = argv[:ix]
        if not pc and prelude and is_absolute(prelude[0]) and os.path.basename(prelude[0]) == 'bun':
            prelude = prelude[1:]
        if (pc or prelude) and prelude != ['--no-env-file']:
            sys.exit(IDENTITY_MISMATCH)
    elif 'launcher' in manifest:
        sys.exit(IDENTITY_MISMATCH)
    for artifact in artifacts:
        read_pin({'path': artifact['path'], 'sha256': artifact.get('sha256')}, 'release_artifact_mismatch')
    return manifest, lock


def within_root(path, label):
    if not TEST_ROOT:
        sys.exit('install_test_root_missing')
    if not is_absolute(path) or os.path.commonpath((os.path.realpath(TEST_ROOT), os.path.realpath(path))) != os.path.realpath(TEST_ROOT):
        sys.exit('install_test_path_outside_root@' + label)


def scratch_paths(test_build=False, **paths):
    if TEST_ROOT is not None or test_build:
        for label, path in paths.items():
            within_root(path, label)


def guard_spawn(base, graphs):
    """Check both generations as a group before the first endpoint or bridge probe."""
    if TEST_ROOT is None and not any(g.test_build for g in graphs):
        return
    within_root(base, 'base')
    within_root(os.path.join(base, 'launcher.mjs'), 'launcher')
    interpreters = {os.path.realpath(p) for p in (BUN, PYTHON, sys.executable) if p}
    inert = {os.path.realpath(p) for p in ('/bin/false', '/bin/true')}
    for graph in graphs:
        for spec in graph.endpoints.values():
            command, prefix, _ = specification(spec)
            executable = [command, *prefix]
            if os.path.basename(command) == 'flock':
                lock, size = lock_prefix(command, prefix)
                within_root(lock, 'account-lock')
                executable = prefix[size:]
            if not executable:
                sys.exit('endpoint_spec_unqualified')
            program = os.path.realpath(executable[0])
            if program in interpreters:
                args = iter(executable[1:])
                script = next((arg for arg in args if arg not in ('-I', '-u', '--no-env-file', '--')), None)
                within_root(script, 'launcher')
            elif program not in inert:
                within_root(executable[0], 'launcher')


def optional_file(path, code, **options):
    return read_file(path, code, **options) if os.path.lexists(path) else None


class Graph:
    def __init__(self, base, pointer_bytes, *, restore=False, complete=False, require_probe=False, launches_only=False):
        self.base = base
        self.pointer_bytes = pointer_bytes
        p = parse(pointer_bytes, 'release_pointer_unqualified')
        schema_code = 'restore_pointer_schema_unexpected' if restore else 'release_format_unsupported'
        if not isinstance(p, dict) or p.get('schemaVersion') not in (V1, V2):
            sys.exit(schema_code)
        self.v2 = p['schemaVersion'] == V2
        try:
            self.generation = name(p.get('generation', ''))
        except (argparse.ArgumentTypeError, TypeError):
            sys.exit('release_pointer_unqualified')
        self.dir = os.path.join(base, 'releases', self.generation)
        if self.v2 and (not isinstance(p.get('bridge'), dict) or not isinstance(p.get('endpointIdentities'), dict)):
            sys.exit('pointer_v2_bridge_missing')
        required = {'schemaVersion', 'generation', 'routing', 'registry', 'endpoints'}
        if self.v2:
            required.update(('bridge', 'endpointIdentities'))
        if not required <= set(p) <= required | {'surface', 'textbookStructure'}:
            sys.exit('release_pointer_unqualified')
        self.pointer = p
        prov = optional_file(os.path.join(self.dir, 'provenance.json'), 'provenance_unqualified')
        self.provenance = parse(prov, 'provenance_unqualified') if prov is not None else {}
        if not isinstance(self.provenance, dict):
            sys.exit('provenance_unqualified')
        self.test_build = self.provenance.get('testBuild') is True
        scratch_paths(self.test_build, base=base, generation=self.dir)
        if launches_only:
            self.endpoints = {}
            if TEST_ROOT:
                # A rollback can recover from corrupt active artifacts. Only the prior launch paths are needed for scratch confinement.
                self.endpoints = parse(read_file(os.path.join(self.dir, 'endpoints.json'), 'release_payload_unqualified'),
                                       'release_payload_unqualified')
                if not isinstance(self.endpoints, dict):
                    sys.exit('release_payload_unqualified')
            return
        hash_code = 'restore_hash_mismatch@' if restore else 'copy_hash_mismatch@'
        self.files = {}
        for key in GRAPH_FILES:
            if key in p:
                path = os.path.join(self.dir, key + '.json')
                if not isinstance(p[key], dict) or p[key].get('path') != path:
                    sys.exit(('restore_outside_base@' if restore else 'pointer_path_outside_base@') + key)
                self.files[key + '.json'] = read_pin(p[key], hash_code + key, path)
        bridge_path = os.path.join(self.dir, 'server.mjs')
        bridge_code = 'restore_hash_mismatch@bridge' if restore else 'bridge_hash_mismatch'
        bridge_pin = p['bridge'] if self.v2 else parse(read_file(os.path.join(self.dir, 'bridge-pin.json'), bridge_code, 4096, owned=True), bridge_code)
        self.files['server.mjs'] = read_pin(bridge_pin, bridge_code, bridge_path,
                                           limit=PIN_LIMIT if self.v2 else 32*1024*1024, owned=True)
        if 'textbookStructure' in p:
            read_pin(p['textbookStructure'], hash_code + 'textbookStructure')
        self.endpoints = parse(self.files['endpoints.json'], 'release_payload_unqualified')
        self.registry = parse(self.files['registry.json'], 'release_payload_unqualified')
        self.validate_inventory()
        self.manifests = {}
        locks = set()
        if self.v2 and self.endpoints.keys() != p['endpointIdentities'].keys():
            sys.exit('release_payload_unqualified')
        for endpoint, spec in self.endpoints.items():
            command, prefix, inner = specification(spec)
            if self.v2:
                manifest, lock = verify_manifest(endpoint, spec, p['endpointIdentities'][endpoint], command, prefix, inner)
                self.manifests[endpoint] = manifest
                if lock and endpoint in ('dailyrecord', 'paper1', 'paper2', 'direct_probe'):
                    locks.add(lock)
            elif complete and inner is not None:
                for path, digest in inner['pins'].items():
                    read_pin({'path': path, 'sha256': digest}, hash_code + endpoint)
        if len(locks) > 1:
            sys.exit(IDENTITY_MISMATCH)
        direct_path = os.path.join(self.dir, 'direct-probe.mjs')
        direct = optional_file(direct_path, 'direct_probe_caller_unqualified')
        if direct is not None:
            self.files['direct-probe.mjs'] = direct
        elif (require_probe or (self.v2 and 'direct_probe' in self.endpoints)
              or (isinstance(self.provenance.get('endpointServer'), dict)
                  and self.provenance['endpointServer'].get('endpoint') == 'direct_probe')):
            sys.exit('direct_probe_caller_missing')
        self.memory = optional_file(os.path.join(self.dir, 'memory-bindings.json'), 'memory_bindings_unqualified', modes=(0o600,))
        if 'memoryBindingsSha256' in self.provenance and (self.memory is None or sha(self.memory) != self.provenance['memoryBindingsSha256']):
            sys.exit('memory_bindings_unqualified')

    def validate_inventory(self):
        if (not isinstance(self.endpoints, dict) or not isinstance(self.registry, list) or len(self.registry) > 256
                or any(not re.fullmatch(r'[a-z][a-z0-9_]{0,63}', ep) for ep in self.endpoints)):
            sys.exit('release_payload_unqualified')
        names = set()
        for row in self.registry:
            if (not isinstance(row, dict) or set(row) != {'endpoint', 'upstreamName', 'tool'}
                    or not isinstance(row['endpoint'], str) or row['endpoint'] not in self.endpoints or row['endpoint'] in NON_MCP
                    or not isinstance(row['tool'], dict)):
                sys.exit('release_payload_unqualified')
            for tool_name in (row['tool'].get('name'), row['upstreamName']):
                if not isinstance(tool_name, str) or not re.fullmatch(r'[a-z][a-z0-9_]{0,127}', tool_name):
                    sys.exit('release_payload_unqualified')
            tool_name = row['tool']['name']
            if tool_name in names:
                sys.exit('release_payload_unqualified')
            names.add(tool_name)
        routing = parse(self.files['routing.json'], 'routing_invalid')
        if not isinstance(routing, dict) or set(routing) - {'admissionPath', 'admissionSha256', 'paperScopes'}:
            sys.exit('routing_invalid')
        if 'admissionPath' in routing and not is_absolute(routing['admissionPath']) or 'admissionSha256' in routing and not is_sha(routing['admissionSha256']):
            sys.exit('routing_invalid')
        if 'surface.json' in self.files:
            surface = parse(self.files['surface.json'], 'release_surface_unqualified')
            validate_surface(surface, names)


def validate_surface(surface, names):
    code = 'release_surface_unqualified'
    if (not isinstance(surface, dict) or set(surface) - {'schemaVersion', 'tools', 'instructions'}
            or surface.get('schemaVersion') != 'academy.mcp-surface/1' or not isinstance(surface.get('tools'), list)
            or len(surface['tools']) > 257):
        sys.exit(code)
    if 'instructions' in surface and (not isinstance(surface['instructions'], str) or len(surface['instructions'].encode()) > 16384):
        sys.exit(code)
    seen = set()
    for tool in surface['tools']:
        if (not isinstance(tool, dict) or set(tool) - {'name', 'description', 'title', 'inputSchema'}
                or not all(isinstance(tool.get(k), str) for k in ('name', 'description'))):
            sys.exit(code)
        n = tool['name']
        if n in seen or n not in (names | {'academy_runtime_identity'}):
            sys.exit(code)
        if ('title' in tool and not isinstance(tool['title'], str)) or ('inputSchema' in tool and (
                not isinstance(tool['inputSchema'], dict) or tool['inputSchema'].get('type') != 'object')):
            sys.exit(code)
        seen.add(n)


def active_graph(base, **options):
    path = os.path.join(base, 'release.json')
    return Graph(base, read_file(path, 'base_pointer_missing@' + base, 65536), **options)


def artifact_dir(path, owner):
    if os.path.lexists(path):
        sys.exit('artifact_exists@' + path)
    os.mkdir(path, 0o700)
    assign_owner(path, owner)


def save_generation(old, generation, files, prov, identities=None, memory=None, textbook=None):
    final = os.path.join(old.base, 'releases', generation)
    scratch_paths(old.test_build or prov.get('testBuild'), generation=final)
    if os.path.lexists(final):
        sys.exit('generation_exists@' + final)
    pointer = {'schemaVersion': V1 if identities is None else V2, 'generation': generation}
    for k in GRAPH_FILES:
        if k + '.json' in files:
            pointer[k] = pin(os.path.join(final, k + '.json'), files[k + '.json'])
    textbook = textbook if textbook is not None else old.pointer.get('textbookStructure')
    if textbook is not None:
        pointer['textbookStructure'] = textbook
    bridge = pin(os.path.join(final, 'server.mjs'), files['server.mjs'])
    files = files.copy()
    if identities is None:
        files['bridge-pin.json'] = compact(bridge)
    else:
        pointer.update(bridge=bridge, endpointIdentities=identities)
    if old.test_build:
        prov['testBuild'] = True
    memory = old.memory if memory is None else memory
    if memory is not None:
        prov['memoryBindingsSha256'] = sha(memory)
        files['memory-bindings.json'] = memory
    files['provenance.json'] = compact(prov)
    files['release.json'] = json.dumps(pointer, indent=2).encode() + b'\n'
    stage = tempfile.mkdtemp(prefix='.' + generation + '.staging-', dir=os.path.dirname(final))
    try:
        for basename, data in files.items():
            wfile(os.path.join(stage, basename), data)
        os.rename(stage, final)
    finally:
        if os.path.isdir(stage):
            shutil.rmtree(stage)
    return Graph(old.base, files['release.json'])


def memory_path(base):
    return os.path.join(base, 'memory-bindings.json')


def read_memory(base):
    return optional_file(memory_path(base), 'memory_bindings_unqualified')


def memory_keep(pointer_path):
    path = Path(pointer_path)
    return str(path.with_name('memory-bindings.' + path.name[len('pointer.'):-len('.json')]))


def keep_state(base, pointer_bytes, memory, keep, generation):
    os.makedirs(keep, 0o700, exist_ok=True)
    path = os.path.join(keep, 'pointer.before-' + generation + '.' + os.path.basename(base) + '.json')
    mkeep = memory_keep(path)
    suffix = '.absent' if memory is None else '.json'
    other = '.json' if memory is None else '.absent'
    for dest, content in ((path, pointer_bytes), (mkeep + suffix, memory or b'')):
        if os.path.lexists(dest) and read_file(dest, 'kept_state_conflict') != content:
            sys.exit('kept_state_conflict')
    if os.path.lexists(mkeep + other):
        sys.exit('kept_state_conflict')
    for dest, content in ((mkeep + suffix, memory or b''), (path, pointer_bytes)):
        if not os.path.lexists(dest):
            wfile(dest, content)
    return path


def commit_state(base, pointer, memory, prior, *, restoring=False):
    pointer_path = os.path.join(base, 'release.json')
    mb_path = memory_path(base)
    with tempfile.TemporaryDirectory(prefix='.activation-', dir=base) as stage:
        temp_pointer = os.path.join(stage, 'release.json')
        wfile(temp_pointer, pointer)
        if memory != prior:
            if memory is None:
                os.unlink(mb_path)
            else:
                move_memory(stage, mb_path, memory)
        try:
            os.replace(temp_pointer, pointer_path)
        except OSError:
            if memory != prior:
                if prior is None:
                    os.unlink(mb_path)
                else:
                    move_memory(stage, mb_path, prior)
            raise
    if memory != prior or restoring and memory is not None:
        if restoring:
            print('memory-bindings restored' if memory is not None else 'memory-bindings removed (absent before the install)', mb_path)
        else:
            print('memory-bindings written', mb_path)


def move_memory(stage, dest, data):
    path = os.path.join(stage, 'memory-bindings.json')
    wfile(path, data)
    os.replace(path, dest)


@contextmanager
def activation_lock(base):
    fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022 or os.path.realpath(base) != base:
            sys.exit('release_base_unqualified')
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def activate(old, target, keep, *, require_probe=False):
    scratch_paths(target.test_build or old.test_build, base=old.base, kept=keep)
    base = old.base
    with activation_lock(base):
        if read_file(os.path.join(base, 'release.json'), 'release_pointer_unqualified', 65536) != old.pointer_bytes:
            sys.exit('release_pointer_changed')
        # Re-read every pin immediately before either active file is changed.
        target = Graph(base, target.pointer_bytes, complete=True, require_probe=require_probe)
        guard_spawn(base, (old, target))
        prior = read_memory(base)
        if target.memory is not None and prior not in (None, target.memory):
            sys.exit('memory_bindings_conflict@' + memory_path(base))
        retained = keep_state(base, old.pointer_bytes, prior, keep, target.generation)
        commit_state(base, target.pointer_bytes, target.memory if target.memory is not None else prior, prior)
    print('activated', target.generation, 'previous', old.generation, 'kept', retained, flush=True)
    return retained


def restore(base, kept, keep):
    scratch_paths(base=base, kept=os.path.abspath(kept), backups=keep)
    with activation_lock(base):
        target, reverse = restore_state(base, kept, keep)
    print('restored', target.generation, flush=True)
    if reverse is not None:
        print('kept', reverse, flush=True)
    readback(base, target.generation)


def restore_state(base, kept, keep):
    pointer = read_file(os.path.abspath(kept), 'restore_pointer_unqualified', 65536)
    target = Graph(base, pointer, complete=True, restore=True)
    old_pointer = optional_file(os.path.join(base, 'release.json'), 'release_pointer_unqualified', limit=65536)
    old = Graph(base, old_pointer, launches_only=True) if old_pointer is not None else None
    guard_spawn(base, (old, target) if old is not None else (target,))
    prior = read_memory(base)
    mkeep = memory_keep(kept) if re.fullmatch(r'pointer\.before-.*\.json', os.path.basename(kept)) else None
    if mkeep and os.path.lexists(mkeep + '.json'):
        if os.path.lexists(mkeep + '.absent'):
            sys.exit('restore_memory_bindings_unqualified')
        memory = read_file(os.path.abspath(mkeep + '.json'), 'restore_memory_bindings_unqualified')
    elif mkeep and os.path.lexists(mkeep + '.absent'):
        if read_file(os.path.abspath(mkeep + '.absent'), 'restore_memory_bindings_unqualified'):
            sys.exit('restore_memory_bindings_unqualified')
        memory = None
    else:
        memory = target.memory if target.memory is not None else prior
    # The restore is itself reversible, with the same exact-byte companion format.
    reverse = None
    if old_pointer is not None:
        state_hash = sha(compact([sha(old_pointer), sha(prior) if prior is not None else None]))
        reverse = keep_state(base, old_pointer, prior, keep, 'restore-' + target.generation + '-' + state_hash[:12])
    commit_state(base, pointer, memory, prior, restoring=True)
    return target, reverse


def tools_list(command, code='readback_failed', *, env=None, cwd=None):
    msgs = [{'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'installer-readback', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}]
    try:
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, cwd=cwd) as p:
            try:
                p.stdin.write(compact(msgs[0]) + b'\n')
                p.stdin.flush()
                deadline = time.monotonic() + 120
                buffer = b''
                while len(buffer) < PIN_LIMIT and (remaining := deadline - time.monotonic()) > 0:
                    if not select.select([p.stdout], [], [], remaining)[0]:
                        break
                    chunk = os.read(p.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    *lines, buffer = (buffer + chunk).split(b'\n')
                    for line in lines:
                        try:
                            message = json.loads(line)
                        except ValueError:
                            continue
                        if not isinstance(message, dict):
                            continue
                        if message.get('id') == 1 and 'result' in message:
                            p.stdin.write(b''.join(compact(m) + b'\n' for m in msgs[1:]))
                            p.stdin.flush()
                        elif message.get('id') == 2:
                            result = message.get('result')
                            if isinstance(result, dict) and isinstance(result.get('tools'), list):
                                return result['tools']
                            sys.exit(code)
            finally:
                p.terminate()
                try:
                    p.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    p.kill()
    except OSError:
        pass
    sys.exit(code)


def readback(base, generation):
    if BUN is None:
        sys.exit('readback_failed: bun_missing')
    tools = tools_list([BUN, '--no-env-file', os.path.join(base, 'launcher.mjs')],
                       env={**env_for({}), 'ACADEMY_MCP_INSTALL_DIR': base})
    names = sorted(t['name'] for t in tools)
    print('pointer', generation, 'tools', len(names), 'bytes', len(compact({'tools': tools})), 'names_sha', sha('\n'.join(names).encode())[:12])


def env_for(spec):
    # Match the bridge's per-call endpoint environment.
    env = {k: os.environ[k] for k in ('HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER') if k in os.environ}
    return {**env, **spec.get('env', {})}


def probe(graph, endpoint):
    spec = graph.endpoints[endpoint]
    cmd = [spec['command'], *spec['args']]
    if endpoint not in NON_MCP:
        tools = tools_list(cmd, env=env_for(spec), cwd=spec.get('cwd'))
        names = sorted(t['name'] for t in tools)
        print('probe', endpoint, 'of', graph.generation, 'tools', len(names), 'names_sha', sha('\n'.join(names).encode())[:12])
        return
    _, _, inner = specification(spec)
    manifest = graph.manifests.get(endpoint)
    if manifest is None:
        digest = inner['pins'][spec_bundle(inner, endpoint)]
    else:
        digest = next(a['sha256'] for a in manifest['artifacts'] if a['role'] == 'entry')
    p = subprocess.run(cmd, input=b'{"operation":"identity"}', capture_output=True, timeout=120, env=env_for(spec), cwd=spec.get('cwd'))
    try:
        answer = json.loads(p.stdout.splitlines()[0])
    except (ValueError, IndexError):
        sys.exit('readback_failed: identity')
    if p.returncode or answer.get('operation') != 'identity' or answer.get('sha256') != digest:
        sys.exit(IDENTITY_MISMATCH)
    if manifest is not None:
        identity = answer.get('endpointIdentity') or {}
        if identity.get('status') != 'qualified' or identity.get('endpoint') != endpoint or identity.get('manifestSha256') != graph.pointer['endpointIdentities'][endpoint]['sha256']:
            sys.exit(IDENTITY_MISMATCH)
    print('probe', endpoint, 'of', graph.generation, 'identity', digest[:12])


def build_options(parser):
    parser.add_argument('--format', choices=('2',))
    parser.add_argument('--account-lock')
    parser.add_argument('--native-launcher')
    parser.add_argument('--pc-render-launcher')


def build_sources(base, commit, sources):
    repo = subprocess.run(['git', '-C', os.path.dirname(SELF), 'rev-parse', '--show-toplevel'],
                          capture_output=True, text=True, check=True).stdout.strip()
    full = subprocess.run(['git', '-C', repo, 'rev-parse', '--verify', commit + '^{commit}'],
                          capture_output=True, text=True, check=True).stdout.strip()
    deps = os.path.join(repo, MOD, 'node_modules')
    if TEST_BUILD is None:
        if not BUN:
            sys.exit('bun_missing')
        if not os.path.isdir(deps):
            sys.exit('module_node_modules_missing@' + deps)
    else:
        scratch_paths(True, base=base, build=os.path.abspath(TEST_BUILD))
    built = {}
    with tempfile.TemporaryDirectory(prefix='.build-', dir=base) as tmp:
        if TEST_BUILD is None:
            arch = subprocess.run(['git', '-C', repo, 'archive', full, MOD, 'apps/academy/dc-gang-a/src'], capture_output=True, check=True).stdout
            subprocess.run(['tar', '-x', '-C', tmp], input=arch, check=True)
            os.symlink(deps, os.path.join(tmp, MOD, 'node_modules'))
            app_deps = os.path.join(repo, 'apps/academy/dc-gang-a/node_modules')
            if os.path.isdir(app_deps):
                os.symlink(app_deps, os.path.join(tmp, 'apps/academy/dc-gang-a/node_modules'))
        # Give the test hook the real destination basename for each artifact.
        for output, source in sources.items():
            out = os.path.join(tmp, output)
            if TEST_BUILD is None:
                cmd = [BUN, 'build', MOD + '/' + source, '--target=bun', '--outfile=' + out]
            else:
                cmd = [TEST_BUILD, full, out]
            subprocess.run(cmd, cwd=tmp, check=True, stdout=subprocess.DEVNULL)
            built[output] = Path(out).read_bytes()
    return repo, full, built


def spec_bundle(inner, endpoint):
    paths = [a for a in inner['argv'] if a.endswith('/' + endpoint + '-server.mjs')]
    if len(paths) != 1 or paths[0] not in inner['pins']:
        sys.exit('endpoint_bundle_unqualified')
    return paths[0]


def replace_bundle(inner, endpoint, path, data):
    prior = spec_bundle(inner, endpoint)
    argv = [path if a == prior else a for a in inner['argv']]
    pins = {p: h for p, h in inner['pins'].items() if p != prior}
    pins[path] = sha(data)
    return argv, pins


def take_option(argv, opt, count):
    if opt not in argv:
        return argv, []
    i = argv.index(opt)
    if argv.count(opt) != 1 or i + count >= len(argv):
        sys.exit('endpoint_arguments_unqualified@' + opt)
    return argv[:i] + argv[i+count+1:], argv[i:i+count+1]


def transfer_memory(base, argv, prefix, previous):
    argv, inner = take_option(argv, '--memory-bindings', 2)
    prefix, outer = take_option(prefix, '--memory-bindings', 2)
    if not inner and not outer:
        return argv, prefix, previous
    if (inner and outer and inner != outer) or not all(is_absolute(p) for p in (inner or outer)[1:]):
        sys.exit('memory_bindings_arguments_invalid')
    _, exe, store = inner or outer
    memory = json.dumps({'schemaVersion': 'academy.memory-bindings/1', 'memoryBin': exe, 'storePath': store}).encode()
    if previous not in (None, memory) or read_memory(base) not in (None, memory):
        sys.exit('memory_bindings_conflict@' + memory_path(base))
    return argv, prefix, memory


def roles_for(argv, pins, entry, previous=()):
    roles = {a['path']: a['role'] for a in previous}
    for flag, role, count in (('--dailyrecord-policy', 'policy', 2), ('--dailyrecord-learning', 'policy', 2),
                              ('--dailyrecord-admission', 'admission', 1), ('--metadata-admission', 'admission', 1),
                              ('--dailyrecord-native', 'config', 1)):
        if flag in argv:
            at = argv.index(flag)
            for i in range(at + 1, at + 1 + count * 2, 2):
                if i+1 >= len(argv) or pins.get(argv[i]) != argv[i+1]:
                    sys.exit(IDENTITY_MISMATCH)
                roles[argv[i]] = role
    return [{'path': p, 'sha256': h, 'role': 'entry' if p == entry else roles.get(p, 'dependency')} for p, h in pins.items()]


def write_wrapped(spec, endpoint, argv, pins, entry, launcher, manifest_path, owner, previous=None):
    command, prefix, _ = specification(spec)
    if argv.count(entry) != 1 or '--runtime-identity' in argv:
        sys.exit(IDENTITY_MISMATCH)
    ix = argv.index(entry)
    lock, _ = lock_prefix(command, prefix)
    manifest = {
        'schemaVersion': 'academy.endpoint-identity/1', 'endpoint': endpoint,
        'semanticContractVersion': (previous or {}).get('semanticContractVersion', 'academy-mcp/' + endpoint + '/1'),
        'launchArgumentsSha256': sha(compact(argv[ix+1:])),
        'launchPrefixSha256': sha(compact({'command': command, 'prefixArgs': prefix})),
        'launcher': launcher,
        'artifacts': roles_for(argv, pins, entry, (previous or {}).get('artifacts', ())),
    }
    if lock is not None:
        manifest['accountLockPath'] = lock
    data = compact(manifest)
    ref = pin(manifest_path, data)
    wfile(manifest_path, data, owner, 0o644)
    launch = {**spec, 'args': [*prefix, compact({
        'argv': [*argv[:ix+1], '--runtime-identity', ref['path'], ref['sha256'], *argv[ix+1:]],
        'pins': {**pins, ref['path']: ref['sha256']},
    }).decode()]}
    return launch, ref


def without_identity(argv, pins):
    argv, identity = take_option(argv, '--runtime-identity', 2)
    if identity:
        pins = {p: h for p, h in pins.items() if p != identity[1]}
    return argv, pins


def launcher_options(options):
    lock = options.account_lock or CANONICAL_LOCK
    if options.account_lock is not None:
        within_root(lock, 'account-lock')
    pc = options.pc_render_launcher or os.path.join(os.path.dirname(SELF), PC)
    if options.pc_render_launcher is not None:
        within_root(pc, 'pc-render-launcher')
    if os.path.basename(pc) != PC or options.native_launcher is not None and os.path.basename(options.native_launcher) != NATIVE:
        sys.exit(IDENTITY_MISMATCH)
    return lock, pc


def stage_pc_launcher(old, options, source, files):
    # The launcher runs as root. Keep it in the release directory, outside the endpoint-owned artifacts directory.
    data = read_file(source, IDENTITY_MISMATCH)
    files[PC] = data
    return pin(os.path.join(old.base, 'releases', options.generation, PC), data)


def assemble_v2(old, options, art, owner, files, endpoint_override=None):
    lock, pc_source = launcher_options(options)
    dailyrecord = old.endpoints.get('dailyrecord')
    if dailyrecord is None:
        sys.exit('dailyrecord_endpoint_missing')
    command, prefix, inner = specification(dailyrecord)
    if inner is None:
        sys.exit('endpoint_spec_unqualified')
    _, offset = lock_prefix(command, prefix)
    native = options.native_launcher or launcher_path(prefix[offset:])
    if os.path.basename(native) != NATIVE:
        sys.exit(IDENTITY_MISMATCH)
    native_pin = pin(native, read_file(native, IDENTITY_MISMATCH))
    pc_launcher = stage_pc_launcher(old, options, pc_source, files)
    eps = parse(files['endpoints.json'], 'release_payload_unqualified')
    sources = {'server.mjs': 'src/neutral-server.ts', 'direct-probe.mjs': 'scripts/direct-probe.ts'}
    entries = {}
    requested = [endpoint_override[0]] if endpoint_override else []
    for endpoint in dict.fromkeys([*eps, *requested, 'direct_probe', 'pc_render']):
        if endpoint_override and endpoint == endpoint_override[0]:
            source = endpoint_override[1]
        elif endpoint in ('dailyrecord', *NON_MCP):
            source = 'src/' + endpoint.replace('_', '-') + '-server.ts'
        elif endpoint in ('paper1', 'paper2', 'saved'):
            source = 'src/pool-server.ts'
        else:
            _, _, other = specification(eps[endpoint])
            candidates = [Path(a).stem for a in (other or {}).get('argv', []) if a.endswith('-server.mjs')]
            if len(candidates) != 1:
                sys.exit('endpoint_bundle_unqualified@' + endpoint)
            source = 'src/' + candidates[0].replace('_', '-') + '.ts'
        bundle = endpoint + '-server.mjs'
        sources[bundle] = source
        entries[endpoint] = os.path.join(art, bundle)
    repo, full, built = build_sources(old.base, options.commit, sources)
    artifact_dir(art, owner)
    for endpoint, entry in entries.items():
        wfile(entry, built[endpoint + '-server.mjs'], owner)
    identities, endpoints = {}, {}
    memory = old.memory
    pc_options = []
    for endpoint, entry in entries.items():
        if endpoint == 'pc_render':
            continue
        source = dailyrecord if endpoint == 'direct_probe' else eps.get(endpoint, dailyrecord)
        _, _, launch = specification(source)
        if launch is None:
            sys.exit('endpoint_spec_unqualified@' + endpoint)
        candidates = [a for a in launch['argv'] if a.endswith('-server.mjs') and a in launch['pins']]
        if len(candidates) != 1:
            sys.exit('endpoint_bundle_unqualified@' + endpoint)
        prior = candidates[0]
        argv, pins = without_identity(launch['argv'], launch['pins'])
        ix = argv.index(prior)
        args = argv[ix+1:]
        args, transferred = take_option(args, '--pc-executor', 4)
        if endpoint == 'dailyrecord':
            pc_options = transferred
        if endpoint in ('dailyrecord', 'direct_probe'):
            args = [arg for arg in args if arg != '--no-session-cache']
        args, _, memory = transfer_memory(old.base, args, [], memory)
        pins = {p: h for p, h in pins.items() if p != prior and (p not in argv[ix+1:] or p in args)}
        pins[entry] = sha(built[endpoint + '-server.mjs'])
        new_spec = {**source, 'command': FLOCK, 'args': [*LOCK_PREFIX, lock, PYTHON, '-I', native]}
        endpoints[endpoint], identities[endpoint] = write_wrapped(
            new_spec, endpoint, [*argv[:ix], entry, *args], pins, entry, native_pin,
            os.path.join(art, endpoint + '-manifest.json'), owner, old.manifests.get(endpoint))
    entry = entries['pc_render']
    pc_pins = {}
    if 'pc_render' in eps:
        _, _, prior_pc = specification(eps['pc_render'])
        if prior_pc is None:
            sys.exit('endpoint_spec_unqualified@pc_render')
        prior_entry = spec_bundle(prior_pc, 'pc_render')
        pc_argv, pc_pins = without_identity(prior_pc['argv'], prior_pc['pins'])
        prior_args = pc_argv[pc_argv.index(prior_entry)+1:]
        if pc_options and '--pc-executor' in prior_args:
            sys.exit('pc_executor_arguments_invalid')
        pc_options = [*prior_args, *pc_options]
        del pc_pins[prior_entry]
    pc_pins[entry] = sha(built['pc_render-server.mjs'])
    endpoints['pc_render'], identities['pc_render'] = write_wrapped(
        {'command': PYTHON, 'args': ['-I', pc_launcher['path']]}, 'pc_render', ['--no-env-file', entry, *pc_options], pc_pins, entry,
        pc_launcher, os.path.join(art, 'pc_render-manifest.json'), owner, old.manifests.get('pc_render'))
    files.update({'server.mjs': built['server.mjs'], 'direct-probe.mjs': built['direct-probe.mjs'],
                  'endpoints.json': json.dumps(endpoints, indent=1).encode()})
    textbook = old.pointer.get('textbookStructure')
    if textbook is None:
        path = os.path.join(art, 'textbook-structure.json')
        data = subprocess.run(['git', '-C', repo, 'show', full + ':' + MOD + '/data/textbook-structure.json'],
                              capture_output=True, check=True).stdout
        wfile(path, data, owner)
        textbook = pin(path, data)
    return full, identities, memory, textbook


def update_pc_render(old, options, art, owner, source, files):
    """Move a legacy executor configuration and update pc_render in the same graph."""
    _, pc_source = launcher_options(options)
    existing = old.endpoints.get('pc_render')
    prior = old.manifests.get('pc_render')
    eps = old.endpoints.copy()
    identities = old.pointer['endpointIdentities'].copy() if old.v2 else None
    pc_args, pc_pins, replaces = [], {}, None
    if existing is not None:
        _, _, inner = specification(existing)
        if inner is None:
            entry = next(a for a in prior['artifacts'] if a['role'] == 'entry')
            replaces = entry['path']
            ix = existing['args'].index(entry.get('runtimePath', replaces))
            pc_args = existing['args'][ix+4:]
            pc_pins = {a['path']: a['sha256'] for a in prior['artifacts'] if a['role'] != 'entry'}
        else:
            replaces = spec_bundle(inner, 'pc_render')
            argv, pc_pins = without_identity(inner['argv'], inner['pins'])
            pc_args = argv[argv.index(replaces)+1:]
            del pc_pins[replaces]
    _, full, built = build_sources(old.base, options.commit, {'pc_render-server.mjs': source})
    artifact_dir(art, owner)
    dailyrecord = eps.get('dailyrecord')
    if dailyrecord is not None:
        _, prefix, inner = specification(dailyrecord)
        argv = inner['argv'] if inner is not None else dailyrecord['args']
        remaining, moved = take_option(argv, '--pc-executor', 4)
        if moved:
            if '--pc-executor' in pc_args:
                sys.exit('pc_executor_arguments_invalid')
            pc_args.extend(moved)
            remaining = [arg for arg in remaining if arg != '--no-session-cache']
            if inner is None:
                manifest = old.manifests.get('dailyrecord')
                if manifest is None:
                    eps['dailyrecord'] = {**dailyrecord, 'args': remaining}
                else:
                    ref = old.pointer['endpointIdentities']['dailyrecord']
                    entry = next(a for a in manifest['artifacts'] if a['role'] == 'entry')
                    ix = remaining.index(entry.get('runtimePath', entry['path']))
                    if manifest.get('runtimeManifestPath', ref['path']) != ref['path']:
                        sys.exit(IDENTITY_MISMATCH)
                    path = os.path.join(art, 'dailyrecord-manifest.json')
                    if 'runtimeManifestPath' in manifest:
                        manifest = {**manifest, 'runtimeManifestPath': path}
                    data = compact({**manifest, 'launchArgumentsSha256': sha(compact(remaining[ix+4:]))})
                    wfile(path, data, owner, 0o644)
                    identities['dailyrecord'] = pin(path, data)
                    remaining[ix+2:ix+4] = [path, sha(data)]
                    eps['dailyrecord'] = {**dailyrecord, 'args': remaining}
            elif old.v2:
                manifest = old.manifests['dailyrecord']
                entry = next(a['path'] for a in manifest['artifacts'] if a['role'] == 'entry')
                remaining, pins = without_identity(remaining, inner['pins'])
                pins = {p: h for p, h in pins.items() if p not in moved[1:] or p in remaining}
                eps['dailyrecord'], identities['dailyrecord'] = write_wrapped(
                    {**dailyrecord, 'args': prefix}, 'dailyrecord', remaining, pins, entry, manifest['launcher'],
                    os.path.join(art, 'dailyrecord-manifest.json'), owner, manifest)
            else:
                pins = {p: h for p, h in inner['pins'].items() if p not in moved[1:] or p in remaining}
                eps['dailyrecord'] = {**dailyrecord, 'args': [*prefix, compact({**inner, 'argv': remaining, 'pins': pins}).decode()]}
    launcher = (prior or {}).get('launcher')
    if launcher is None or options.pc_render_launcher is not None:
        launcher = stage_pc_launcher(old, options, pc_source, files)
    path = os.path.join(art, 'pc_render-server.mjs')
    bundle = built['pc_render-server.mjs']
    wfile(path, bundle, owner)
    pc_pins[path] = sha(bundle)
    argv = ['--no-env-file', path, *pc_args]
    prefix = ['-I', launcher['path']]
    spec = {'command': PYTHON, 'args': prefix}
    if old.v2:
        spec, identities['pc_render'] = write_wrapped(spec, 'pc_render', argv, pc_pins, path, launcher,
                                                     os.path.join(art, 'pc_render-manifest.json'), owner, prior)
    else:
        spec['args'] = [*prefix, compact({'argv': argv, 'pins': pc_pins}).decode()]
    eps['pc_render'] = spec
    files['endpoints.json'] = json.dumps(eps, indent=1).encode()
    return full, identities, old.memory, {'path': path, 'sha256': sha(bundle), 'replaces': replaces}


def update_endpoint(old, options, art, owner, endpoint, source, files):
    if endpoint == 'pc_render':
        return update_pc_render(old, options, art, owner, source, files)
    existing = old.endpoints.get(endpoint)
    template = existing if old.v2 and existing is not None else old.endpoints.get('dailyrecord')
    if template is None:
        sys.exit('dailyrecord_endpoint_missing')
    command, prefix, inner = specification(template)
    bundle_name = endpoint + '-server.mjs'
    sources = {bundle_name: source}
    if endpoint == 'direct_probe':
        sources['direct-probe.mjs'] = 'scripts/direct-probe.ts'
    _, full, built = build_sources(old.base, options.commit, sources)
    bundle = built[bundle_name]
    path = os.path.join(art, bundle_name)
    previous = old.manifests.get(endpoint)
    memory = old.memory
    identities = dict(old.pointer['endpointIdentities']) if old.v2 else None
    if inner is None:
        if not old.v2 or previous is None:
            sys.exit('endpoint_spec_unqualified')
        entry = next(a for a in previous['artifacts'] if a['role'] == 'entry')
        old_path = entry.get('runtimePath', entry['path'])
        ix = prefix.index(old_path)
        argv, memory_prefix, memory = transfer_memory(old.base, prefix[ix+4:], prefix[:ix], memory)
        if endpoint == 'dailyrecord':
            argv = [arg for arg in argv if arg != '--no-session-cache']
        manifest = {**previous, 'launchArgumentsSha256': sha(compact(argv)),
                    'artifacts': [{**pin(path, bundle), 'role': 'entry'} if a is entry else a for a in previous['artifacts']]}
        if 'launchPrefixSha256' in manifest:
            manifest['launchPrefixSha256'] = sha(compact({'command': command, 'prefixArgs': memory_prefix}))
        artifact_dir(art, owner)
        ref_path = os.path.join(art, endpoint + '-manifest.json')
        manifest.pop('runtimeManifestPath', None)
        if any('runtimePath' in a for a in manifest['artifacts']):
            manifest['runtimeManifestPath'] = ref_path
        data = compact(manifest)
        wfile(ref_path, data, owner, 0o644)
        identities[endpoint] = pin(ref_path, data)
        spec = {**template, 'args': [*memory_prefix, path, '--runtime-identity', ref_path, sha(data), *argv]}
    else:
        template_ep = endpoint if template is existing else 'dailyrecord'
        old_path = spec_bundle(inner, template_ep)
        argv, pins = replace_bundle(inner, template_ep, path, bundle)
        argv, pins = without_identity(argv, pins)
        argv, prefix, memory = transfer_memory(old.base, argv, prefix, memory)
        if endpoint == 'dailyrecord':
            argv = [arg for arg in argv if arg != '--no-session-cache']
        artifact_dir(art, owner)
        if old.v2:
            launcher = (old.manifests.get(template_ep) or {}).get('launcher')
            if launcher is None:
                sys.exit(IDENTITY_MISMATCH)
        if old.v2:
            if endpoint == 'dailyrecord':
                argv, _ = take_option(argv, '--pc-executor', 4)
            spec, identities[endpoint] = write_wrapped(
                {**template, 'command': command, 'args': prefix}, endpoint, argv, pins, path, launcher,
                os.path.join(art, endpoint + '-manifest.json'), owner, previous)
        else:
            spec = {**template, 'command': command, 'args': [*prefix, json.dumps({**inner, 'argv': argv, 'pins': pins})]}
    wfile(path, bundle, owner)
    files['endpoints.json'] = json.dumps({**old.endpoints, endpoint: spec}, indent=1).encode()
    if 'direct-probe.mjs' in built:
        files['direct-probe.mjs'] = built['direct-probe.mjs']
    replaces = None
    if existing is not None:
        if old.v2:
            replaces = old_path
        else:
            _, _, replaced_inner = specification(existing)
            if replaced_inner is None:
                sys.exit('endpoint_bundle_unqualified')
            replaces = spec_bundle(replaced_inner, endpoint)
    return full, identities, memory, {'path': path, 'sha256': sha(bundle), 'replaces': replaces}


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('commit')
    parser.add_argument('generation', type=name)
    parser.add_argument('artifact_name', type=name)
    parser.add_argument('--base', required=True, metavar='<dir>')
    parser.add_argument('--artifacts', required=True, metavar='<dir>')
    parser.add_argument('--kept', metavar='<dir>')
    parser.add_argument('--owner-uid', type=int)
    parser.add_argument('--endpoint', type=endpoint_name)
    parser.add_argument('--entry', type=entry_file)
    parser.add_argument('--probe', action='store_true')
    parser.add_argument('--activate', action='store_true')
    build_options(parser)
    options = parser.parse_args()
    base = os.path.abspath(options.base)
    arts = os.path.abspath(options.artifacts)
    keep = os.path.abspath(options.kept) if options.kept else os.path.join(base, 'pointers')
    art = os.path.join(arts, options.artifact_name)
    generation = options.generation
    final = os.path.join(base, 'releases', generation)
    endpoint = options.endpoint or 'dailyrecord'
    source = options.entry or 'src/' + endpoint.replace('_', '-') + '-server.ts'
    scratch_paths(TEST_BUILD is not None, base=base, artifacts=art, kept=keep, generation=final)
    launcher_options(options)
    old = active_graph(base)
    if (options.probe or options.activate) and (TEST_ROOT or old.test_build):
        guard_spawn(base, (old,))
    if os.path.lexists(final):
        target = Graph(base, read_file(os.path.join(final, 'release.json'), 'release_pointer_unqualified', 65536),
                       require_probe=endpoint == 'direct_probe')
        if target.generation != generation:
            sys.exit('release_pointer_unqualified')
    else:
        files = old.files.copy()
        prov = {'generation': generation, 'sourceBranch': 'main', 'priorGeneration': old.generation,
                'accountReads': 0, 'academyWrites': 0}
        if TEST_BUILD is not None:
            prov['testBuild'] = True
        textbook = None
        if options.format == '2':
            override = (endpoint, source) if options.endpoint or options.entry else None
            full, identities, memory, textbook = assemble_v2(old, options, art, options.owner_uid, files, override)
            print('staged', generation, 'from', full[:12], 'format 2')
        else:
            full, identities, memory, record = update_endpoint(old, options, art, options.owner_uid, endpoint, source, files)
            if options.endpoint:
                prov['endpointServer'] = {'endpoint': endpoint, 'entry': source, **record}
            else:
                prov['dailyrecordServer'] = record
            print('staged', generation, 'from', full[:12], endpoint, record['sha256'][:12], 'at', record['path'])
        prov.update(sourceCommit=full, serverSha256=sha(files['server.mjs']))
        target = save_generation(old, generation, files, prov, identities, memory, textbook)
        if memory is not None:
            print('memory-bindings staged', os.path.join(final, 'memory-bindings.json'))
    if options.probe:
        guard_spawn(base, (old, target))
        chosen = target.endpoints if options.format == '2' else (endpoint,)
        for graph in (old, target):
            for ep in chosen:
                if ep in graph.endpoints:
                    probe(graph, ep)
    if options.activate and old.generation != generation:
        activate(old, target, keep, require_probe=endpoint == 'direct_probe')
        readback(base, generation)


if __name__ == '__main__':
    main()
