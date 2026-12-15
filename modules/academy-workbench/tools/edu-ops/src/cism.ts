import { dlopen, FFIType } from 'bun:ffi';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  AcademyHttpClient,
  executeWithOwnerSession,
  runInRequestMode,
  type SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CISM_NARRATIVES,
  CISM_PATH,
  cismDate,
  cismHash,
  cismWriteParameters,
  type CismField,
  type CismReport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol.ts';
import { canonicalJson, sha256Hex } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import { NATIVE_OWNER_ARTIFACTS_ROOT } from './dailyrecord-journal.ts';
import { writeNewFile } from './lesson.ts';
import { createGuardedReadTransport, type ReaderRuntime } from './readers.ts';
import {
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EduOpsError,
  executeInStrictReadMode,
  refuse,
} from './types.ts';

/**
 * Gated CISM weekly write (`edu-ops cism plan|save|reconcile`, specs/edu-ops/cism-weekly.md):
 * - Replaces retired `academy_cism_weekly_review` + `academy_cism_weekly_save` with the unified
 *   `edu-ops` gate: dry-run `plan` (0 writes, emits `planSha256` bound to 15m `expiresAt`), single-use
 *   `save --plan <f> --approve <planSha256>` (fresh write session, durable pre-POST dispatch record,
 *   1 POST per field, 0 automatic retries, live readback, raw HTTP ack capture), and read-only `reconcile`.
 * - Honours the legacy owner-private store (`/opt/data/profiles/dc-gang-a-dev/artifacts/cism-weekly`)
 *   and its exact filename convention (`<key>.dispatch.json` and `<key>.<digest>.dispatch.json` +
 *   `.persisted.json` + `http-ack/`), so any unsettled dispatch left by the retired MCP server blocks
 *   overlapping writes until readback settles it.
 */

export const CISM_PLAN_SCHEMA = 'edu-ops.cism-plan/1' as const;
export const CISM_APPROVAL_SCHEMA = 'edu-ops.cism-approval/1' as const;
export const CISM_PLAN_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_CISM_STORE_ROOT = NATIVE_OWNER_ARTIFACTS_ROOT + 'cism-weekly';

export const CISM_AUTHORING_POLICY = {
  audience: 'deputy_director',
  style: 'mixed_by_field_concise_factual_bullets_and_polite_explanatory_prose',
  basis: 'same_week_dailyrecord_and_student_records',
  unknowns: 'do_not_infer_numeric_scores_class_atmosphere_absence_or_completion',
  pdfGeneration: 'user_action_only',
} as const;

const SHA256_RE = /^[a-f0-9]{64}$/;
const NARRATIVE_SET = new Set<string>(CISM_NARRATIVES);
const MAX_STORE_FILE_BYTES = 1_000_000;

export type CismEditMode = 'fill_empty' | 'complete_existing_narrative';

export interface CismChangeInput {
  fieldRef?: string;
  fieldName?: string;
  before?: string;
  after: string;
  edit?: CismEditMode;
  evidenceRefs: string[];
}

export interface CismPlanInput {
  requestRef?: string;
  instruction: string;
  changes: CismChangeInput[];
}

export interface CismPlannedChange {
  fieldRef: string;
  kind: CismField['kind'];
  fieldName: string;
  label: string;
  studentName: string | null;
  groupName: string | null;
  before: string;
  after: string;
  edit: CismEditMode;
  evidenceRefs: string[];
  postedParameters: {
    path: string;
    reqCmd: string;
    params: Record<string, string>;
  };
}

export interface CismWritePlan {
  schema: typeof CISM_PLAN_SCHEMA;
  createdAt: string;
  expiresAt: string;
  date: string;
  periodStart: string;
  periodEnd: string;
  weekLabel: string;
  teacherKey: string;
  wireSha256: string;
  reportSha256: string;
  requestRef: string;
  instruction: string;
  changes: CismPlannedChange[];
  authoringPolicy: typeof CISM_AUTHORING_POLICY;
  planSha256: string;
  approve: string;
}

export interface CismRawAck {
  contentType: string;
  raw: Uint8Array;
  sha256: string;
}

export interface CismBackend {
  readCismReport(date: string): Promise<CismReport>;
  applyCismField(
    input: {
      date: string;
      fieldRef: string;
      before: string;
      after: string;
      wireSha256: string;
      completeExistingNarrative?: boolean;
    },
    authorize: () => Promise<boolean>,
    recordAcknowledgement?: (value: CismRawAck) => Promise<void>,
  ): Promise<{ status: 'persisted'; fieldRef: string; report: CismReport }>;
}

export interface CismCommandOptions {
  storeRoot?: string;
  backend?: CismBackend;
  now?: () => number;
}

interface CismApprovalRecord {
  schema: typeof CISM_APPROVAL_SCHEMA;
  planSha256: string;
  date: string;
  periodStart: string;
  teacherKey: string;
  consumedAt: string;
  status: 'started' | 'persisted' | 'unverified' | 'reconciled';
  answer?: Record<string, unknown>;
}

interface CismDispatchRecord {
  fieldRef: string;
  after: string;
  before: string;
  requestRef?: string;
  reviewDigest?: string;
  planSha256?: string;
  recordedAt: string;
}

const SAFE_CISM_INVALID = new Set([
  'cism_date_rejected',
  'cism_input_invalid',
  'cism_plan_invalid',
  'cism_duplicate_field',
  'cism_fields_unqualified',
  'cism_value_rejected',
  'cism_stale_before',
  'cism_existing_value_preserved',
  'cism_report_drift',
  'cism_wire_drift',
  'cism_request_rebound',
  'cism_abandon_target_invalid',
]);

