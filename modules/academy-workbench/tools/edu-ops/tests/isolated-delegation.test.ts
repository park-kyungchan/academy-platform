import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  delegateToIsolatedWorker,
  qualifyWorkerEntry,
  resolveWorkerCredentials,
  shouldDelegateToWorker,
} from '../src/delegate.ts';
import { inspectRuntimeHealth, runIsolatedWorker } from '../src/runner.ts';

const uid = process.getuid?.() ?? 0;
const syntheticPassword = ['syn', 'thetic', 'pw'].join('-');

function ownerFiles(mode = 0o600): { secretEnvPath: string; identityPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-owner-'));
  const secretEnvPath = join(dir, 'secret.env');
  const identityPath = join(dir, 'owner-identity.json');
  writeFileSync(secretEnvPath, 'DC_ACADEMY_HTTP_PASSWORD=' + syntheticPassword + '\n', { mode });
  writeFileSync(identityPath, JSON.stringify({ sourceUsername: 'synthetic-teacher', teacherLabel: 't' }), { mode });
  chmodSync(secretEnvPath, mode);
  chmodSync(identityPath, mode);
  return { secretEnvPath, identityPath, dir };
}

function workerEntry(mode = 0o644): string {
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-entry-'));
  const entry = join(dir, 'edu-ops.mjs');
  writeFileSync(entry, '// synthetic worker\n');
  chmodSync(entry, mode);
  return entry;
}

describe('edu_ops_r2_root_delegates_lms_reads_to_uid_10000_worker', () => {
  test('only root delegates, only LMS read commands, never help/version/pdf/writes', () => {
    expect(shouldDelegateToWorker(['brief', '77001'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['dailyrecord', 'get', '77001'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['doctor'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['alimtalk', 'list'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['alimtalk', 'send', '--plan', '/x'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['pdf', 'status'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['exam', 'draft'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['brief', '--help'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['--version'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['brief', '77001'], 10000)).toBe(false);
    expect(shouldDelegateToWorker([], 0)).toBe(false);
  });

  test('credentials come from strict owner files; loose modes and missing files refuse', () => {
    const good = ownerFiles();
    const cred = resolveWorkerCredentials({}, { ...good, expectedOwnerUid: uid });
    expect(cred.DC_ACADEMY_HTTP_USERNAME).toBe('synthetic-teacher');
    expect(cred.DC_ACADEMY_HTTP_PASSWORD).toBe(syntheticPassword);

    const loose = ownerFiles(0o644);
    expect(() => resolveWorkerCredentials({}, { ...loose, expectedOwnerUid: uid })).toThrow(
      'owner_credentials_unqualified',
    );
    expect(() =>
      resolveWorkerCredentials({}, {
        secretEnvPath: join(good.dir, 'absent.env'),
        identityPath: good.identityPath,
        expectedOwnerUid: uid,
      }),
    ).toThrow('lms_credentials_unavailable');
    expect(() => resolveWorkerCredentials({}, { ...good, expectedOwnerUid: uid + 1 })).toThrow(
      'owner_credentials_unqualified',
    );
  });

  test('worker entry must exist, be owner-held and not group/other-writable', () => {
    expect(() => qualifyWorkerEntry('/nonexistent/edu-ops.mjs', uid)).toThrow('worker_entry_missing');
    expect(() => qualifyWorkerEntry(workerEntry(0o666), uid)).toThrow('worker_entry_unqualified');
    expect(() => qualifyWorkerEntry(workerEntry(0o600), uid)).toThrow('worker_entry_unqualified');
    expect(qualifyWorkerEntry(workerEntry(0o644), uid)).toMatch(/edu-ops\.mjs$/);
  });

  test('secrets reach only the spawned env: not argv, not the plan, plan drops to uid 10000 under the lock', () => {
    const files = ownerFiles();
    const entry = workerEntry();
    let seen: { command: string; args: readonly string[]; env: Record<string, string> } | null = null;
    const out = delegateToIsolatedWorker(['brief', '77001'], { PATH: '/usr/bin', SOME_CALLER_VAR: 'x' }, {
      entryPath: entry,
      entryOwnerUid: uid,
      storeDir: '/var/lib/academy-read/edu-ops',
      credentialPaths: { ...files, expectedOwnerUid: uid },
      spawner: (command, args, opts) => {
        seen = { command, args, env: opts.env };
        return { status: 0, stdout: '{"ok":true}\n', stderr: '', error: undefined };
      },
    });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain('"ok":true');
    expect(seen!.command).toBe('/usr/bin/flock');
    expect(seen!.args).toContain('--reuid=10000');
    expect(seen!.args.join(' ')).not.toContain(syntheticPassword);
    expect(seen!.env.DC_ACADEMY_HTTP_PASSWORD).toBe(syntheticPassword);
    expect(seen!.env.DC_ACADEMY_HTTP_USERNAME).toBe('synthetic-teacher');
    expect(seen!.env.EDU_OPS_ISOLATED_WORKER).toBe('1');
    expect(seen!.env.EDU_OPS_STORE_DIR).toBe('/var/lib/academy-read/edu-ops');
    expect(seen!.env.SOME_CALLER_VAR).toBeUndefined();
  });

  test('runIsolatedWorker refuses any secret key other than the credential pair', () => {
    expect(() =>
      runIsolatedWorker(
        { entryPath: '/opt/edu-ops/current/edu-ops.mjs', args: ['brief'], euid: 10000 },
        () => ({ status: 0, stdout: '', stderr: '', error: undefined }),
        { OTHER_TOKEN: 'x' } as never,
      ),
    ).toThrow('secret_env_key_forbidden');
  });

  test('doctor reports credential presence as booleans only', () => {
    const health = inspectRuntimeHealth({
      storeDir: '/nonexistent',
      sqlitePath: '/nonexistent/x.sqlite',
      spoolDir: '/nonexistent/spool',
      sessionCachePath: '/nonexistent/lms-session.json',
      env: { DC_ACADEMY_HTTP_USERNAME: 'synthetic-teacher', DC_ACADEMY_HTTP_PASSWORD: syntheticPassword },
    });
    expect(health.credentials).toEqual({
      isolatedWorker: false,
      usernamePresent: true,
      passwordPresent: true,
      sessionCacheOwnerMatches: false,
    });
    expect(JSON.stringify(health)).not.toContain(syntheticPassword);
  });
});
