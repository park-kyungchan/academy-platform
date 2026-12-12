import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { AcademyCredential, AcademyPrincipal } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  EDU_OPS_VERSION,
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EduOpsError,
} from './types.ts';

export const OWNER_UID = 10000 as const;
export const OWNER_GID = 10000 as const;
export const OWNER_HOME = '/opt/data/profiles/dc-gang-a-dev' as const;
export const DEFAULT_OWNER_CONFIG_PATH = `${OWNER_HOME}/academy/owner.json` as const;
export const CANONICAL_LOCK_PATH = '/var/lib/academy-read/native-academy-account.lock' as const;
export const DEFAULT_STORE_DIR = '/var/lib/academy-read' as const;
export const DEFAULT_SESSION_CACHE_PATH =
  '/opt/data/profiles/dc-gang-a-dev/artifacts/session/lms-session.json' as const;
export const DEFAULT_LOCK_WAIT_SECONDS = 45 as const;
export const LOCK_CONFLICT_EXIT_CODE = 75 as const;
export const FLOCK_BIN = '/usr/bin/flock' as const;
export const SETPRIV_BIN = '/usr/bin/setpriv' as const;
export const BUN_BIN = '/usr/local/bin/bun' as const;
export const ONT_BIN = '/usr/local/bin/ont' as const;

export interface IsolatedLaunchOptions {
  entryPath: string;
  args: readonly string[];
  euid?: number;
  ownerUid?: number;
  ownerGid?: number;
  ownerHome?: string;
  lockPath?: string;
  lockWaitSeconds?: number;
  flockBin?: string;
  setprivBin?: string;
  bunBin?: string;
  storeDir?: string;
  sessionCachePath?: string;
  extraNonSecretEnv?: Readonly<Record<string, string>>;
}

export interface IsolatedLaunchPlan {
  command: string;
  args: string[];
  env: Record<string, string>;
  lockPath: string;
  lockWaitSeconds: number;
  targetUid: number;
  usesSetpriv: boolean;
  entryPath: string;
}

const SECRET_ENV_PATTERN =
  /(?:password|passwd|secret|token|cookie|jsessionid|private[_-]?key|api[_-]?key|archive[_-]?key)/i;

function assertSafeAbsolutePath(path: string, code: string): string {
  if (!path || !isAbsolute(path) || path.includes('\0') || resolve(path) !== path) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'invalid_input',
      code,
      ['runner'],
      `Expected normalized absolute path for ${code}.`,
    );
  }
  return path;
}

/**
 * Builds the sanctioned `flock` + `uid 10000` (`setpriv`) launch plan matching
 * the `native-endpoint-v2.py` credential isolation boundary.
 * Never copies caller secrets or arbitrary environment variables into child argv or env.
 */