const SAFE_CISM_PERMISSION = new Set([
  'user_approval_required',
  'approval_plan_mismatch',
  'approval_expired',
  'approval_already_used',
  'prior_teacher_scope_forbidden',
  'cism_uncertain_dispatch',
  'cism_store_unqualified',
  'cism_review_required',
]);

const SAFE_CISM_UNAVAILABLE = new Set([
  'cism_document_rejected',
  'cism_scope_conflict',
  'cism_period_conflict',
  'cism_ack_unqualified',
  'cism_ack_rejected',
  'cism_readback_mismatch',
  'cism_source_port_unavailable',
  'authentication_required',
  'cism_save_busy',
]);

function mapCismError(error: unknown, checked: readonly string[]): never {
  if (error instanceof EduOpsError) throw error;
  const code = error instanceof Error ? error.message : 'cism_source_failed';
  if (SAFE_CISM_INVALID.has(code)) {
    refuse('invalid_input', code, checked, cismNextAction(code));
  }
  if (SAFE_CISM_PERMISSION.has(code)) {
    refuse('permission_block', code, checked, cismNextAction(code));
  }
  if (SAFE_CISM_UNAVAILABLE.has(code)) {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', code, checked, cismNextAction(code));
  }
  throw new EduOpsError(
    EXIT_UNAVAILABLE,
    'system_error',
    'cism_source_failed',
    checked,
    'Read CISM state first (edu-ops cism get --date <d> --fresh) and diagnose before retrying.',
  );
}

function cismNextAction(code: string): string {
  switch (code) {
    case 'cism_uncertain_dispatch':
      return 'An earlier CISM write on this weekly field is not settled; run edu-ops cism reconcile --date <d> (read-only) and verify in the LMS before any new plan.';
    case 'cism_report_drift':
    case 'cism_stale_before':
      return 'The live CISM report changed since the plan; run edu-ops cism plan again and request fresh teacher approval.';
    case 'cism_existing_value_preserved':
      return 'The target field already holds content; only empty fields, unset class_mode (0), or narratives with edit="complete_existing_narrative" may be updated.';
    case 'cism_wire_drift':
      return 'The LMS CISM page wire handlers drifted from the pinned hash; stop and inspect before writing.';
    case 'cism_store_unqualified':
      return 'The CISM store directory or file failed ownership/permission checks (requires 0700 dir, 0600 files owned by the worker uid).';
    case 'user_approval_required':
      return 'Pass --approve <planSha256> as printed by edu-ops cism plan after teacher approval.';
    case 'approval_plan_mismatch':
      return 'The approval digest does not match the plan file; plan again and ask the teacher again.';
    case 'approval_expired':
      return 'The CISM plan expired after 15 minutes; run edu-ops cism plan again and ask the teacher again.';
    case 'approval_already_used':
      return 'This CISM approval was already consumed by an unsettled run; run edu-ops cism reconcile --plan <file> (read-only) and never replay it.';
    case 'prior_teacher_scope_forbidden':
      return 'CISM writes are restricted to the signed-in teacher principal.';
    case 'cism_request_rebound':
      return 'This requestRef was already used for another instruction or an earlier dispatch on the same field; plan again with a new requestRef (each teacher request gets its own).';
    case 'cism_save_busy':
      return 'Another cism save is running on this store; wait for it to finish, then read the week (edu-ops cism get --date <d> --fresh) before planning again.';
    case 'cism_abandon_target_invalid':
      return 'Abandon only an uncertain dispatch listed by edu-ops cism reconcile, with the abandonSha256 it printed, after the teacher checked the LMS page.';
    default:
      return 'Check the input and live CISM state (edu-ops cism get --date <d> --fresh) before trying again.';
  }
}

// ---- secure owner store helpers (compatible with legacy cism-weekly store) ---------------------------

function assertQualifiedDir(root: string): void {
  if (!root || !isAbsolute(root) || resolve(root) !== root || root.includes('\0')) {
    throw new Error('cism_store_unqualified');
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(root) !== resolve(root) || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) {
    throw new Error('cism_store_unqualified');
  }
}

function readSafeJson<T>(path: string): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.size > MAX_STORE_FILE_BYTES || (s.mode & 0o077) !== 0 || s.uid !== process.getuid?.()) {
      throw new Error('cism_store_unqualified');
    }
    return JSON.parse(readFileSync(fd, 'utf8')) as T;
  } catch (error) {
    if (error instanceof Error && error.message === 'cism_store_unqualified') throw error;
    throw new Error('cism_store_unqualified');
  } finally {
    closeSync(fd);
  }
}

function exclusiveWriteJson(path: string, value: unknown): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirFd = openSync(dirname(path), constants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return true;
}

function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  writeNewFile(tmp, JSON.stringify(value) + '\n');
  renameSync(tmp, path);
}

function recordHttpAck(storeRoot: string, date: string, fieldRef: string, value: CismRawAck): void {
  const ackRoot = join(storeRoot, 'http-ack');
  assertQualifiedDir(ackRoot);
  const path = resolve(ackRoot, `${date}-${fieldRef}-${randomUUID()}.json`);
  exclusiveWriteJson(path, {
    date,
    fieldRef,
    contentType: value.contentType,
    sha256: value.sha256,
    rawBodyBase64: Buffer.from(value.raw).toString('base64'),
  });
}

