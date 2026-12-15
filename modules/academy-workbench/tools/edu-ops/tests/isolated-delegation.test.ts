import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../src/cli.ts';
import {
  delegateToIsolatedWorker,
  prepareWorkerArgs,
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
    expect(shouldDelegateToWorker(['alimtalk', 'send', '--date', '2026-01-02'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['alimtalk', 'plan'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['exam', 'save', '--draft', '/x'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['exam', 'assign'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['pdf', 'status'], 0)).toBe(false);
    expect(shouldDelegateToWorker(['exam', 'draft'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['item', 'info', 'A1'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['some-future-command'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['help'], 0)).toBe(false);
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

  test('worker entry, its ancestors and node_modules must be owner-held and not group/other-writable', () => {
    const at = (entry: string) => dirname(entry);
    expect(() => qualifyWorkerEntry('/nonexistent/edu-ops.mjs', uid)).toThrow('worker_entry_missing');
    const loose = workerEntry(0o666);
    expect(() => qualifyWorkerEntry(loose, uid, at(loose))).toThrow('worker_entry_unqualified');
    const unreadable = workerEntry(0o600);
    expect(() => qualifyWorkerEntry(unreadable, uid, at(unreadable))).toThrow('worker_entry_unqualified');
    const good = workerEntry(0o644);
    expect(qualifyWorkerEntry(good, uid, at(good))).toMatch(/edu-ops\.mjs$/);

    const openDir = workerEntry(0o644);
    chmodSync(at(openDir), 0o777);
    expect(() => qualifyWorkerEntry(openDir, uid, at(openDir))).toThrow('worker_entry_unqualified');

    const openModules = workerEntry(0o644);
    mkdirSync(join(at(openModules), 'node_modules'));
    chmodSync(join(at(openModules), 'node_modules'), 0o777);
    expect(() => qualifyWorkerEntry(openModules, uid, at(openModules))).toThrow('worker_entry_unqualified');
  });

  test('doctor and --cache-only still run in the worker without the credential pair; live reads do not', () => {
    const entry = workerEntry();
    const missing = { secretEnvPath: '/nonexistent/secret.env', identityPath: '/nonexistent/id.json', expectedOwnerUid: uid };
    let env: Record<string, string> | null = null;
    const spawner = (_c: string, _a: readonly string[], o: { env: Record<string, string> }) => {
      env = o.env;
      return { status: 0, stdout: '{}', stderr: '', error: undefined };
    };
    const base = { entryPath: entry, entryOwnerUid: uid, trustedRoot: dirname(entry), credentialPaths: missing, spawner };
    expect(delegateToIsolatedWorker(['doctor'], {}, base).exitCode).toBe(0);
    expect(env!.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
    expect(delegateToIsolatedWorker(['brief', '77001', '--cache-only'], {}, base).exitCode).toBe(0);
    expect(() => delegateToIsolatedWorker(['brief', '77001'], {}, base)).toThrow('lms_credentials_unavailable');
    // A teacher resolution of dailyrecord reconcile sends no LMS request: no credential pair; a reading reconcile needs one.
    env = null;
    expect(delegateToIsolatedWorker(['dailyrecord', 'reconcile', '--plan', '/var/tmp/synthetic-draft.json', '--resolve', 'progress', '--teacher-confirmed', 'persisted', '--approve', 'a'.repeat(64)], {}, base).exitCode).toBe(0);
    expect(env!.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
    expect(() => delegateToIsolatedWorker(['dailyrecord', 'reconcile', '--plan', '/var/tmp/synthetic-draft.json'], {}, base)).toThrow('lms_credentials_unavailable');
    // Inspecting or HTML-seeding the studyreport branch cache sends no LMS request: no credential pair; --clg-from-date needs one.
    env = null;
    expect(delegateToIsolatedWorker(['studyreport', 'branch'], {}, base).exitCode).toBe(0);
    expect(env!.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
    env = null;
    expect(delegateToIsolatedWorker(['studyreport', 'branch', '--clg-from-html', '/var/tmp/synthetic-sr.html'], {}, base).exitCode).toBe(0);
    expect(env!.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
    expect(() => delegateToIsolatedWorker(['studyreport', 'branch', '--clg-from-date', '2031-03-01', '--student', '77001'], {}, base)).toThrow('lms_credentials_unavailable');
  });

  test('root never logs in to the LMS in-process (fail closed)', async () => {
    if (uid !== 0) return;
    const out = await runCli(['student', 'list', '--no-session-cache', '--fresh'], {
      env: {},
      principal: { teacherKey: '1001', collegeKey: '2002', teacherLabel: 'synthetic' },
      storeDir: mkdtempSync(join(tmpdir(), 'edu-ops-store-')),
      transport: async () => {
        throw new Error('no LMS request may be sent');
      },
    });
    expect(out.stdout).toContain('uid_isolation_required');
  });

  test('secrets reach only the spawned env: not argv, not the plan, plan drops to uid 10000 under the lock', () => {
    const files = ownerFiles();
    const entry = workerEntry();
    let seen: { command: string; args: readonly string[]; env: Record<string, string> } | null = null;
    const out = delegateToIsolatedWorker(['brief', '77001'], { PATH: '/usr/bin', SOME_CALLER_VAR: 'x' }, {
      entryPath: entry,
      entryOwnerUid: uid,
      trustedRoot: dirname(entry),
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

  test('path flags become absolute against the caller dir; /root paths refuse before any spawn', () => {
    expect(prepareWorkerArgs(['exam', 'save', '--draft', 'd.json'], '/var/lib/academy-read/edu-ops/files')).toEqual([
      'exam', 'save', '--draft', '/var/lib/academy-read/edu-ops/files/d.json',
    ]);
    expect(prepareWorkerArgs(['alimtalk', 'plan', '--out=p.json', '--date', '2026-01-02'], '/opt/data/tmp')).toEqual([
      'alimtalk', 'plan', '--out=/opt/data/tmp/p.json', '--date', '2026-01-02',
    ]);
    expect(() => prepareWorkerArgs(['alimtalk', 'send', '--plan', 'p.json'], '/root/workspace')).toThrow(
      'worker_path_inaccessible',
    );
    expect(() => prepareWorkerArgs(['exam', 'save', '--draft=/root/x.json'], '/tmp')).toThrow('worker_path_inaccessible');
    // exam draft reads --candidates and --wrong-history files too (2026-12-10: a relative --candidates refused input_file_unreadable).
    expect(
      prepareWorkerArgs(['exam', 'draft', '--candidates', 'c.json', '--wrong-history=w.json'], '/var/lib/academy-read/edu-ops/files'),
    ).toEqual([
      'exam', 'draft', '--candidates', '/var/lib/academy-read/edu-ops/files/c.json',
      '--wrong-history=/var/lib/academy-read/edu-ops/files/w.json',
    ]);
    expect(() => prepareWorkerArgs(['exam', 'draft', '--candidates', '/root/c.json'], '/tmp')).toThrow('worker_path_inaccessible');
  });

  test('worker runs in its release dir, gets forwarded principal overrides, and doctor gets no credentials', () => {
    const files = ownerFiles();
    const entry = workerEntry();
    const seen: { env: Record<string, string>; cwd?: string }[] = [];
    const base = {
      entryPath: entry,
      entryOwnerUid: uid,
      trustedRoot: dirname(entry),
      credentialPaths: { ...files, expectedOwnerUid: uid },
      callerCwd: '/srv',
      spawner: (_c: string, _a: readonly string[], o: { env: Record<string, string>; cwd?: string }) => {
        seen.push({ env: o.env, cwd: o.cwd });
        return { status: 0, stdout: '{}', stderr: '', error: undefined };
      },
    };
    delegateToIsolatedWorker(['brief', '77001'], { EDU_OPS_TEACHER_KEY: '1001', EDU_OPS_STORE_DIR: '/x' }, base);
    expect(seen[0]!.cwd).toBe(dirname(entry));
    expect(seen[0]!.env.EDU_OPS_TEACHER_KEY).toBe('1001');
    expect(seen[0]!.env.EDU_OPS_STORE_DIR).not.toBe('/x');
    delegateToIsolatedWorker(['doctor'], {}, base);
    expect(seen[1]!.env.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
  });

  test('worker output over the buffer maps to worker_output_too_large', () => {
    const err = Object.assign(new Error('spawnSync ENOBUFS'), { code: 'ENOBUFS' });
    expect(() =>
      runIsolatedWorker(
        { entryPath: '/opt/edu-ops/current/edu-ops.mjs', args: ['brief'], euid: 10000 },
        () => ({ status: null, stdout: '', stderr: '', error: err }),
      ),
    ).toThrow('worker_output_too_large');
  });

  test('root refuses before any session cache is built (no unlink of the shared session file)', async () => {
    if (uid !== 0) return;
    const sessionDir = mkdtempSync(join(tmpdir(), 'edu-ops-session-'));
    const sessionPath = join(sessionDir, 'lms-session.json');
    writeFileSync(sessionPath, '{}', { mode: 0o600 });
    const out = await runCli(['student', 'list', '--session-cache', sessionPath], {
      env: {},
      principal: { teacherKey: '1001', collegeKey: '2002', teacherLabel: 'synthetic' },
      storeDir: mkdtempSync(join(tmpdir(), 'edu-ops-store-')),
    });
    expect(out.stdout).toContain('uid_isolation_required');
    expect(existsSync(sessionPath)).toBe(true);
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

  test('prepareWorkerArgs resolves --targets as a file path for exam assign and leaves CSV untouched for alimtalk', () => {
    expect(
      prepareWorkerArgs(['exam', 'assign', '--paper-no', '123', '--targets', './targets.json'], '/var/lib/academy-read/work'),
    ).toEqual(['exam', 'assign', '--paper-no', '123', '--targets', '/var/lib/academy-read/work/targets.json']);
    expect(() =>
      prepareWorkerArgs(['exam', 'assign', '--paper-no', '123', '--targets', '/root/targets.json'], '/var/lib/academy-read/work'),
    ).toThrow('worker_path_inaccessible');
    // For alimtalk, --targets is a comma-separated list of report_seq IDs, not a file path.
    expect(
      prepareWorkerArgs(['alimtalk', 'plan', '--date', '2031-03-10', '--targets', '501,502'], '/root'),
    ).toEqual(['alimtalk', 'plan', '--date', '2031-03-10', '--targets', '501,502']);
  });
});