export function buildIsolatedLaunchPlan(options: IsolatedLaunchOptions): IsolatedLaunchPlan {
  const euid = options.euid ?? process.getuid?.() ?? OWNER_UID;
  const ownerUid = options.ownerUid ?? OWNER_UID;
  const ownerGid = options.ownerGid ?? OWNER_GID;
  const ownerHome = assertSafeAbsolutePath(options.ownerHome ?? OWNER_HOME, 'owner_home_invalid');
  const lockPath = assertSafeAbsolutePath(options.lockPath ?? CANONICAL_LOCK_PATH, 'lock_path_invalid');
  const entryPath = assertSafeAbsolutePath(options.entryPath, 'entry_path_invalid');
  const flockBin = assertSafeAbsolutePath(options.flockBin ?? FLOCK_BIN, 'flock_bin_invalid');
  const setprivBin = assertSafeAbsolutePath(options.setprivBin ?? SETPRIV_BIN, 'setpriv_bin_invalid');
  const bunBin = assertSafeAbsolutePath(options.bunBin ?? BUN_BIN, 'bun_bin_invalid');
  const lockWaitSeconds = options.lockWaitSeconds ?? DEFAULT_LOCK_WAIT_SECONDS;

  if (!Number.isInteger(lockWaitSeconds) || lockWaitSeconds < 0 || lockWaitSeconds > 300) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'invalid_input',
      'lock_wait_invalid',
      ['runner'],
      'lockWaitSeconds must be an integer between 0 and 300.',
    );
  }

  for (const arg of options.args) {
    if (arg.includes('\0')) {
      throw new EduOpsError(
        EXIT_REFUSED,
        'invalid_input',
        'worker_arg_invalid',
        ['runner'],
        'Worker arguments must not contain NUL bytes.',
      );
    }
  }

  if (euid !== 0 && euid !== ownerUid) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'permission_block',
      'uid_isolation_refused',
      ['runner', 'setpriv'],
      `LMS workers must run as root (dropping to uid ${ownerUid}) or already as uid ${ownerUid}.`,
    );
  }

  const env: Record<string, string> = {
    HOME: ownerHome,
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    EDU_OPS_ISOLATED_WORKER: '1',
  };
  if (options.storeDir) {
    env.EDU_OPS_STORE_DIR = assertSafeAbsolutePath(options.storeDir, 'store_dir_invalid');
  }
  if (options.sessionCachePath) {
    env.EDU_OPS_SESSION_CACHE = assertSafeAbsolutePath(
      options.sessionCachePath,
      'session_cache_path_invalid',
    );
  }
  if (options.extraNonSecretEnv) {
    for (const [key, value] of Object.entries(options.extraNonSecretEnv)) {
      if (SECRET_ENV_PATTERN.test(key)) {
        throw new EduOpsError(
          EXIT_REFUSED,
          'permission_block',
          'secret_env_passthrough_forbidden',
          ['runner'],
          'Secrets must never be passed through launcher extraNonSecretEnv.',
        );
      }
      env[key] = value;
    }
  }

  const lockArgs = [
    '--wait',
    String(lockWaitSeconds),
    '--conflict-exit-code',
    String(LOCK_CONFLICT_EXIT_CODE),
    lockPath,
  ];
  const bunCmd = [bunBin, '--no-env-file', entryPath, ...options.args];
  const usesSetpriv = euid === 0;
  const workerArgs = usesSetpriv
    ? [
        ...lockArgs,
        setprivBin,
        `--reuid=${ownerUid}`,
        `--regid=${ownerGid}`,
        '--clear-groups',
        ...bunCmd,
      ]
    : [...lockArgs, ...bunCmd];

  return {
    command: flockBin,
    args: workerArgs,
    env,
    lockPath,
    lockWaitSeconds,
    targetUid: ownerUid,
    usesSetpriv,
    entryPath,
  };
}

export type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: { env: Record<string, string>; encoding: 'utf8'; maxBuffer: number; cwd?: string },
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>;

export interface IsolatedRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  plan: IsolatedLaunchPlan;
}

/**
 * Executes an LMS worker under the canonical account lock and uid 10000 boundary.
 * Maps flock exit code 75 to structured `owner_account_busy` (exit 3) with 0 LMS calls.
 */
/** The LMS credential pair, and the short-lived Vertex AI access token of `item-bank text` (item-text.ts). */
export const WORKER_SECRET_ENV_KEYS = ['DC_ACADEMY_HTTP_USERNAME', 'DC_ACADEMY_HTTP_PASSWORD', 'EDU_OPS_VERTEX_TOKEN'] as const;
export type WorkerSecretEnv = Partial<Record<(typeof WORKER_SECRET_ENV_KEYS)[number], string>>;