function fieldExecutionFiles(storeRoot: string, teacherKey: string, periodStart: string, fieldRef: string) {
  const key = cismHash([teacherKey, periodStart, fieldRef]);
  const pattern = new RegExp(`^${key}\\.[a-f0-9]{64}\\.dispatch\\.json$`);
  const names = readdirSync(storeRoot).filter((name) => name === `${key}.dispatch.json` || pattern.test(name));
  return names.sort().map((name) => ({
    name,
    record: readSafeJson<CismDispatchRecord>(resolve(storeRoot, name)),
    donePath: resolve(storeRoot, name.replace(/\.dispatch\.json$/, '.persisted.json')),
  }));
}

function settleExecution(
  report: CismReport,
  field: CismField,
  execution: { record: CismDispatchRecord; donePath: string },
): boolean {
  const abandoned = readAbandonReceipt(execution);
  if (abandoned) return true;
  let receipt: { fieldRef?: unknown; after?: unknown } | null = null;
  try {
    receipt = readSafeJson<{ fieldRef?: unknown; after?: unknown }>(execution.donePath);
  } catch (error) {
    // Missing receipt is expected for unsettled dispatches; any other failure (tampered/insecure) fails closed.
    let exists = true;
    try {
      lstatSync(execution.donePath);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') exists = false;
    }
    if (exists) throw error;
  }
  if (receipt) {
    if (receipt.fieldRef !== field.fieldRef || receipt.after !== execution.record.after) {
      throw new Error('cism_store_unqualified');
    }
    return true;
  }
  if (field.value !== execution.record.after) return false;
  exclusiveWriteJson(execution.donePath, {
    fieldRef: field.fieldRef,
    after: execution.record.after,
    observedAt: report.observedAt,
  });
  return true;
}

/** `<dispatch>.abandoned.json`: the teacher's approved closing of an uncertain dispatch (`cism reconcile --abandon`). */
function abandonPathOf(donePath: string): string {
  return donePath.replace(/\.persisted\.json$/, '.abandoned.json');
}

function readAbandonReceipt(execution: { record: CismDispatchRecord; donePath: string }): { abandonedAt: string } | null {
  const path = abandonPathOf(execution.donePath);
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('cism_store_unqualified');
  }
  const receipt = readSafeJson<{ fieldRef?: unknown; after?: unknown; abandonedAt?: unknown }>(path);
  if (receipt.fieldRef !== execution.record.fieldRef || receipt.after !== execution.record.after || typeof receipt.abandonedAt !== 'string') {
    throw new Error('cism_store_unqualified');
  }
  return { abandonedAt: receipt.abandonedAt };
}

/** The digest the teacher approves to close one uncertain dispatch: binds the dispatch file, its record and the live value. */
export function cismAbandonSha256(dispatchFile: string, record: CismDispatchRecord, liveValue: string, periodStart: string): string {
  return sha256Hex(JSON.stringify({ schema: 'edu-ops.cism-abandon/1', dispatchFile, record, liveValue, periodStart }));
}

/**
 * One cism save at a time per store: a kernel advisory lock (flock(2), LOCK_EX | LOCK_NB) on `.save.lock`, a file that is
 * never unlinked. The kernel releases it when the holder's file description closes or its process dies, so no pid is judged
 * and no stale lock can remain; a held lock refuses `cism_save_busy` before the approval is claimed. The root front already
 * serialises through the account lock; this also covers a run started directly as the worker uid (PR #313 review N4; the
 * same pattern as the retired DailyRecordWorkflowStore.withLock).
 */
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
let libcFlock: ((fd: number, operation: number) => number) | null = null;
function kernelFlock(): (fd: number, operation: number) => number {
  if (!libcFlock) {
    const lib = dlopen('libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    libcFlock = lib.symbols.flock as unknown as (fd: number, operation: number) => number;
  }
  return libcFlock;
}

function acquireCismSaveLock(storeRoot: string): () => void {
  const fd = openSync(join(storeRoot, '.save.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) {
      throw new Error('cism_store_unqualified');
    }
    if (kernelFlock()(fd, LOCK_EX | LOCK_NB) !== 0) throw new Error('cism_save_busy');
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => {
    try {
      kernelFlock()(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  };
}

// ---- plan digest & validation -----------------------------------------------------------------------

export function computeCismPlanSha256(plan: Omit<CismWritePlan, 'planSha256' | 'approve'>): string {
  return sha256Hex(
    canonicalJson({
      schema: plan.schema,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      date: plan.date,
      periodStart: plan.periodStart,
      teacherKey: plan.teacherKey,
      wireSha256: plan.wireSha256,
      reportSha256: plan.reportSha256,
      requestRef: plan.requestRef,
      instruction: plan.instruction,
      changes: plan.changes.map((c) => ({
        fieldRef: c.fieldRef,
        fieldName: c.fieldName,
        before: c.before,
        after: c.after,
        edit: c.edit,
        evidenceRefs: c.evidenceRefs,
      })),
    }),
  );
}

export function parseCismInputJson(raw: unknown): CismPlanInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('cism_input_invalid');
  }
  const obj = raw as Record<string, unknown>;
  const instruction = typeof obj.instruction === 'string' ? obj.instruction.trim() : '';
  if (!instruction || instruction.length > 8000) {
    throw new Error('cism_input_invalid');
  }
  const requestRef = obj.requestRef === undefined ? undefined : typeof obj.requestRef === 'string' ? obj.requestRef.trim() : '';
  if (requestRef !== undefined && (!requestRef || requestRef.length > 200)) {
    throw new Error('cism_input_invalid');
  }
  if (!Array.isArray(obj.changes) || obj.changes.length < 1 || obj.changes.length > 80) {
    throw new Error('cism_input_invalid');
  }
  const changes: CismChangeInput[] = obj.changes.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('cism_input_invalid');
    const c = entry as Record<string, unknown>;
    const fieldRef = c.fieldRef === undefined ? undefined : typeof c.fieldRef === 'string' ? c.fieldRef.trim() : '';
    const fieldName = c.fieldName === undefined ? undefined : typeof c.fieldName === 'string' ? c.fieldName.trim() : '';
    if (fieldRef !== undefined && !SHA256_RE.test(fieldRef)) throw new Error('cism_input_invalid');
    if (fieldRef === undefined && (!fieldName || !NARRATIVE_SET.has(fieldName))) throw new Error('cism_input_invalid');
    if (typeof c.after !== 'string' || !c.after.trim() || c.after.length > 6000) throw new Error('cism_value_rejected');
    if (c.before !== undefined && (typeof c.before !== 'string' || c.before.length > 6000)) throw new Error('cism_input_invalid');
    const edit = c.edit === undefined ? 'fill_empty' : c.edit;
    if (edit !== 'fill_empty' && edit !== 'complete_existing_narrative') throw new Error('cism_input_invalid');
    if (
      !Array.isArray(c.evidenceRefs) ||
      c.evidenceRefs.length < 1 ||
      c.evidenceRefs.length > 30 ||
      !c.evidenceRefs.every((e) => typeof e === 'string' && e.trim().length > 0 && e.length <= 400)
    ) {
      throw new Error('cism_input_invalid');
    }
    return {
      ...(fieldRef !== undefined ? { fieldRef } : {}),
      ...(fieldName !== undefined ? { fieldName } : {}),
      ...(c.before !== undefined ? { before: c.before } : {}),
      after: c.after.trim(),
      edit,
      evidenceRefs: (c.evidenceRefs as string[]).map((e) => e.trim()),
    };
  });
  return { ...(requestRef !== undefined ? { requestRef } : {}), instruction, changes };
}

