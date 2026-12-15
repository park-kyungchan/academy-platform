import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  executeWithOwnerSession,
  runInRequestMode,
  type SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CLINIC_MODES,
  qualifyClinicChange,
  type ClinicChange,
  type ClinicKind,
  type ClinicMode,
  type CustomPattern,
  type ExpectedWireHashes,
  type WrongNoteSource,
} from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts';
import {
  GatedWriteRefusal,
  canonicalJson,
  sha256Hex,
} from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import { ClinicPaperService, type ClinicPaperBackend } from './clinic-service.ts';
import {
  DEFAULT_CLINIC_EVIDENCE_ROOT,
  DEFAULT_GATED_LEDGER_PATH,
  reprintSimilarCount,
  writeNewFile,
} from './lesson.ts';
import { DEFAULT_CLINIC_REPRINT_ROOT } from './paper-merge.ts';
import {
  createGuardedReadTransport,
  resolveStudentLive,
  type ReaderRuntime,
  type StudentSelector,
} from './readers.ts';
import {
  EXIT_UNAVAILABLE,
  EduOpsError,
  executeInStrictReadMode,
  refuse,
} from './types.ts';

/**
 * Gated standalone clinic & wrong-note paper writes (`edu-ops clinic plan|save|reconcile`,
 * specs/edu-ops/clinic-paper.md):
 * - Exposes every clinic mode (`multiply`, `divide`, `custom` with `patList`, `advance`) and
 *   wrong-note paper (`book_incorrect`) through the unified `edu-ops` dry-run plan -> single
 *   approval -> one write + readback gate.
 * - Shares the exact `/var/lib/academy-gated-writes/ledger.jsonl`, permanent reprint cache
 *   (`/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint`), and raw unparsed-answer
 *   evidence root (`/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/http-ack`), so any
 *   attempt left open by the retired MCP server or `edu-ops lesson apply` is honoured seamlessly.
 */

export const CLINIC_PLAN_SCHEMA = 'edu-ops.clinic-plan/1' as const;
export const CLINIC_APPROVAL_SCHEMA = 'edu-ops.clinic-approval/1' as const;
const SHA256_RE = /^[a-f0-9]{64}$/;

export interface ClinicPlanRequest {
  student?: StudentSelector;
  kind?: ClinicKind;
  testingNo?: string;
  courseKey?: string;
  bookNo?: string;
  testingNos?: string[];
  clinicMode?: ClinicMode;
  createSimilar?: boolean;
  similarCount?: number;
  createAdvance?: boolean;
  advanceCount?: number;
  patList?: CustomPattern[];
  outPath?: string;
}

export interface ClinicWritePlan {
  schema: typeof CLINIC_PLAN_SCHEMA;
  createdAt: string;
  expiresAt: string;
  kind: ClinicKind;
  studentKey: string;
  scopeKey: string;
  change: ClinicChange;
  postedParameters: {
    path: string;
    p_process: string;
    condition: unknown;
  };
  testingSources?: WrongNoteSource[];
  wireSha256: string;
  wireObserved: boolean;
  reviewToken: string;
  planSha256: string;
  approve: string;
}

export interface ClinicCommandOptions {
  ledgerPath?: string | null;
  reprintRoot?: string | null;
  evidenceRoot?: string | null;
  approvalsDir?: string;
  backend?: ClinicPaperBackend;
  expectedWireHashes?: ExpectedWireHashes;
  now?: () => number;
}

interface ClinicApprovalRecord {
  schema: typeof CLINIC_APPROVAL_SCHEMA;
  planSha256: string;
  studentKey: string;
  scopeKey: string;
  consumedAt: string;
  status: 'started' | 'saved' | 'unverified' | 'reconciled';
  answer?: Record<string, unknown>;
}

const INVALID_CODES = new Set([
  'clinic_input_invalid',
  'clinic_plan_invalid',
  'clinic_no_wrong_items',
  'clinic_nothing_created',
  'clinic_scope_unresolved',
  'tool_input_invalid',
]);