export function runIsolatedWorker(
  options: IsolatedLaunchOptions,
  spawner: SpawnSyncLike = (cmd, args, opts) =>
    spawnSync(cmd, args, { env: opts.env, encoding: opts.encoding, maxBuffer: opts.maxBuffer, cwd: opts.cwd }),
  secretEnv: WorkerSecretEnv = {},
): IsolatedRunResult {
  const plan = buildIsolatedLaunchPlan(options);
  for (const key of Object.keys(secretEnv)) {
    if (!(WORKER_SECRET_ENV_KEYS as readonly string[]).includes(key)) {
      throw new EduOpsError(
        EXIT_REFUSED,
        'permission_block',
        'secret_env_key_forbidden',
        ['runner'],
        'Only the LMS credential pair and the Vertex token may be handed to the isolated worker.',
      );
    }
  }
  // Secrets join the child environment only at spawn time; the returned plan never holds them.
  const res = spawner(plan.command, plan.args, {
    env: { ...plan.env, ...secretEnv },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    // Never the caller's directory: bun reads bunfig.toml (preload) from the working directory.
    cwd: dirname(plan.entryPath),
  });

  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOBUFS') {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'worker_output_too_large',
      ['runner'],
      'The worker output passed 16 MiB and the worker was stopped; for a write command, read back its effect before any retry.',
    );
  }
  if (res.error) {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'worker_spawn_failed',
      ['flock', 'setpriv'],
      'Ensure /usr/bin/flock, /usr/bin/setpriv, and /usr/local/bin/bun are installed.',
    );
  }
  if (res.status === LOCK_CONFLICT_EXIT_CODE) {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'owner_account_busy',
      [plan.lockPath],
      'Canonical account lock timed out after waiting; retry once the active LMS worker finishes.',
    );
  }
  return {
    exitCode: res.status ?? EXIT_UNAVAILABLE,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    plan,
  };
}

/**
 * Reads LMS credentials strictly from the worker environment and immediately scrubs
 * `DC_ACADEMY_HTTP_PASSWORD` from `process.env` so it cannot leak to subprocesses or dumps.
 */
export function consumeCredentialFromEnv(
  env: Record<string, string | undefined> = process.env,
): AcademyCredential | null {
  const username = env.DC_ACADEMY_HTTP_USERNAME?.trim();
  const password = env.DC_ACADEMY_HTTP_PASSWORD;
  if (Object.prototype.hasOwnProperty.call(env, 'DC_ACADEMY_HTTP_PASSWORD')) {
    delete env.DC_ACADEMY_HTTP_PASSWORD;
  }
  if (!username || !password) return null;
  return { username, password };
}

/**
 * Loads non-secret principal metadata (teacherKey, teacherLabel, collegeKey) from env or owner config.
 */
export function loadPrincipalFromEnv(
  env: Record<string, string | undefined> = process.env,
): AcademyPrincipal | null {
  const teacherKey = env.EDU_OPS_TEACHER_KEY?.trim() || env.DC_ACADEMY_TEACHER_KEY?.trim();
  const collegeKey = env.EDU_OPS_COLLEGE_KEY?.trim() || env.DC_ACADEMY_COLLEGE_KEY?.trim();
  const teacherLabel =
    env.EDU_OPS_TEACHER_LABEL?.trim() || env.DC_ACADEMY_TEACHER_LABEL?.trim() || 'teacher';
  if (teacherKey && collegeKey) {
    return { teacherKey, collegeKey, teacherLabel };
  }
  const explicitOwnerConfig = env.EDU_OPS_OWNER_CONFIG;
  const ownerConfigPath =
    explicitOwnerConfig !== undefined
      ? explicitOwnerConfig.trim()
      : env === process.env
        ? DEFAULT_OWNER_CONFIG_PATH
        : '';
  if (ownerConfigPath && existsSync(ownerConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(ownerConfigPath, 'utf8')) as Record<string, unknown>;
      const tk = String(parsed.teacherSourceKey ?? parsed.teacherKey ?? '');
      const ck = String(parsed.collegeSourceKey ?? parsed.collegeKey ?? '');
      const tl = String(parsed.teacherLabel ?? 'teacher');
      if (tk && ck) return { teacherKey: tk, collegeKey: ck, teacherLabel: tl };
    } catch {
      return null;
    }
  }
  return null;
}

