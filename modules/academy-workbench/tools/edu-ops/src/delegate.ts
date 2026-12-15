import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  OWNER_UID,
  runIsolatedWorker,
  type SpawnSyncLike,
  type WorkerSecretEnv,
} from './runner.ts';
import { formatCliOutput } from './format.ts';
import { validateItemTextInput } from './item-text.ts';
import { EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError, type CliResult } from './types.ts';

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
/** `item-bank text` sends no LMS request, so it never holds the LMS account lock; its own lock serializes it. */
export const ITEM_TEXT_LOCK_PATH = '/var/lib/academy-read/item-text.lock' as const;

/**
 * Commands root runs itself; everything else runs in the worker. `print` sends no LMS request (the PC and printer only, with
 * the pc-executor key root holds); `lesson apply` runs its LMS part in the worker itself (`lesson apply-lms`) and renders as root.
 */
const ROOT_LOCAL_COMMANDS: ReadonlySet<string> = new Set(['help', 'pdf', 'print']);
/** Non-secret principal overrides forwarded to the worker when the caller sets them. */
const FORWARDED_ENV = ['EDU_OPS_TEACHER_KEY', 'EDU_OPS_COLLEGE_KEY', 'EDU_OPS_TEACHER_LABEL'] as const;

/**
 * Delegate by default: as root every command runs in the worker except help/version and `pdf`
 * (its own credential-free uid 10000 path, R9). Unknown commands and aliases (`item`) are
 * delegated too, so no alias can reach the LMS as root.
 */
export function shouldDelegateToWorker(argv: readonly string[], euid: number | null): boolean {
  if (euid !== 0 || argv.length === 0) return false;
  if (argv.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-V')) return false;
  const cmd = argv[0]!;
  if (cmd === 'lesson' && argv[1] === 'apply') return false;
  // dailyrecord check reads a local file and sends no LMS request (specs/edu-ops/dailyrecord-g3.md R2).
  if (cmd === 'dailyrecord' && argv[1] === 'check') return false;
  return !ROOT_LOCAL_COMMANDS.has(cmd);
}

/** Flags whose value is a file path the worker (uid 10000, cwd = release dir) reads or writes. */
const PATH_FLAGS: ReadonlySet<string> = new Set([
  'plan', 'draft', 'blueprint', 'ops', 'out', 'out-json', 'plan-out', 'report-input', 'clg-from-html', 'input', 'output', 'output-path',
  'answer-output', 'reprint-dir', 'store-dir', 'session-cache', 'candidates', 'wrong-history', 'teacher-notes', 'pat-list',
]);
export const WORKER_FILES_DIR = '/var/lib/academy-read/edu-ops/files' as const;

/**
 * Makes path flag values absolute against the caller's directory (the worker runs in its release
 * directory) and refuses, before any lock or LMS call, paths under /root that uid 10000 cannot reach.
 */
export function prepareWorkerArgs(argv: readonly string[], callerCwd: string): string[] {
  const out: string[] = [];
  // `exam assign --targets <file>` takes a JSON file path, whereas `alimtalk --targets <csv>` takes report_seq IDs.
  const isExamAssign = argv[0] === 'exam' && argv[1] === 'assign';
  const isPathFlag = (name: string): boolean => PATH_FLAGS.has(name) || (isExamAssign && name === 'targets');
  const fix = (value: string): string => {
    const abs = isAbsolute(value) ? resolve(value) : resolve(callerCwd, value);
    if (abs === '/root' || abs.startsWith('/root/')) {
      throw new EduOpsError(
        EXIT_REFUSED,
        'invalid_input',
        'worker_path_inaccessible',
        ['worker_args'],
        `The uid 10000 worker cannot read or write under /root; use ${WORKER_FILES_DIR} (files there must be owned by uid 10000).`,
      );
    }
    return abs;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq > 2 && isPathFlag(arg.slice(2, eq))) {
      out.push(arg.slice(0, eq + 1) + fix(arg.slice(eq + 1)));
    } else if (arg.startsWith('--') && isPathFlag(arg.slice(2)) && i + 1 < argv.length) {
      out.push(arg, fix(argv[i + 1]!));
      i++;
    } else {
      out.push(arg);
    }
  }
  return out;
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

/** True for `item-bank text`: it reads public card images and a vision model, never the LMS. */
export function isItemTextCommand(argv: readonly string[]): boolean {
  return argv[0] === 'item-bank' && argv[1] === 'text';
}

export interface VisionGrant { token: string; project: string }

/** No --store-dir: the rows hold answer keys and stay in the worker's host-local store. */
const ITEM_TEXT_VALUE_FLAGS: ReadonlySet<string> = new Set(['type', 'format', 'session-cache']);
const ITEM_TEXT_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['cache-only', 'fresh', 'json', 'no-session-cache']);