export function loadCismPlan(path: string): CismWritePlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return refuse('invalid_input', 'cism_plan_invalid', [path], 'The CISM plan file cannot be read as JSON.');
  }
  const p = parsed as Partial<CismWritePlan> | null;
  if (
    !p ||
    p.schema !== CISM_PLAN_SCHEMA ||
    typeof p.date !== 'string' ||
    typeof p.periodStart !== 'string' ||
    typeof p.teacherKey !== 'string' ||
    !SHA256_RE.test(String(p.wireSha256 ?? '')) ||
    !SHA256_RE.test(String(p.reportSha256 ?? '')) ||
    !SHA256_RE.test(String(p.planSha256 ?? '')) ||
    typeof p.createdAt !== 'string' ||
    typeof p.expiresAt !== 'string' ||
    typeof p.instruction !== 'string' ||
    !p.instruction.trim() ||
    typeof p.requestRef !== 'string' ||
    !p.requestRef.trim() ||
    !Array.isArray(p.changes) ||
    p.changes.length < 1 ||
    p.changes.length > 80
  ) {
    return refuse('invalid_input', 'cism_plan_invalid', [path], 'Not a valid edu-ops CISM plan (edu-ops.cism-plan/1).');
  }
  for (const c of p.changes) {
    if (
      !c ||
      !SHA256_RE.test(String(c.fieldRef ?? '')) ||
      typeof c.before !== 'string' ||
      typeof c.after !== 'string' ||
      !c.after.trim() ||
      (c.edit !== 'fill_empty' && c.edit !== 'complete_existing_narrative') ||
      !Array.isArray(c.evidenceRefs) ||
      c.evidenceRefs.length < 1
    ) {
      return refuse('invalid_input', 'cism_plan_invalid', [path], 'A change entry in the CISM plan is malformed.');
    }
  }
  return p as CismWritePlan;
}

export function verifyCismPlanApproval(plan: CismWritePlan, approve: string, teacherKey: string, nowMs: number): void {
  if (!SHA256_RE.test(approve)) {
    refuse('permission_block', 'user_approval_required', ['--approve'], cismNextAction('user_approval_required'));
  }
  const recomputed = computeCismPlanSha256(plan);
  if (recomputed !== plan.planSha256 || approve !== recomputed) {
    refuse('permission_block', 'approval_plan_mismatch', ['--approve', '--plan'], cismNextAction('approval_plan_mismatch'));
  }
  if (!(nowMs <= Date.parse(plan.expiresAt))) {
    refuse('permission_block', 'approval_expired', ['--plan'], cismNextAction('approval_expired'));
  }
  if (plan.teacherKey !== teacherKey) {
    refuse('permission_block', 'prior_teacher_scope_forbidden', ['teacherKey'], cismNextAction('prior_teacher_scope_forbidden'));
  }
}

// ---- LMS backend opener -----------------------------------------------------------------------------

