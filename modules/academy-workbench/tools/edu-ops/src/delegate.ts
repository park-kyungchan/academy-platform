import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  OWNER_UID,
  runIsolatedWorker,
  type SpawnSyncLike,
  type WorkerSecretEnv,
} from './runner.ts';
import { EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError } from './types.ts';

/**
 * R2 wiring: a root caller never talks to the LMS itself. It reads the owner credential pair
 * from root-only files, takes the canonical account lock and re-runs the same command as
 * uid 10000 from an installed, root-owned bundle, so the worker shares the owner session cache
 * of the Academy server (same uid) and every login stays inside the account lock.
 */
export const OWNER_SECRET_ENV_PATH = '/root/.local/share/academy-owner/secret.env' as const;
export const OWNER_IDENTITY_PATH = '/root/.local/share/academy-owner/owner-identity.json' as const;
export const DEFAULT_WORKER_ENTRY = '/opt/edu-ops/current/edu-ops.mjs' as const;
export const DEFAULT_WORKER_STORE_DIR = '/var/lib/academy-read/edu-ops' as const;
export const WORKER_TMPDIR = '/opt/data/tmp' as const;

/** Commands that may reach the LMS read-only (or report on that path) and run in the worker. */
const DELEGATED_COMMANDS: ReadonlySet<string> = new Set([
  'doctor',
  'status',
  'sync',
  'student',
  'brief',
  'textbook-results',
  'textbook',
  'assessments',
  'paper',
  'items',
  'catalog',
  'prestudy',
  'dailyrecord',
  'cism',
  'attendance',
  'report',
  'item-bank',
]);

export function shouldDelegateToWorker(argv: readonly string[], euid: number | null): boolean {
  if (euid !== 0 || argv.length === 0) return false;
  if (argv.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-V')) return false;
  const cmd = argv[0]!;
  if (cmd === 'alimtalk') return true;
  if (cmd === 'exam') return argv[1] === 'save' || argv[1] === 'assign';
  return DELEGATED_COMMANDS.has(cmd);
}

export interface OwnerCredentialPaths {
  secretEnvPath?: string;
  identityPath?: string;
  /** Owner the two files must have (root on the host); tests pass their own uid. */
  expectedOwnerUid?: number;
}

function readOwnerFile(path: string, expectedOwnerUid: number): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'lms_credentials_unavailable',
      ['owner_credential_files'],
      'The owner credential files are missing; restore them from the Academy server install.',
    );
  }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== expectedOwnerUid || (st.mode & 0o077) !== 0) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'permission_block',
      'owner_credentials_unqualified',
      ['owner_credential_files'],
      'Owner credential files must be regular files owned by root with mode 0600.',
    );
  }
  return readFileSync(path, 'utf8');
}

/** Returns the credential pair for the worker; values are never logged or returned to callers. */
export function resolveWorkerCredentials(
  env: Record<string, string | undefined>,
  paths: OwnerCredentialPaths = {},
): WorkerSecretEnv {
  const envUser = env.DC_ACADEMY_HTTP_USERNAME?.trim();
  const envPass = env.DC_ACADEMY_HTTP_PASSWORD;
  if (envUser && envPass) {
    return { DC_ACADEMY_HTTP_USERNAME: envUser, DC_ACADEMY_HTTP_PASSWORD: envPass };
  }
  const owner = paths.expectedOwnerUid ?? 0;
  const secretText = readOwnerFile(paths.secretEnvPath ?? OWNER_SECRET_ENV_PATH, owner);
  const identityText = readOwnerFile(paths.identityPath ?? OWNER_IDENTITY_PATH, owner);
  let password: string | undefined;
  for (const line of secretText.split('\n')) {
    if (line.startsWith('DC_ACADEMY_HTTP_PASSWORD=')) {
      password = line.slice('DC_ACADEMY_HTTP_PASSWORD='.length).replace(/\r$/, '');
    }
  }
  let username: string | undefined;
  try {
    const parsed = JSON.parse(identityText) as Record<string, unknown>;
    username = typeof parsed.sourceUsername === 'string' ? parsed.sourceUsername.trim() : undefined;
  } catch {
    username = undefined;
  }
  if (!password || !username) {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'lms_credentials_unavailable',
      ['owner_credential_files'],
      'The owner credential files lack the username or password entry.',
    );
  }
  return { DC_ACADEMY_HTTP_USERNAME: username, DC_ACADEMY_HTTP_PASSWORD: password };
}

function assertTrustedDir(dir: string, expectedOwnerUid: number): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== expectedOwnerUid || (st.mode & 0o022) !== 0) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'permission_block',
      'worker_entry_unqualified',
      ['worker_entry'],
      'Every directory holding the worker bundle or its node_modules must be root-owned and not group/other-writable.',
    );
  }
}

/**
 * The worker bundle must be a root-owned regular file nobody else can write and uid 10000 can read;
 * every ancestor directory and the release's node_modules directory must be root-owned and not
 * group/other-writable, so nothing below root can swap the code that receives the credentials.
 */
export function qualifyWorkerEntry(path: string, expectedOwnerUid = 0, trustedRoot = '/'): string {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'worker_entry_missing',
      ['worker_entry'],
      'Install the worker bundle: modules/academy-workbench/tools/edu-ops/scripts/install-worker.sh (as root).',
    );
  }
  const st = lstatSync(real);
  if (!st.isFile() || st.uid !== expectedOwnerUid || (st.mode & 0o022) !== 0 || (st.mode & 0o004) === 0) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'permission_block',
      'worker_entry_unqualified',
      ['worker_entry'],
      'The worker bundle must be root-owned, not group/other-writable, and world-readable (0644).',
    );
  }
  let dir = dirname(real);
  for (;;) {
    assertTrustedDir(dir, expectedOwnerUid);
    if (dir === trustedRoot || dir === '/') break;
    dir = dirname(dir);
  }
  const modules = join(dirname(real), 'node_modules');
  if (existsSync(modules)) assertTrustedDir(modules, expectedOwnerUid);
  return real;
}

export interface DelegateOptions {
  entryPath?: string;
  storeDir?: string;
  credentialPaths?: OwnerCredentialPaths;
  entryOwnerUid?: number;
  /** Tests only: stop the ancestor walk here (their temp dirs sit below a sticky world-writable /tmp). */
  trustedRoot?: string;
  spawner?: SpawnSyncLike;
}

export function delegateToIsolatedWorker(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  options: DelegateOptions = {},
): { exitCode: number; stdout: string; stderr: string } {
  const entryPath = qualifyWorkerEntry(
    options.entryPath ?? DEFAULT_WORKER_ENTRY,
    options.entryOwnerUid ?? 0,
    options.trustedRoot ?? '/',
  );
  let secretEnv: WorkerSecretEnv = {};
  try {
    secretEnv = resolveWorkerCredentials(env, options.credentialPaths);
  } catch (error) {
    // Diagnostics and offline cache reads never need the LMS: they run without the credential pair.
    const credentialFree = argv[0] === 'doctor' || argv[0] === 'status' || argv.includes('--cache-only');
    if (!credentialFree) throw error;
  }
  const result = runIsolatedWorker(
    {
      entryPath,
      args: argv,
      euid: 0,
      ownerUid: OWNER_UID,
      storeDir: options.storeDir ?? DEFAULT_WORKER_STORE_DIR,
      extraNonSecretEnv: { TMPDIR: WORKER_TMPDIR },
    },
    options.spawner,
    secretEnv,
  );
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