/**
 * Reads the argv of `item-bank text` as the worker will: its keys, --type and --format. It refuses a bad
 * key or type here, so a bad input never costs a token grant (the worker checks again).
 */
export function readItemTextArgs(argv: readonly string[]): { rest: string[]; format: string | undefined } {
  const keys: string[] = [];
  const rest: string[] = [];
  let type: string | undefined;
  let format: string | undefined;
  let positionalOnly = false;
  let fresh = false;
  let cacheOnlyFlag = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (positionalOnly) { keys.push(arg); rest.push(arg); continue; }
    if (arg === '--') { positionalOnly = true; rest.push(arg); continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      let value: string | undefined;
      if (ITEM_TEXT_VALUE_FLAGS.has(name)) {
        value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
        if (value === undefined || value.startsWith('--')) {
          throw new EduOpsError(EXIT_REFUSED, 'invalid_input', 'missing_flag_value', ['--' + name], 'Flag --' + name + ' requires a value.');
        }
      } else if (ITEM_TEXT_BOOLEAN_FLAGS.has(name) && eq > 0) {
        // As the worker's parser: a boolean flag takes no value.
        throw new EduOpsError(EXIT_REFUSED, 'invalid_input', 'boolean_flag_takes_no_value', ['--' + name], 'Flag --' + name + ' does not accept a value.');
      } else if (!ITEM_TEXT_BOOLEAN_FLAGS.has(name)) {
        throw new EduOpsError(EXIT_REFUSED, 'invalid_input', 'unknown_flag', [name], 'Run "edu-ops item-bank text --help".');
      }
      if (name === 'fresh') fresh = true;
      if (name === 'cache-only') cacheOnlyFlag = true;
      if (name === 'type') type = value;
      // As the worker reads it: an explicit --format decides; --json alone means json (the default).
      if (name === 'format') { format = value; continue; }
      if (name === 'json') continue;
      rest.push(arg);
      if (eq < 0 && value !== undefined) rest.push(value);
      continue;
    }
    keys.push(arg);
    rest.push(arg);
  }
  // As in the worker, a repeated value flag keeps its last value, and only that value is checked.
  if (format !== undefined && format !== 'json' && format !== 'table') {
    throw new EduOpsError(EXIT_REFUSED, 'invalid_input', 'format_invalid', ['format'], 'Use --format json or table.');
  }
  validateItemTextInput({ keys, type });
  if (fresh && cacheOnlyFlag) {
    throw new EduOpsError(EXIT_REFUSED, 'invalid_input', 'fresh_cache_only_conflict', ['fresh', 'cache-only'], 'Pass --fresh or --cache-only, not both.');
  }
  return { rest, format };
}

/** The --cache-only answer of item-bank text, when it answered every key (else null: a grant is needed). */
function itemTextWarmAnswer(stdout: string): CliResult | null {
  try {
    const parsed = JSON.parse(stdout) as CliResult & { data?: { missingKeys?: unknown } };
    if (!parsed.ok) return null;
    return Array.isArray(parsed.data?.missingKeys) && parsed.data.missingKeys.length > 0 ? null : parsed;
  } catch {
    return null;
  }
}

/**
 * The Vertex AI access token for the worker, from root's Google ADC (1 hour lifetime), and the project.
 * Values are never logged or returned to callers.
 */
/** Root-owned installs of the Google Cloud SDK, in order; the caller's PATH is never searched. */
export const GCLOUD_CANDIDATES = ['/opt/google-cloud-sdk/bin/gcloud', '/usr/lib/google-cloud-sdk/bin/gcloud', '/usr/bin/gcloud'] as const;

/**
 * The first candidate that resolves to a regular file owned by expectedUid, in a directory owned by it, neither
 * writable by group or others; else null. A gcloud another user could replace never runs as root.
 */