async function withCismBackend<T>(
  rt: ReaderRuntime,
  mode: 'read' | 'write',
  opts: CismCommandOptions,
  fn: (backend: CismBackend) => Promise<T>,
): Promise<T> {
  if (opts.backend) {
    return mode === 'read' ? executeInStrictReadMode(() => fn(opts.backend!)) : fn(opts.backend);
  }
  const base: SourceTransport = rt.transport ?? fetch;
  if (mode === 'read') {
    const guarded = createGuardedReadTransport(base);
    return executeInStrictReadMode(() =>
      executeWithOwnerSession({
        mode: 'read',
        principal: rt.principal,
        credential: rt.credential,
        transport: guarded.transport,
        sessionCache: rt.sessionCache ?? null,
        noSessionCache: rt.noSessionCache,
        run: async (client: AcademyHttpClient) => {
          const backend: CismBackend = {
            readCismReport: async (date) => {
              const { blockData: _b, ...report } = await client.readCismReport({ teacherLabel: rt.principal.teacherLabel, date });
              return report;
            },
            applyCismField: async () => {
              throw new Error('write_forbidden');
            },
          };
          return fn(backend);
        },
      }),
    );
  }
  return runInRequestMode('write', () =>
    executeWithOwnerSession({
      mode: 'write',
      principal: rt.principal,
      credential: rt.credential,
      transport: base,
      sessionCache: null,
      noSessionCache: true,
      run: async (client: AcademyHttpClient) => {
        if (!client.exportSessionCookie()) throw new Error('authentication_required');
        const backend: CismBackend = {
          readCismReport: async (date) => {
            const { blockData: _b, ...report } = await client.readCismReport({ teacherLabel: rt.principal.teacherLabel, date });
            return report;
          },
          applyCismField: async (input, authorize, recordAck) => {
            const outcome = await client.applyCismField(
              { ...input, teacherLabel: rt.principal.teacherLabel },
              authorize,
              recordAck,
            );
            const { blockData: _b, ...report } = outcome.report;
            return { status: outcome.status, fieldRef: outcome.fieldRef, report };
          },
        };
        return fn(backend);
      },
    }),
  );
}

// ---- commands: plan, save, reconcile ----------------------------------------------------------------

/**
 * `edu-ops cism plan --date <YYYY-MM-DD> --input <changes.json> [--out <plan.json>]`
 * Strictly read-only (0 writes): reads live CISM report, verifies every field against existing-value
 * preservation and wire parameters, checks the CISM store for unsettled legacy or v4 dispatches, and
 * emits a signed `planSha256` bound to 15-minute `expiresAt`.
 */
export async function runCismPlan(
  rt: ReaderRuntime,
  input: { date: string; rawInput: unknown; outPath?: string },
  opts: CismCommandOptions = {},
): Promise<CismWritePlan> {
  const storeRoot = opts.storeRoot ?? DEFAULT_CISM_STORE_ROOT;
  const clock = opts.now ?? Date.now;
  try {
    cismDate(input.date);
    const parsed = parseCismInputJson(input.rawInput);
    const report = await withCismBackend(rt, 'read', opts, (backend) => backend.readCismReport(input.date));
    if (report.teacherKey !== rt.principal.teacherKey) {
      throw new Error('prior_teacher_scope_forbidden');
    }
    assertQualifiedDir(storeRoot);
    const planned: CismPlannedChange[] = [];
    const seen = new Set<string>();
    for (const c of parsed.changes) {
      const field =
        c.fieldRef !== undefined
          ? report.fields.find((f) => f.fieldRef === c.fieldRef)
          : report.fields.find((f) => f.kind === 'narrative' && f.source.fieldName === c.fieldName);
      if (!field) throw new Error('cism_fields_unqualified');
      if (seen.has(field.fieldRef)) throw new Error('cism_duplicate_field');
      seen.add(field.fieldRef);
      if (c.before !== undefined && field.value !== c.before) throw new Error('cism_stale_before');
      const edit: CismEditMode = c.edit ?? 'fill_empty';
      if (
        field.value.trim() &&
        (field.kind !== 'class_mode' || field.value !== '0') &&
        !(field.kind === 'narrative' && edit === 'complete_existing_narrative')
      ) {
        throw new Error('cism_existing_value_preserved');
      }
      // Check unsettled dispatches (legacy MCP + v4) before issuing any plan for this field.
      for (const execution of fieldExecutionFiles(storeRoot, report.teacherKey, report.periodStart, field.fieldRef)) {
        if (!settleExecution(report, field, execution)) {
          throw new Error('cism_uncertain_dispatch');
        }
      }
      const params = cismWriteParameters(report, field, c.after);
      const paramObj: Record<string, string> = {};
      for (const [k, v] of params.entries()) paramObj[k] = v;
      planned.push({
        fieldRef: field.fieldRef,
        kind: field.kind,
        fieldName: field.source.fieldName,
        label: field.label,
        studentName: field.studentName,
        groupName: field.groupName,
        before: field.value,
        after: c.after,
        edit,
        evidenceRefs: c.evidenceRefs,
        postedParameters: {
          path: CISM_PATH,
          reqCmd: paramObj.reqCmd ?? '',
          params: paramObj,
        },
      });
    }
    const nowMs = clock();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + CISM_PLAN_TTL_MS).toISOString();
    const requestRef = parsed.requestRef ?? `cism-${input.date}-${sha256Hex(parsed.instruction + ':' + createdAt).slice(0, 12)}`;
    const base = {
      schema: CISM_PLAN_SCHEMA,
      createdAt,
      expiresAt,
      date: report.date,
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      weekLabel: report.weekLabel,
      teacherKey: report.teacherKey,
      wireSha256: report.wireSha256,
      reportSha256: report.reportSha256,
      requestRef,
      instruction: parsed.instruction,
      changes: planned,
      authoringPolicy: CISM_AUTHORING_POLICY,
    };
    const planSha256 = computeCismPlanSha256(base);
    const plan: CismWritePlan = {
      ...base,
      planSha256,
      approve: `edu-ops cism save --plan ${input.outPath ?? '<plan file>'} --approve ${planSha256}`,
    };
    if (input.outPath) {
      writeNewFile(input.outPath, JSON.stringify(plan, null, 2) + '\n');
    }
    return plan;
  } catch (error) {
    return mapCismError(error, ['cism plan', input.date]);
  }
}