const PERMISSION_CODES = new Set([
  'public_scope_forbidden',
  'user_approval_required',
  'approval_plan_mismatch',
  'approval_expired',
  'approval_already_used',
  'review_token_invalid',
  'review_token_expired',
  'review_token_used',
  'review_token_mismatch',
  'wire_hash_mismatch',
  'reconcile_blocks_retry',
]);

function clinicNextAction(code: string): string {
  switch (code) {
    case 'reconcile_blocks_retry':
      return 'An earlier clinic attempt on this scope is still open; run edu-ops clinic reconcile --plan <file> (read-only) or inspect the LMS with the teacher before planning again.';
    case 'clinic_no_wrong_items':
      return 'The source attempt has no wrong items; pick an attempt with wrong items before creating a clinic.';
    case 'clinic_nothing_created':
      return 'The LMS answered OK and created no paper; the attempt is closed. Inspect the source attempt wrong items before planning again.';
    case 'public_scope_forbidden':
      return 'Only individual student targets with numeric keys are allowed; academy-wide/public scopes are forbidden.';
    case 'wire_hash_mismatch':
      return 'The LMS clinic handler drifted from the pinned wire hash; stop and inspect before writing.';
    case 'user_approval_required':
      return 'Pass --approve <planSha256> as printed by edu-ops clinic plan after teacher approval.';
    case 'approval_plan_mismatch':
      return 'The approval digest does not match the plan file; plan again and ask the teacher again.';
    case 'approval_expired':
    case 'review_token_expired':
      return 'The clinic plan expired after 15 minutes; run edu-ops clinic plan again and ask the teacher again.';
    case 'approval_already_used':
      return 'This clinic approval was already used by an unsettled run; run edu-ops clinic reconcile --plan <file> (read-only) and never replay it.';
    default:
      return 'Check the clinic flags and student attempt, then run edu-ops clinic plan again.';
  }
}

function failClinicCode(code: string, checked: readonly string[], extraNext?: string): never {
  if (INVALID_CODES.has(code)) {
    refuse('invalid_input', code, checked, extraNext ?? clinicNextAction(code));
  }
  if (PERMISSION_CODES.has(code)) {
    refuse('permission_block', code, checked, extraNext ?? clinicNextAction(code));
  }
  throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', code, checked, extraNext ?? clinicNextAction(code));
}

export function clinicApprovalsDir(storeDir: string): string {
  return join(storeDir, 'edu-ops-clinic', 'approvals');
}

export function computeClinicPlanSha256(plan: Omit<ClinicWritePlan, 'planSha256' | 'approve'>): string {
  return sha256Hex(
    canonicalJson({
      schema: plan.schema,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      kind: plan.kind,
      studentKey: plan.studentKey,
      scopeKey: plan.scopeKey,
      change: plan.change,
      wireSha256: plan.wireSha256,
      reviewToken: plan.reviewToken,
    }),
  );
}

export function loadClinicPlan(path: string): ClinicWritePlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return refuse('invalid_input', 'clinic_plan_invalid', [path], 'The clinic plan file cannot be read as JSON.');
  }
  const p = parsed as Partial<ClinicWritePlan> | null;
  if (
    !p ||
    p.schema !== CLINIC_PLAN_SCHEMA ||
    (p.kind !== 'clinic' && p.kind !== 'book_incorrect') ||
    typeof p.studentKey !== 'string' ||
    typeof p.scopeKey !== 'string' ||
    typeof p.createdAt !== 'string' ||
    typeof p.expiresAt !== 'string' ||
    !SHA256_RE.test(String(p.wireSha256 ?? '')) ||
    !SHA256_RE.test(String(p.reviewToken ?? '')) ||
    !SHA256_RE.test(String(p.planSha256 ?? ''))
  ) {
    return refuse('invalid_input', 'clinic_plan_invalid', [path], 'Not a valid edu-ops clinic plan (edu-ops.clinic-plan/1).');
  }
  try {
    qualifyClinicChange(p.change);
  } catch (error) {
    if (error instanceof GatedWriteRefusal && error.code === 'public_scope_forbidden') {
      failClinicCode('public_scope_forbidden', [path]);
    }
    return refuse('invalid_input', 'clinic_plan_invalid', [path], 'The clinic change inside the plan file is invalid.');
  }
  return p as ClinicWritePlan;
}

