#!/usr/bin/env python3
"""Lock-free uid 10000 launcher for the non-MCP pc_render endpoint.

Verifies pinned regular files (O_RDONLY | O_NOFOLLOW | O_NONBLOCK, <= 64 MiB, SHA-256)
and executes bun with a clean uid 10000 environment (zero LMS secrets, zero .env,
zero account locks).
"""
import hashlib
import json
import os
import re
import stat
import sys
from typing import NoReturn

MAX_PIN_BYTES = 64 * 1024 * 1024
HEX64 = re.compile(r'^[0-9a-f]{64}$')
OWNER_UID = 10000
OWNER_HOME = '/opt/data/profiles/dc-gang-a-dev'
BUN_BIN = '/usr/local/bin/bun'
SETPRIV_BIN = '/usr/bin/setpriv'


def fail(code: str) -> NoReturn:
    sys.stderr.write(code + '\n')
    raise SystemExit(1)


def verify_pin(path: str, expected_sha256: str) -> None:
    if not isinstance(path, str) or not path.startswith('/') or '\x00' in path:
        fail('pc_render_pin_path_invalid')
    if not isinstance(expected_sha256, str) or not HEX64.fullmatch(expected_sha256):
        fail('pc_render_pin_digest_invalid')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        fail('pc_render_pin_open_failed')
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail('pc_render_pin_not_regular')
        if st.st_size > MAX_PIN_BYTES:
            fail('pc_render_pin_too_large')
        digest = hashlib.sha256()
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_PIN_BYTES:
                fail('pc_render_pin_too_large')
            digest.update(chunk)
        if digest.hexdigest() != expected_sha256:
            fail('pc_render_pin_hash_mismatch')
    finally:
        os.close(fd)


def parse_spec(raw: str) -> tuple[list[str], dict[str, str]]:
    try:
        spec = json.loads(raw)
    except ValueError:
        fail('pc_render_spec_invalid')
    if not isinstance(spec, dict):
        fail('pc_render_spec_invalid')
    argv = spec.get('argv')
    pins = spec.get('pins')
    if not isinstance(argv, list) or len(argv) < 2 or not all(isinstance(x, str) and x and '\x00' not in x for x in argv):
        fail('pc_render_argv_invalid')
    if argv[0] != '--no-env-file' or not argv[1].startswith('/'):
        fail('pc_render_argv_invalid')
    if not isinstance(pins, dict) or not pins or argv[1] not in pins:
        fail('pc_render_pins_invalid')
    i = 2
    while i < len(argv):
        if argv[i] == '--runtime-identity':
            if i + 2 >= len(argv):
                fail('pc_render_argv_invalid')
            m_path, m_sha = argv[i + 1], argv[i + 2]
            if m_path not in pins or pins[m_path] != m_sha:
                fail('pc_render_identity_pin_mismatch')
            i += 3
            continue
        i += 1
    return argv, pins


def clean_env() -> dict[str, str]:
    return {
        'HOME': OWNER_HOME,
        'HERMES_HOME': OWNER_HOME,
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'LANG': 'C.UTF-8',
    }


def launch_plan(raw_spec: str, euid: int) -> tuple[str, list[str], dict[str, str]]:
    argv, pins = parse_spec(raw_spec)
    for path, expected in pins.items():
        verify_pin(path, expected)
    env = clean_env()
    if euid == 0:
        cmd = [
            SETPRIV_BIN,
            f'--reuid={OWNER_UID}',
            f'--regid={OWNER_UID}',
            '--clear-groups',
            BUN_BIN,
            *argv,
        ]
        return SETPRIV_BIN, cmd, env
    if euid == OWNER_UID:
        return BUN_BIN, [BUN_BIN, *argv], env
    fail('pc_render_uid_refused')


def main(args: list[str] | None = None) -> None:
    cli = sys.argv[1:] if args is None else args
    if len(cli) != 1:
        fail('pc_render_spec_required')
    exe, cmd, env = launch_plan(cli[0], os.geteuid())
    os.execve(exe, cmd, env)


if __name__ == '__main__':
    main()