export interface CismSaveOutcome {
  status: 'persisted' | 'unverified';
  reasonCode?: string;
  effectStatus?: 'persisted' | 'uncertain';
  date: string;
  periodStart: string;
  periodEnd: string;
  planSha256: string;
  academyWrites: number | null;
  results: {
    fieldRef: string;
    fieldName: string;
    status: 'persisted' | 'unverified' | 'not_attempted';
    reasonCode?: string;
  }[];
  approval: { planSha256: string; consumedAt: string; replay: boolean };
  pdfGenerated: false;
  parentSends: 0;
  automaticRetryAllowed: false;
  nextAction: string;
}

/**
 * `edu-ops cism save --plan <plan.json> --approve <planSha256>`
 * Verifies approval & expiry offline, claims single-use approval, opens a fresh write-mode session,
 * verifies live report & wire hash, checks legacy + v4 dispatches, records each dispatch durably
 * before its single POST (0 auto-retries), confirms live readback, and writes `.persisted.json`.
 */
export async function runCismSave(
  rt: ReaderRuntime,
  plan: CismWritePlan,
  approve: string,
  opts: CismCommandOptions = {},
): Promise<CismSaveOutcome> {
  const storeRoot = opts.storeRoot ?? DEFAULT_CISM_STORE_ROOT;
  const clock = opts.now ?? Date.now;
  verifyCismPlanApproval(plan, approve, rt.principal.teacherKey, clock());

  const approvalsDir = join(storeRoot, 'approvals');
  let releaseLock: () => void;
  try {
    assertQualifiedDir(storeRoot);
    assertQualifiedDir(approvalsDir);
    releaseLock = acquireCismSaveLock(storeRoot);
  } catch (error) {
    return mapCismError(error, ['cism save', 'store']);
  }
  try {
    return await runCismSaveLocked(rt, plan, storeRoot, approvalsDir, clock, opts);
  } finally {
    releaseLock();
  }
}