export interface RuntimeHealthReport {
  version: typeof EDU_OPS_VERSION;
  uid: number | null;
  gid: number | null;
  /** Booleans only: never the values. A live read needs both credentials or an owner-matching session cache. */
  credentials: {
    isolatedWorker: boolean;
    usernamePresent: boolean;
    passwordPresent: boolean;
    sessionCacheOwnerMatches: boolean;
  };
  isolation: {
    ownerUid: number;
    canonicalLockPath: string;
    lockExists: boolean;
    lockWritable: boolean;
    flockAvailable: boolean;
    setprivAvailable: boolean;
    ontAvailable: boolean;
  };
  sessionCache: {
    path: string;
    exists: boolean;
    modeOctal: string | null;
    uid: number | null;
    sizeBytes: number | null;
    strictMode0600: boolean;
  };
  store: {
    storeDir: string;
    sqlitePath: string;
    spoolDir: string;
    storeDirExists: boolean;
    sqliteExists: boolean;
    spoolDirExists: boolean;
  };
}

function isExecutable(binPath: string): boolean {
  try {
    accessSync(binPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function inspectRuntimeHealth(options: {
  storeDir: string;
  sqlitePath: string;
  spoolDir: string;
  lockPath?: string;
  sessionCachePath?: string;
  env?: Record<string, string | undefined>;
}): RuntimeHealthReport {
  const healthEnv = options.env ?? process.env;
  const lockPath = options.lockPath ?? CANONICAL_LOCK_PATH;
  const sessionPath = options.sessionCachePath ?? DEFAULT_SESSION_CACHE_PATH;

  let lockExists = false;
  let lockWritable = false;
  try {
    lstatSync(lockPath);
    lockExists = true;
    accessSync(lockPath, constants.R_OK | constants.W_OK);
    lockWritable = true;
  } catch {
    // lock absent or not writable by current uid
  }

  let sessionExists = false;
  let sessionMode: string | null = null;
  let sessionUid: number | null = null;
  let sessionSize: number | null = null;
  let strictMode0600 = false;
  try {
    const st = lstatSync(sessionPath);
    if (st.isFile() && !st.isSymbolicLink()) {
      sessionExists = true;
      const modeBits = st.mode & 0o777;
      sessionMode = '0' + modeBits.toString(8);
      sessionUid = st.uid;
      sessionSize = st.size;
      strictMode0600 = modeBits === 0o600 && st.nlink === 1;
    }
  } catch {
    // session file absent or inaccessible
  }

  const currentUid = process.getuid?.() ?? null;
  return {
    version: EDU_OPS_VERSION,
    uid: currentUid,
    credentials: {
      isolatedWorker: healthEnv.EDU_OPS_ISOLATED_WORKER === '1',
      usernamePresent: Boolean(healthEnv.DC_ACADEMY_HTTP_USERNAME?.trim()),
      passwordPresent: Boolean(healthEnv.DC_ACADEMY_HTTP_PASSWORD),
      sessionCacheOwnerMatches: sessionUid !== null && sessionUid === currentUid,
    },
    gid: process.getgid?.() ?? null,
    isolation: {
      ownerUid: OWNER_UID,
      canonicalLockPath: lockPath,
      lockExists,
      lockWritable,
      flockAvailable: isExecutable(FLOCK_BIN),
      setprivAvailable: isExecutable(SETPRIV_BIN),
      ontAvailable: isExecutable(ONT_BIN),
    },
    sessionCache: {
      path: sessionPath,
      exists: sessionExists,
      modeOctal: sessionMode,
      uid: sessionUid,
      sizeBytes: sessionSize,
      strictMode0600,
    },
    store: {
      storeDir: options.storeDir,
      sqlitePath: options.sqlitePath,
      spoolDir: options.spoolDir,
      storeDirExists: existsSync(options.storeDir),
      sqliteExists: existsSync(options.sqlitePath),
      spoolDirExists: existsSync(options.spoolDir),
    },
  };
}