export function qualifyGcloud(candidates: readonly string[] = GCLOUD_CANDIDATES, expectedUid = 0): string | null {
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      const file = lstatSync(real);
      const dir = lstatSync(dirname(real));
      if (!file.isFile() || file.uid !== expectedUid || (file.mode & 0o022) !== 0) continue;
      if (!dir.isDirectory() || dir.uid !== expectedUid || (dir.mode & 0o022) !== 0) continue;
      return real;
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveVisionGrant(env: Record<string, string | undefined>): VisionGrant {
  const gcloud = qualifyGcloud();
  const run = (args: string[]) => {
    if (!gcloud) return '';
    // A fixed root environment: the caller's PATH and HOME never choose the SDK, its Python or its configuration.
    const res = spawnSync(gcloud, args, { encoding: 'utf8', timeout: 30_000, env: { PATH: '/usr/bin:/bin', HOME: '/root', CLOUDSDK_CONFIG: '/root/.config/gcloud' } });
    return res.status === 0 ? String(res.stdout).trim() : '';
  };
  const project = env.EDU_OPS_VERTEX_PROJECT?.trim() || run(['config', 'get-value', 'project']);
  const token = run(['auth', 'application-default', 'print-access-token']);
  if (!token || !project) {
    throw new EduOpsError(
      EXIT_UNAVAILABLE,
      'system_error',
      'vision_credentials_unavailable',
      ['gcloud_adc'],
      'Google ADC or the gcloud project is missing on this host; run gcloud auth application-default login as root, or pass --cache-only.',
    );
  }
  return { token, project };
}

export interface DelegateOptions {
  entryPath?: string;
  storeDir?: string;
  credentialPaths?: OwnerCredentialPaths;
  entryOwnerUid?: number;
  /** Tests only: stop the ancestor walk here (their temp dirs sit below a sticky world-writable /tmp). */
  trustedRoot?: string;
  callerCwd?: string;
  spawner?: SpawnSyncLike;
  /** Tests only: the Vertex grant of `item-bank text` (default resolveVisionGrant). */
  visionGrant?: (env: Record<string, string | undefined>) => VisionGrant;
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
  const workerArgs = prepareWorkerArgs(argv, options.callerCwd ?? process.cwd());
  // Diagnostics and offline cache reads never need the LMS: they get no credential pair at all.
  const cacheOnly = argv.includes('--cache-only');
  const itemText = isItemTextCommand(argv);
  // A teacher resolution of dailyrecord reconcile sends no LMS request (specs/edu-ops/dailyrecord-g3.md R3): no credential goes to the worker.
  const drResolve = argv[0] === 'dailyrecord' && argv[1] === 'reconcile' && argv.some((a) => a === '--resolve' || a.startsWith('--resolve='));
  // Inspecting or HTML-seeding the branch cache sends 0 LMS requests: no credential goes to the worker.
  const studyreportBranchLocal =
    argv[0] === 'studyreport' &&
    argv[1] === 'branch' &&
    !argv.some((a) => a === '--clg-from-date' || a.startsWith('--clg-from-date='));
  const credentialFree = argv[0] === 'doctor' || argv[0] === 'status' || cacheOnly || itemText || drResolve || studyreportBranchLocal;
  const baseForwarded: Record<string, string> = { TMPDIR: WORKER_TMPDIR };
  for (const key of FORWARDED_ENV) {
    const value = env[key]?.trim();
    if (value) baseForwarded[key] = value;
  }
  const launch = (args: readonly string[], secretEnv: WorkerSecretEnv, forwarded: Record<string, string>) =>
    runIsolatedWorker(
      {
        entryPath,
        args,
        euid: 0,
        ownerUid: OWNER_UID,
        storeDir: options.storeDir ?? DEFAULT_WORKER_STORE_DIR,
        ...(itemText ? { lockPath: ITEM_TEXT_LOCK_PATH } : {}),
        extraNonSecretEnv: forwarded,
      },
      options.spawner,
      secretEnv,
    );

  // Every item-bank text call is checked here with the worker's rules before any launch.
  const itemTextArgs = itemText ? readItemTextArgs(workerArgs) : null;
  if (itemTextArgs && !cacheOnly) {
    // The model credential only, and only when the cache cannot answer. A bad key or type refuses here;
    // a warm read runs once with --cache-only (JSON, rendered here in the requested format) and no token
    // at all; a worker refusal of that read is returned as it is. The LMS pair never reaches this command.
    const { rest, format } = itemTextArgs;
    if (!argv.includes('--fresh')) {
      const local = launch(['item-bank', 'text', '--cache-only', ...rest], {}, baseForwarded);
      if (local.exitCode !== 0) return { exitCode: local.exitCode, stdout: local.stdout, stderr: local.stderr };
      const warm = itemTextWarmAnswer(local.stdout);
      if (warm) {
        return { exitCode: 0, stdout: format === 'table' ? formatCliOutput(warm, 'table') : local.stdout, stderr: local.stderr };
      }
    }
    const grant = (options.visionGrant ?? resolveVisionGrant)(env);
    const result = launch(workerArgs, { EDU_OPS_VERTEX_TOKEN: grant.token }, { ...baseForwarded, EDU_OPS_VERTEX_PROJECT: grant.project });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  const secretEnv: WorkerSecretEnv = credentialFree ? {} : resolveWorkerCredentials(env, options.credentialPaths);
  const result = launch(workerArgs, secretEnv, baseForwarded);
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