async function runCismSaveLocked(
  rt: ReaderRuntime,
  plan: CismWritePlan,
  storeRoot: string,
  approvalsDir: string,
  clock: () => number,
  opts: CismCommandOptions,
): Promise<CismSaveOutcome> {

  const nowIso = new Date(clock()).toISOString();
  const claimPath = join(approvalsDir, `${plan.planSha256}.json`);
  const initialRecord: CismApprovalRecord = {
    schema: CISM_APPROVAL_SCHEMA,
    planSha256: plan.planSha256,
    date: plan.date,
    periodStart: plan.periodStart,
    teacherKey: plan.teacherKey,
    consumedAt: nowIso,
    status: 'started',
  };
  if (!exclusiveWriteJson(claimPath, initialRecord)) {
    let prior: CismApprovalRecord | null = null;
    try {
      prior = readSafeJson<CismApprovalRecord>(claimPath);
    } catch {
      prior = null;
    }
    if (prior && prior.status === 'persisted' && prior.answer) {
      return {
        ...(prior.answer as unknown as CismSaveOutcome),
        academyWrites: 0,
        approval: { planSha256: plan.planSha256, consumedAt: prior.consumedAt, replay: true },
      };
    }
    return refuse('permission_block', 'approval_already_used', ['--approve', claimPath], cismNextAction('approval_already_used'));
  }

  const releaseClaim = () => {
    try {
      unlinkSync(claimPath);
    } catch {
      /* already gone */
    }
  };

  let anyDispatched = false;
  const results: CismSaveOutcome['results'] = [];

  try {
    await withCismBackend(rt, 'write', opts, async (backend) => {
      let current = await backend.readCismReport(plan.date);
      if (current.teacherKey !== rt.principal.teacherKey) throw new Error('prior_teacher_scope_forbidden');
      if (current.wireSha256 !== plan.wireSha256) throw new Error('cism_wire_drift');
      if (current.reportSha256 !== plan.reportSha256) throw new Error('cism_report_drift');
      // Verify all fields & unsettled dispatches before the first write leaves the process.
      for (const change of plan.changes) {
        const field = current.fields.find((f) => f.fieldRef === change.fieldRef);
        if (!field || field.value !== change.before) throw new Error('cism_stale_before');
        if (
          field.value.trim() &&
          (field.kind !== 'class_mode' || field.value !== '0') &&
          !(field.kind === 'narrative' && change.edit === 'complete_existing_narrative')
        ) {
          throw new Error('cism_existing_value_preserved');
        }
        cismWriteParameters(current, field, change.after);
        for (const execution of fieldExecutionFiles(storeRoot, current.teacherKey, current.periodStart, change.fieldRef)) {
          if (!settleExecution(current, field, execution)) {
            throw new Error('cism_uncertain_dispatch');
          }
          // A requestRef names one teacher request: reusing it for a field it already wrote is a duplicate submission.
          if (execution.record.requestRef === plan.requestRef) throw new Error('cism_request_rebound');
        }
      }
      // The requestRef is bound to its instruction once, in the same `<hash>.request.json` the retired MCP wrote.
      const requestPath = resolve(storeRoot, `${cismHash([current.teacherKey, plan.requestRef])}.request.json`);
      if (!exclusiveWriteJson(requestPath, { requestRef: plan.requestRef, instruction: plan.instruction })) {
        const bound = readSafeJson<{ requestRef?: unknown; instruction?: unknown }>(requestPath);
        if (bound.requestRef !== plan.requestRef || bound.instruction !== plan.instruction) throw new Error('cism_request_rebound');
      }

      for (let i = 0; i < plan.changes.length; i++) {
        const change = plan.changes[i]!;
        if (!(clock() <= Date.parse(plan.expiresAt))) {
          if (!anyDispatched) throw new Error('approval_expired');
          results.push({ fieldRef: change.fieldRef, fieldName: change.fieldName, status: 'not_attempted', reasonCode: 'approval_expired' });
          for (let j = i + 1; j < plan.changes.length; j++) {
            const rem = plan.changes[j]!;
            results.push({ fieldRef: rem.fieldRef, fieldName: rem.fieldName, status: 'not_attempted', reasonCode: 'approval_expired' });
          }
          return;
        }
        const key = cismHash([current.teacherKey, current.periodStart, change.fieldRef]);
        const operation = `${key}.${plan.planSha256}`;
        const dispatchPath = resolve(storeRoot, `${operation}.dispatch.json`);
        const donePath = resolve(storeRoot, `${operation}.persisted.json`);
        let issued = false;
        try {
          const outcome = await backend.applyCismField(
            {
              date: plan.date,
              fieldRef: change.fieldRef,
              before: change.before,
              after: change.after,
              wireSha256: current.wireSha256,
              completeExistingNarrative: change.edit === 'complete_existing_narrative',
            },
            async () => {
              if (issued) return false;
              const created = exclusiveWriteJson(dispatchPath, {
                fieldRef: change.fieldRef,
                after: change.after,
                before: change.before,
                requestRef: plan.requestRef,
                planSha256: plan.planSha256,
                recordedAt: new Date(clock()).toISOString(),
              });
              if (!created) return false;
              issued = true;
              anyDispatched = true;
              return true;
            },
            async (ack) => {
              recordHttpAck(storeRoot, plan.date, change.fieldRef, ack);
            },
          );
          if (
            !issued ||
            outcome.status !== 'persisted' ||
            outcome.fieldRef !== change.fieldRef ||
            outcome.report.fields.find((f) => f.fieldRef === change.fieldRef)?.value !== change.after
          ) {
            throw new Error('cism_readback_mismatch');
          }
          exclusiveWriteJson(donePath, {
            fieldRef: change.fieldRef,
            after: change.after,
            observedAt: outcome.report.observedAt,
          });
          results.push({ fieldRef: change.fieldRef, fieldName: change.fieldName, status: 'persisted' });
          current = outcome.report;
        } catch (error) {
          if (!issued && !anyDispatched) throw error;
          const code = error instanceof Error && (SAFE_CISM_UNAVAILABLE.has(error.message) || SAFE_CISM_INVALID.has(error.message))
            ? error.message
            : 'cism_save_unverified';
          results.push({ fieldRef: change.fieldRef, fieldName: change.fieldName, status: 'unverified', reasonCode: code });
          for (let j = i + 1; j < plan.changes.length; j++) {
            const rem = plan.changes[j]!;
            results.push({ fieldRef: rem.fieldRef, fieldName: rem.fieldName, status: 'not_attempted', reasonCode: 'earlier_field_unverified' });
          }
          return;
        }
      }
    });
  } catch (error) {
    if (!anyDispatched) {
      releaseClaim();
      return mapCismError(error, ['cism save', plan.date]);
    }
    // Unexpected exception after dispatch: leave open & return unverified.
    const first = results.length;
    for (let i = first; i < plan.changes.length; i++) {
      const c = plan.changes[i]!;
      results.push(i === first
        ? { fieldRef: c.fieldRef, fieldName: c.fieldName, status: 'unverified', reasonCode: 'cism_save_unverified' }
        : { fieldRef: c.fieldRef, fieldName: c.fieldName, status: 'not_attempted', reasonCode: 'earlier_field_unverified' });
    }
  }

  const allPersisted = results.length === plan.changes.length && results.every((r) => r.status === 'persisted');
  if (allPersisted) {
    const answer: CismSaveOutcome = {
      status: 'persisted',
      effectStatus: 'persisted',
      date: plan.date,
      periodStart: plan.periodStart,
      periodEnd: plan.periodEnd,
      planSha256: plan.planSha256,
      academyWrites: results.length,
      results,
      approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
      pdfGenerated: false,
      parentSends: 0,
      automaticRetryAllowed: false,
      nextAction: `CISM weekly fields persisted and verified by live readback. Confirm with: edu-ops cism get --date ${plan.date} --fresh`,
    };
    atomicWriteJson(claimPath, { ...initialRecord, status: 'persisted', answer });
    return answer;
  }

  const unverifiedCode = results.find((r) => r.reasonCode)?.reasonCode ?? 'cism_save_unverified';
  const unverifiedAnswer: CismSaveOutcome = {
    status: 'unverified',
    reasonCode: unverifiedCode,
    effectStatus: 'uncertain',
    date: plan.date,
    periodStart: plan.periodStart,
    periodEnd: plan.periodEnd,
    planSha256: plan.planSha256,
    academyWrites: null,
    results,
    approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
    pdfGenerated: false,
    parentSends: 0,
    automaticRetryAllowed: false,
    nextAction: `Read-only reconcile first: edu-ops cism reconcile --plan <plan file> (and edu-ops cism get --date ${plan.date} --fresh). Never retry automatically.`,
  };
  atomicWriteJson(claimPath, { ...initialRecord, status: 'unverified', answer: unverifiedAnswer });
  return unverifiedAnswer;
}