export function verifyClinicPlanApproval(plan: ClinicWritePlan, approve: string, nowMs: number): void {
  if (!SHA256_RE.test(approve)) {
    failClinicCode('user_approval_required', ['--approve']);
  }
  const recomputed = computeClinicPlanSha256(plan);
  if (recomputed !== plan.planSha256 || approve !== recomputed) {
    failClinicCode('approval_plan_mismatch', ['--approve', '--plan']);
  }
  if (!(nowMs <= Date.parse(plan.expiresAt))) {
    failClinicCode('approval_expired', ['--plan']);
  }
}

export function parseCustomPatListJson(raw: unknown): CustomPattern[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    refuse(
      'invalid_input',
      'clinic_input_invalid',
      ['--pat-list'],
      'Provide a non-empty JSON array of {pat_no, d4_cnt, d3_cnt, d2_cnt, d1_cnt} objects for --mode custom.',
    );
  }
  return raw as CustomPattern[];
}

function claimApprovalExclusive(path: string, record: ClinicApprovalRecord): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(record) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

function readApprovalFile(path: string): ClinicApprovalRecord | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) return null;
      return JSON.parse(readFileSync(fd, 'utf8')) as ClinicApprovalRecord;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function updateApprovalFile(path: string, record: ClinicApprovalRecord): void {
  const tmp = `${path}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  writeNewFile(tmp, JSON.stringify(record) + '\n');
  renameSync(tmp, path);
}

async function withClinicService<T>(
  rt: ReaderRuntime,
  mode: 'read' | 'write',
  opts: ClinicCommandOptions,
  fn: (svc: ClinicPaperService, resolveKey: (sel: StudentSelector) => Promise<string>) => Promise<T>,
): Promise<T> {
  const ledgerPath = opts.ledgerPath === undefined ? DEFAULT_GATED_LEDGER_PATH : opts.ledgerPath;
  const serviceOpts = {
    reprintRoot: opts.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : opts.reprintRoot,
    evidenceRoot: opts.evidenceRoot === undefined ? DEFAULT_CLINIC_EVIDENCE_ROOT : opts.evidenceRoot,
    ...(opts.expectedWireHashes ? { expectedWireHashes: opts.expectedWireHashes } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  };
  if (opts.backend) {
    const svc = new ClinicPaperService(opts.backend, ledgerPath, serviceOpts);
    const resolveKey = async (sel: StudentSelector): Promise<string> => {
      if (sel.studentKey) return sel.studentKey;
      return refuse('invalid_input', 'public_scope_forbidden', ['student'], 'Pass a numeric student key.');
    };
    return mode === 'read' ? executeInStrictReadMode(() => fn(svc, resolveKey)) : fn(svc, resolveKey);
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
        run: async (client) => {
          const backend: ClinicPaperBackend = {
            readClinicWirePage: (path) => client.readClinicWirePage(path),
            postTestpageSelectEx: (fields, onRaw) => (onRaw ? client.postTestpageSelectEx(fields, onRaw) : client.postTestpageSelectEx(fields)),
          };
          const svc = new ClinicPaperService(backend, ledgerPath, serviceOpts);
          const resolveKey = async (sel: StudentSelector): Promise<string> => {
            if (sel.studentKey) return sel.studentKey;
            const resolved = await resolveStudentLive(client, rt.principal, sel);
            return resolved.studentKey;
          };
          return fn(svc, resolveKey);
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
      run: async (client) => {
        if (!client.exportSessionCookie()) throw new GatedWriteRefusal('authentication_required');
        const backend: ClinicPaperBackend = {
          readClinicWirePage: (path) => client.readClinicWirePage(path),
          postTestpageSelectEx: (fields, onRaw) => (onRaw ? client.postTestpageSelectEx(fields, onRaw) : client.postTestpageSelectEx(fields)),
        };
        const svc = new ClinicPaperService(backend, ledgerPath, serviceOpts);
        return fn(svc, async (sel) => sel.studentKey ?? '');
      },
    }),
  );
}

/**
 * `edu-ops clinic plan <student> ... [--out <plan.json>]`
 * Strictly read-only (0 LMS writes): reviews a clinic (`multiply` | `divide` | `custom` | `advance`)
 * or wrong-note (`book_incorrect`) paper against the shared gated-write ledger, refuses open attempts
 * (`reconcile_blocks_retry`), and writes a 15-minute `planSha256` bound to the canonical change and expiry.
 */
export async function runClinicPlan(
  rt: ReaderRuntime,
  req: ClinicPlanRequest,
  opts: ClinicCommandOptions = {},
): Promise<Record<string, unknown>> {
  if (req.clinicMode !== undefined && !(CLINIC_MODES as readonly string[]).includes(req.clinicMode)) {
    failClinicCode('clinic_input_invalid', ['--mode']);
  }
  return withClinicService(rt, 'read', opts, async (svc, resolveKey) => {
    let studentKey: string | undefined = req.student?.studentKey;
    if (!studentKey && req.student?.studentName) {
      studentKey = await resolveKey(req.student);
    }
    const rawReview: Record<string, unknown> = {
      ...(req.kind !== undefined ? { kind: req.kind } : {}),
      ...(studentKey !== undefined ? { studentKey } : {}),
      ...(req.testingNo !== undefined ? { testingNo: req.testingNo } : {}),
      ...(req.courseKey !== undefined ? { courseKey: req.courseKey } : {}),
      ...(req.bookNo !== undefined ? { bookNo: req.bookNo } : {}),
      ...(req.testingNos !== undefined ? { testingNos: req.testingNos } : {}),
      ...(req.clinicMode !== undefined ? { clinicMode: req.clinicMode } : {}),
      ...(req.createSimilar !== undefined ? { createSimilar: req.createSimilar } : {}),
      ...(req.similarCount !== undefined ? { similarCount: req.similarCount } : {}),
      ...(req.createAdvance !== undefined ? { createAdvance: req.createAdvance } : {}),
      ...(req.advanceCount !== undefined ? { advanceCount: req.advanceCount } : {}),
      ...(req.patList !== undefined ? { patList: req.patList } : {}),
    };
    const reviewed = (await svc.review(rawReview)) as Record<string, unknown>;
    if (reviewed.status === 'persisted') {
      return {
        status: 'already_persisted',
        kind: reviewed.kind,
        studentKey: reviewed.studentKey,
        scopeKey: reviewed.scopeKey,
        attemptId: reviewed.attemptId,
        paperKeys: reviewed.paperKeys ?? [],
        reconciled: reviewed.reconciled,
        academyWrites: 0,
        automaticRetryAllowed: false,
        nextAction: `An earlier attempt was already persisted (attemptId=${String(reviewed.attemptId ?? '')}). Render with edu-ops pdf merge --clinic ${String(reviewed.attemptId ?? '<attemptId>')}; do not save again.`,
      };
    }
    if (reviewed.status !== 'reviewed') {
      const code = String(reviewed.reasonCode ?? reviewed.code ?? 'clinic_review_refused');
      failClinicCode(code, ['clinic plan']);
    }
    const base = {
      schema: CLINIC_PLAN_SCHEMA,
      createdAt: String(reviewed.reviewedAt),
      expiresAt: String(reviewed.expiresAt),
      kind: reviewed.kind as ClinicKind,
      studentKey: String(reviewed.studentKey),
      scopeKey: String(reviewed.scopeKey),
      change: reviewed.change as ClinicChange,
      postedParameters: reviewed.postedParameters as ClinicWritePlan['postedParameters'],
      ...(reviewed.testingSources ? { testingSources: reviewed.testingSources as WrongNoteSource[] } : {}),
      wireSha256: String(reviewed.wireSha256),
      wireObserved: Boolean(reviewed.wireObserved),
      reviewToken: String(reviewed.reviewToken),
    };
    const planSha256 = computeClinicPlanSha256(base);
    const plan: ClinicWritePlan = {
      ...base,
      planSha256,
      approve: `edu-ops clinic save --plan ${req.outPath ?? '<plan file>'} --approve ${planSha256}`,
    };
    if (req.outPath) {
      writeNewFile(req.outPath, JSON.stringify(plan, null, 2) + '\n');
    }
    return plan as unknown as Record<string, unknown>;
  });
}

export interface ClinicSaveOutcome {
  status: 'saved' | 'unverified';
  reasonCode?: string;
  effectStatus?: 'saved' | 'unknown';
  kind: ClinicKind;
  studentKey: string;
  scopeKey: string;
  planSha256: string;
  attemptId: string | null;
  confirmedItems: number | null;
  reprintCached: boolean;
  paperKeys: string[];
  paperCount?: number;
  printListSha256?: string;
  wireObserved?: boolean;
  academyWrites: number | null;
  approval: { planSha256: string; consumedAt: string; replay: boolean };
  parentSends: 0;
  automaticRetryAllowed: false;
  nextAction: string;
}

/**
 * `edu-ops clinic save --plan <plan.json> --approve <planSha256>`
 * Verifies approval & bound expiry offline, claims single-use approval, runs `ClinicPaperService.save`
 * on a fresh write-mode session over the shared ledger & permanent reprint cache, and returns
 * `saved` (exit 0) or `unverified` (exit 3, 0 automatic retries, read-first guidance).
 */
export async function runClinicSave(
  rt: ReaderRuntime,
  plan: ClinicWritePlan,
  approve: string,
  opts: ClinicCommandOptions = {},
): Promise<ClinicSaveOutcome> {
  const clock = opts.now ?? Date.now;
  verifyClinicPlanApproval(plan, approve, clock());

  const approvalsDir = opts.approvalsDir;
  const nowIso = new Date(clock()).toISOString();
  const claimPath = approvalsDir ? join(approvalsDir, `${plan.planSha256}.json`) : null;
  const baseRecord: ClinicApprovalRecord = {
    schema: CLINIC_APPROVAL_SCHEMA,
    planSha256: plan.planSha256,
    studentKey: plan.studentKey,
    scopeKey: plan.scopeKey,
    consumedAt: nowIso,
    status: 'started',
  };
  if (claimPath && !claimApprovalExclusive(claimPath, baseRecord)) {
    const prior = readApprovalFile(claimPath);
    if (prior && prior.status === 'saved' && prior.answer) {
      return {
        ...(prior.answer as unknown as ClinicSaveOutcome),
        academyWrites: 0,
        approval: { planSha256: plan.planSha256, consumedAt: prior.consumedAt, replay: true },
      };
    }
    failClinicCode('approval_already_used', ['--approve', claimPath]);
  }
  const releaseClaim = () => {
    if (!claimPath) return;
    try {
      unlinkSync(claimPath);
    } catch {
      /* already gone */
    }
  };

  const reprintRoot = opts.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : opts.reprintRoot;
  let saved: Record<string, unknown>;
  // Set only once ClinicPaperService.save runs: a failure before that point (owner session, login, student scope) has sent no
  // write, so it releases the approval and refuses instead of reporting an unknown effect.
  let saveInvoked = false;
  try {
    saved = await withClinicService(rt, 'write', opts, async (svc) => {
      saveInvoked = true;
      return (await svc.save({
        reviewToken: plan.reviewToken,
        userApproved: true,
        change: plan.change,
        printPdf: false,
      })) as Record<string, unknown>;
    });
  } catch (error) {
    if (!saveInvoked) {
      releaseClaim();
      if (error instanceof GatedWriteRefusal) failClinicCode(error.code, ['clinic save', 'owner session']);
      throw error;
    }
    // ClinicPaperService rethrows only after the write POST was dispatched (uncertain effect).
    const unverified: ClinicSaveOutcome = {
      status: 'unverified',
      reasonCode: 'clinic_save_effect_unknown',
      effectStatus: 'unknown',
      kind: plan.kind,
      studentKey: plan.studentKey,
      scopeKey: plan.scopeKey,
      planSha256: plan.planSha256,
      attemptId: null,
      confirmedItems: null,
      reprintCached: false,
      paperKeys: [],
      academyWrites: null,
      approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
      parentSends: 0,
      automaticRetryAllowed: false,
      nextAction: 'The write may have left; the attempt stays open in the ledger. Run edu-ops clinic reconcile --plan <file> (read-only) before any follow-up; never retry automatically.',
    };
    if (claimPath) updateApprovalFile(claimPath, { ...baseRecord, status: 'unverified', answer: unverified as unknown as Record<string, unknown> });
    if (error instanceof EduOpsError && error.reasonCode === 'authentication_required') {
      releaseClaim();
      throw error;
    }
    return unverified;
  }

  if (saved.status === 'saved') {
    const attemptId = typeof saved.attemptId === 'string' ? saved.attemptId : null;
    const confirmedItems = reprintSimilarCount(reprintRoot, attemptId);
    const outcome: ClinicSaveOutcome = {
      status: 'saved',
      effectStatus: 'saved',
      kind: plan.kind,
      studentKey: plan.studentKey,
      scopeKey: plan.scopeKey,
      planSha256: plan.planSha256,
      attemptId,
      confirmedItems,
      reprintCached: Boolean(saved.reprintCached),
      paperKeys: Array.isArray(saved.paperKeys) ? (saved.paperKeys as string[]) : [],
      ...(typeof saved.paperCount === 'number' ? { paperCount: saved.paperCount } : {}),
      ...(typeof saved.printListSha256 === 'string' ? { printListSha256: saved.printListSha256 } : {}),
      ...(typeof saved.wireObserved === 'boolean' ? { wireObserved: saved.wireObserved } : {}),
      academyWrites: 1,
      approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
      parentSends: 0,
      automaticRetryAllowed: false,
      nextAction: attemptId
        ? `Clinic paper saved and cached for reprint. Render PDF with: edu-ops pdf merge --clinic ${attemptId} --variant both --output <pdf>`
        : 'Clinic paper saved and verified by read-only scope readback.',
    };
    if (claimPath) updateApprovalFile(claimPath, { ...baseRecord, status: 'saved', answer: outcome as unknown as Record<string, unknown> });
    return outcome;
  }

  if (saved.status === 'unverified') {
    const unverified: ClinicSaveOutcome = {
      status: 'unverified',
      reasonCode: String(saved.reasonCode ?? saved.code ?? 'clinic_response_unverified'),
      effectStatus: 'unknown',
      kind: plan.kind,
      studentKey: plan.studentKey,
      scopeKey: plan.scopeKey,
      planSha256: plan.planSha256,
      attemptId: typeof saved.attemptId === 'string' ? saved.attemptId : null,
      confirmedItems: null,
      reprintCached: false,
      paperKeys: Array.isArray(saved.paperKeys) ? (saved.paperKeys as string[]) : [],
      ...(typeof saved.printListSha256 === 'string' ? { printListSha256: saved.printListSha256 } : {}),
      academyWrites: null,
      approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
      parentSends: 0,
      automaticRetryAllowed: false,
      nextAction: String(
        saved.nextStep ??
          'The attempt stays open. Run edu-ops clinic reconcile --plan <file> (read-only) or inspect the LMS by hand; never retry automatically.',
      ),
    };
    if (claimPath) updateApprovalFile(claimPath, { ...baseRecord, status: 'unverified', answer: unverified as unknown as Record<string, unknown> });
    return unverified;
  }

  // Refused before write (or clinic_nothing_created which closed absent in the ledger).
  if (saved.lmsWriteRequests !== 1) {
    releaseClaim();
  }
  const code = String(saved.reasonCode ?? saved.code ?? 'clinic_save_refused');
  failClinicCode(code, ['clinic save'], typeof saved.nextStep === 'string' ? saved.nextStep : undefined);
}

/**
 * `edu-ops clinic reconcile --plan <plan.json>`
 * Strictly read-only (0 LMS writes): reconciles any open ledger attempt for the plan's scope via
 * `ClinicPaperService.review` (`before_write` -> `absent`, `response_received` -> `persisted`,
 * indeterminate `write_dispatched`/`response_unparsed` -> `reconcile_blocks_retry`).
 */
export async function runClinicReconcile(
  rt: ReaderRuntime,
  plan: ClinicWritePlan,
  opts: ClinicCommandOptions = {},
): Promise<Record<string, unknown>> {
  const reviewRequest: Record<string, unknown> =
    plan.change.kind === 'book_incorrect'
      ? {
          kind: 'book_incorrect',
          studentKey: plan.change.studentKey,
          courseKey: plan.change.courseKey,
          bookNo: plan.change.bookNo,
          testingNos: plan.change.testingNos,
        }
      : {
          kind: 'clinic',
          studentKey: plan.change.studentKey,
          testingNo: plan.change.testingNo,
          clinicMode: plan.change.clinicMode,
          createSimilar: plan.change.similar.create === 1,
          ...(plan.change.similar.create === 1 && plan.change.clinicMode !== 'custom'
            ? { similarCount: plan.change.similar.exam_cnt }
            : {}),
          ...(plan.change.similar.create === 1 && plan.change.clinicMode === 'custom' && plan.change.similar.pat_list
            ? { patList: plan.change.similar.pat_list }
            : {}),
          ...(plan.change.advance.create === 1
            ? { createAdvance: true, advanceCount: plan.change.advance.exam_cnt }
            : {}),
        };

  return withClinicService(rt, 'read', opts, async (svc) => {
    const res = (await svc.review(reviewRequest)) as Record<string, unknown>;
    const claimPath = opts.approvalsDir ? join(opts.approvalsDir, `${plan.planSha256}.json`) : null;
    if (res.status === 'persisted') {
      if (claimPath) {
        const prior = readApprovalFile(claimPath);
        if (prior && prior.status === 'unverified') {
          updateApprovalFile(claimPath, { ...prior, status: 'reconciled' });
        }
      }
      return {
        status: 'reconciled',
        outcome: 'persisted',
        kind: plan.kind,
        studentKey: plan.studentKey,
        scopeKey: plan.scopeKey,
        planSha256: plan.planSha256,
        attemptId: res.attemptId ?? null,
        paperKeys: res.paperKeys ?? [],
        lmsWrites: 0,
        automaticRetryAllowed: false,
        nextAction: `Attempt reconciled as persisted (attemptId=${String(res.attemptId ?? '')}); do not save again.`,
      };
    }
    if (res.status === 'reviewed') {
      if (claimPath) {
        const prior = readApprovalFile(claimPath);
        if (prior && prior.status === 'unverified') {
          updateApprovalFile(claimPath, { ...prior, status: 'reconciled' });
        }
      }
      return {
        status: 'reconciled',
        outcome: 'clear',
        kind: plan.kind,
        studentKey: plan.studentKey,
        scopeKey: plan.scopeKey,
        planSha256: plan.planSha256,
        lmsWrites: 0,
        automaticRetryAllowed: false,
        nextAction: 'No unsettled attempt remains open on this scope; run a fresh edu-ops clinic plan if a new save is needed.',
      };
    }
    const code = String(res.reasonCode ?? res.code ?? 'reconcile_blocks_retry');
    failClinicCode(code, ['clinic reconcile', plan.scopeKey]);
  });
}