/**
 * `edu-ops cism reconcile (--plan <plan.json> | --date <YYYY-MM-DD>)`
 * Strictly read-only (0 LMS writes): inspects every legacy and v4 dispatch in the CISM store for the
 * target week/plan, settles any whose live value matches `after` by writing `.persisted.json`, and
 * reports remaining uncertain dispatches without ever silently clearing them.
 */
export async function runCismReconcile(
  rt: ReaderRuntime,
  input: { plan?: CismWritePlan; date?: string; abandon?: string; approve?: string },
  opts: CismCommandOptions = {},
): Promise<Record<string, unknown>> {
  const storeRoot = opts.storeRoot ?? DEFAULT_CISM_STORE_ROOT;
  const targetDate = input.plan?.date ?? input.date;
  if (!targetDate) {
    return refuse('invalid_input', 'cism_reconcile_target_required', ['cism reconcile'], 'Pass --plan <file> or --date <YYYY-MM-DD>.');
  }
  try {
    cismDate(targetDate);
    assertQualifiedDir(storeRoot);
    const report = await withCismBackend(rt, 'read', opts, (backend) => backend.readCismReport(targetDate));
    const targetRefs = input.plan ? new Set(input.plan.changes.map((c) => c.fieldRef)) : null;
    const dispatches: {
      fieldRef: string;
      fieldName: string;
      dispatchFile: string;
      status: 'persisted' | 'uncertain' | 'abandoned';
      requestRef: string | null;
      planSha256: string | null;
      reviewDigest: string | null;
      abandonSha256?: string;
    }[] = [];
    let abandoned: string | null = null;
    for (const field of report.fields) {
      if (targetRefs && !targetRefs.has(field.fieldRef)) continue;
      for (const execution of fieldExecutionFiles(storeRoot, report.teacherKey, report.periodStart, field.fieldRef)) {
        const wasAbandoned = readAbandonReceipt(execution) !== null;
        let status: 'persisted' | 'uncertain' | 'abandoned' = wasAbandoned ? 'abandoned' : settleExecution(report, field, execution) ? 'persisted' : 'uncertain';
        const abandonSha256 = status === 'uncertain' ? cismAbandonSha256(execution.name, execution.record, field.value, report.periodStart) : undefined;
        if (status === 'uncertain' && input.abandon === execution.name) {
          // The teacher checked the LMS page and approved closing this dispatch: record it, never touch the LMS.
          if (input.approve !== abandonSha256) throw new Error('cism_abandon_target_invalid');
          if (!exclusiveWriteJson(abandonPathOf(execution.donePath), {
            fieldRef: execution.record.fieldRef,
            after: execution.record.after,
            liveValue: field.value,
            abandonSha256,
            abandonedAt: report.observedAt,
          })) throw new Error('cism_abandon_target_invalid');
          status = 'abandoned';
          abandoned = execution.name;
        }
        dispatches.push({
          fieldRef: field.fieldRef,
          fieldName: field.source.fieldName,
          dispatchFile: execution.name,
          status,
          requestRef: execution.record.requestRef ?? null,
          planSha256: execution.record.planSha256 ?? null,
          reviewDigest: execution.record.reviewDigest ?? null,
          ...(status === 'uncertain' ? { abandonSha256 } : {}),
        });
      }
    }
    if (input.abandon && abandoned === null) throw new Error('cism_abandon_target_invalid');
    const uncertainCount = dispatches.filter((d) => d.status === 'uncertain').length;
    if (input.plan && uncertainCount === 0) {
      const claimPath = join(storeRoot, 'approvals', `${input.plan.planSha256}.json`);
      try {
        const prior = readSafeJson<CismApprovalRecord>(claimPath);
        if (prior && prior.status === 'unverified') {
          atomicWriteJson(claimPath, { ...prior, status: 'reconciled' });
        }
      } catch {
        /* no approval file to update */
      }
    }
    return {
      status: 'reconciled',
      date: report.date,
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      observedAt: report.observedAt,
      ...(input.plan ? { planSha256: input.plan.planSha256 } : {}),
      dispatches,
      uncertainCount,
      ...(abandoned ? { abandoned } : {}),
      lmsWrites: 0,
      automaticRetryAllowed: false,
      nextAction:
        uncertainCount > 0
          ? 'One or more CISM dispatches are still uncertain (live LMS value differs from dispatched value). Inspect the LMS CISM page directly with the teacher; do not overwrite automatically. When the teacher confirms the write did not land (or the field was edited by hand), close it with: edu-ops cism reconcile --date <d> --abandon <dispatchFile> --approve <abandonSha256> (records a receipt only; 0 LMS writes).'
          : 'All recorded CISM dispatches for this scope are settled.',
    };
  } catch (error) {
    return mapCismError(error, ['cism reconcile', targetDate]);
  }
}
