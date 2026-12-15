import { writeFileSync } from 'node:fs';
import {
  ALIMTALK_PLAN_TTL_MS,
  COURSE_COMMON_SERVLET_PATH,
  DAILY_REPORT_FORM_FIELDS,
  DAILY_REPORT_SAVE_CMD,
  DAILY_REPORT_VIEW_CMD,
  DailyReportAlimtalkRefusal,
  buildDailyReportForm,
  saveDailyReport,
  type DailyReportAlimtalkTransport,
  type DailyReportFormInput,
  type DailyReportFormPayload,
  type HttpResponseLike,
  type SaveDailyReportResult,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import {
  DAY_RECORD_HISTORY_FIELDS,
  type DayRecordHistoryField,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts';
import { canonicalJson, sha256Hex } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import {
  mapAlimtalkRefusal,
  readJsonObjectFile,
  withAlimtalkTransport,
  type AlimtalkCommandRuntime,
} from './alimtalk.ts';
import {
  parseStudentSelectorArg,
  readDailyRecord,
  type ReaderRuntime,
} from './readers.ts';
import {
  ISO_DATE,
  KEY_DIGITS,
  redactSensitive,
  refuse,
} from './types.ts';

export const STUDYREPORT_PLAN_PROTOCOL = 'studyreport_save_v4' as const;
export const STUDYREPORT_PLAN_TTL_MS = ALIMTALK_PLAN_TTL_MS;

const SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * The 7 `#dailyForm` fields whose exact source is proven in the repository
 * (`specs/edu-ops/dailyrecord-alimtalk.md` R4/R11, `dayRecordDomBinding.ts`, `dayRecordReadProtocol.ts`,
 * `dailyReportAlimtalkProtocol.ts`, `academyHttpClient.ts`).
 */
export const PROVEN_DAILY_REPORT_FIELDS = [
  'reqCmd',
  'tutor_pri_no',
  'the_date',
  'report_seq',
  'stu_pri_no',
  'record_seq',
  'cm_seq',
] as const;

/**
 * The 7 `#dailyForm` fields whose exact LMS StudyReport window mapping is NOT proven by the repository.
 * `studyreport plan` refuses `report_field_needs_teacher` unless the caller supplies them via `--report-input`.
 */
export const UNVERIFIED_DAILY_REPORT_FIELDS = [
  'clg_name_out',
  'progress_class',
  'homework_rate',
  'daily_test',
  'today_homework',
  'word_delivere',
  'total_eval',
] as const;

export interface StudyReportRowSnapshot {
  lessonDate: string;
  teacherKey: string;
  studentKey: string;
  recordKey: string;
  membershipKey: string;
  reportState: 'not_created';
  fields: Record<DayRecordHistoryField, string>;
}

export interface StudyReportSavePlan {
  protocol: typeof STUDYREPORT_PLAN_PROTOCOL;
  planSha256: string;
  target: {
    tutorPriNo: string;
    reportDate: string;
    studentKey: string;
    recordKey: string;
    membershipKey: string;
    reportSeq: '0';
  };
  form: DailyReportFormPayload;
  fieldSources: {
    proven: readonly (typeof PROVEN_DAILY_REPORT_FIELDS)[number][];
    teacherSupplied: readonly (typeof UNVERIFIED_DAILY_REPORT_FIELDS)[number][];
  };
  rowSnapshotSha256: string;
  createdAt: string;
  expiresAt: string;
  writesAttempted: 0;
  automaticRetryAllowed: false;
}

export interface StudyReportPlanCommandInput {
  date: string;
  student: string;
  reportInputPath?: string;
  outPath?: string;
}

export interface StudyReportPlanCommandOutput {
  plan: StudyReportSavePlan;
  planSha256: string;
  form: DailyReportFormPayload;
  fieldSources: StudyReportSavePlan['fieldSources'];
  expiresAt: string;
  writesAttempted: 0;
  automaticRetryAllowed: false;
  savedToPath?: string;
  nextCommand: string;
}

export interface StudyReportSaveCommandInput {
  planPath: string;
  approve?: string;
}

export type StudyReportSaveCommandOutput =
  | {
      status: 'saved';
      effectStatus: 'confirmed';
      planSha256: string;
      reportSeq: string;
      reportDate: string;
      studentKey: string;
      recordKey: string;
      membershipKey: string;
      viewUrl: string;
      viewVerified: true;
      dailyRecordReadback: {
        verified: true;
        reportState: 'created';
        reportSeq: string;
      };
      writesAttempted: 1;
      alimtalkSent: false;
      automaticRetryAllowed: false;
      nextCommand: string;
      next: {
        gate: 'G4';
        command: string;
        note: string;
      };
    }
  | {
      status: 'unverified';
      effectStatus: 'uncertain';
      planSha256: string;
      reasonCode:
        | 'transport_uncertain'
        | 'daily_report_response_unreadable'
        | 'daily_report_save_failed'
        | 'daily_report_view_unverified'
        | 'studyreport_readback_unconfirmed';
      reportSeq: string | null;
      reportDate: string;
      studentKey: string;
      recordKey: string;
      membershipKey: string;
      viewUrl: string | null;
      viewVerified: boolean;
      dailyRecordReadback: {
        verified: false;
        reportState: string | null;
        reportSeq: string | null;
      };
      writesAttempted: 1;
      alimtalkSent: false;
      automaticRetryAllowed: false;
      readRowCommand: string;
    };

export interface StudyReportCommandRuntime {
  reader: ReaderRuntime | (() => ReaderRuntime);
  alimtalk: AlimtalkCommandRuntime;
}

function resolveReader(rt: StudyReportCommandRuntime): ReaderRuntime {
  return typeof rt.reader === 'function' ? rt.reader() : rt.reader;
}

export function computeStudyReportRowSnapshotSha256(snapshot: StudyReportRowSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

export function computeStudyReportPlanSha256(input: {
  form: DailyReportFormPayload;
  rowSnapshotSha256: string;
}): string {
  return sha256Hex(
    canonicalJson({
      protocol: STUDYREPORT_PLAN_PROTOCOL,
      tutorPriNo: input.form.tutor_pri_no,
      reportDate: input.form.the_date,
      studentKey: input.form.stu_pri_no,
      recordKey: input.form.record_seq,
      membershipKey: input.form.cm_seq,
      form: input.form,
      rowSnapshotSha256: input.rowSnapshotSha256,
    }),
  );
}

function extractRowFields(row: Record<string, unknown>): Record<DayRecordHistoryField, string> {
  const rawFields = Array.isArray(row.fields)
    ? (row.fields as Array<{ field?: unknown; value?: unknown }>)
    : [];
  const out = {} as Record<DayRecordHistoryField, string>;
  for (const field of DAY_RECORD_HISTORY_FIELDS) {
    const found = rawFields.find((entry) => entry && entry.field === field);
    out[field] = typeof found?.value === 'string' ? found.value : '';
  }
  return out;
}

/**
 * Selects the single DailyRecord row eligible for creating a new StudyReport (`report_seq = 0`).
 * Refuses: no record on date, multiple rows, already created (`study_report_already_created`),
 * missing control (`report_control_missing`), control drift (`report_target_drift`),
 * cross-teacher scope (`prior_teacher_scope_forbidden`), or unsaved/blank DailyRecord (`dailyrecord_not_saved`).
 */
export function selectStudyReportCreateTarget(
  drData: Record<string, unknown>,
  expectedTeacherKey: string,
  checked: readonly string[],
  options: { requireSavedFields?: boolean } = {},
): StudyReportRowSnapshot {
  const records = Array.isArray(drData.records) ? (drData.records as Record<string, unknown>[]) : [];
  const observed = records.filter((r) => r.recordStatus === 'observed');
  if (observed.length === 0) {
    const reason =
      typeof records[0]?.reasonCode === 'string' ? (records[0].reasonCode as string) : 'no_record_on_date';
    refuse(
      reason === 'prior_teacher_scope_forbidden' ? 'permission_block' : 'no_data',
      reason,
      checked,
      'The student has no DailyRecord row on this date for this teacher; check the date and student.',
    );
  }
  if (observed.length > 1) {
    refuse(
      'invalid_input',
      'report_target_ambiguous',
      checked,
      `The student has ${observed.length} DailyRecord rows on this date; creating a StudyReport requires a single unambiguous row.`,
    );
  }

  const row = observed[0]!;
  if (row.reportState === 'drift') {
    refuse(
      'parser_drift',
      'report_target_drift',
      checked,
      'The StudyReport control on the DayRecord page does not match its row; inspect the row in the LMS.',
    );
  }
  if (row.reportState === 'created') {
    refuse(
      'permission_block',
      'study_report_already_created',
      checked,
      'A StudyReport already exists for this DailyRecord row (updating an existing report is out of scope); run edu-ops alimtalk plan to plan parent delivery.',
    );
  }
  if (row.reportState !== 'not_created') {
    refuse(
      'parser_drift',
      'report_control_missing',
      checked,
      'The DailyRecord row has no StudyReport control on the DayRecord page; check the row in the LMS.',
    );
  }

  const resolvedStudent = (drData.student ?? {}) as Record<string, unknown>;
  const dates = Array.isArray(drData.dates) ? (drData.dates as string[]) : [];
  const studentKey = typeof resolvedStudent.studentKey === 'string' ? resolvedStudent.studentKey.trim() : '';
  const teacherKey = typeof row.teacherKey === 'string' ? row.teacherKey.trim() : '';
  const recordKey = typeof row.recordKey === 'string' ? row.recordKey.trim() : '';
  const membershipKey = typeof row.membershipKey === 'string' ? row.membershipKey.trim() : '';
  const lessonDate = typeof row.lessonDate === 'string' ? row.lessonDate.trim() : (dates[0] ?? '');

  if (teacherKey !== expectedTeacherKey) {
    refuse(
      'permission_block',
      'prior_teacher_scope_forbidden',
      checked,
      'StudyReport creation is strictly scoped to the signed-in teacher.',
    );
  }
  if (
    !KEY_DIGITS.test(studentKey) ||
    !KEY_DIGITS.test(teacherKey) ||
    !KEY_DIGITS.test(recordKey) ||
    !KEY_DIGITS.test(membershipKey) ||
    !ISO_DATE.test(lessonDate)
  ) {
    refuse(
      'parser_drift',
      'report_target_drift',
      checked,
      'The DailyRecord row keys are missing or malformed; inspect the row in the LMS.',
    );
  }

  const fields = extractRowFields(row);
  if (options.requireSavedFields !== false) {
    const blankRequired: string[] = [];
    if (!fields.attendance.trim()) blankRequired.push('attendance');
    if (!fields.progress.trim()) blankRequired.push('progress');
    if (blankRequired.length > 0) {
      refuse(
        'invalid_input',
        'dailyrecord_not_saved',
        [...checked, ...blankRequired],
        `The DailyRecord row is not yet saved (blank required fields: ${blankRequired.join(', ')}); save the DailyRecord via edu-ops dailyrecord draft / apply first.`,
      );
    }
  }

  return {
    lessonDate,
    teacherKey,
    studentKey,
    recordKey,
    membershipKey,
    reportState: 'not_created',
    fields,
  };
}

function normalizeOptionalStringKey(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string') return value.trim();
  return null;
}

function validateAndMergeReportInput(
  snapshot: StudyReportRowSnapshot,
  rawReportInput: Record<string, unknown> | undefined,
  checked: readonly string[],
): DailyReportFormPayload {
  const allowed = new Set<string>(DAILY_REPORT_FORM_FIELDS);
  if (rawReportInput) {
    for (const key of Object.keys(rawReportInput)) {
      if (!allowed.has(key)) {
        refuse(
          'invalid_input',
          'daily_report_form_invalid',
          [...checked, key],
          `Unknown #dailyForm field "${key}" in --report-input.`,
        );
      }
    }
  }

  const proven: Record<(typeof PROVEN_DAILY_REPORT_FIELDS)[number], string> = {
    reqCmd: DAILY_REPORT_SAVE_CMD,
    tutor_pri_no: snapshot.teacherKey,
    the_date: snapshot.lessonDate,
    report_seq: '0',
    stu_pri_no: snapshot.studentKey,
    record_seq: snapshot.recordKey,
    cm_seq: snapshot.membershipKey,
  };

  if (rawReportInput) {
    for (const field of PROVEN_DAILY_REPORT_FIELDS) {
      if (rawReportInput[field] === undefined) continue;
      const supplied = normalizeOptionalStringKey(rawReportInput[field]);
      if (field === 'report_seq') {
        if (supplied !== '' && supplied !== '0') {
          refuse(
            'invalid_input',
            'daily_report_form_invalid',
            [...checked, 'report_seq'],
            'studyreport plan only creates a new StudyReport (report_seq must be "0" or omitted; updating an existing report is out of scope).',
          );
        }
        continue;
      }
      if (supplied === null || supplied !== proven[field]) {
        refuse(
          'invalid_input',
          'daily_report_form_invalid',
          [...checked, field],
          `Field "${field}" in --report-input does not match the live DailyRecord row.`,
        );
      }
    }
  }

  const missingUnverified: string[] = [];
  for (const field of UNVERIFIED_DAILY_REPORT_FIELDS) {
    if (!rawReportInput || rawReportInput[field] === undefined) {
      missingUnverified.push(field);
    }
  }
  if (missingUnverified.length > 0) {
    refuse(
      'invalid_input',
      'report_field_needs_teacher',
      [...checked, ...missingUnverified],
      `Unverified #dailyForm fields cannot be guessed from the DailyRecord row (${missingUnverified.join(', ')}); supply them in a JSON file via --report-input <file>.`,
    );
  }

  const merged: DailyReportFormInput = {
    reqCmd: DAILY_REPORT_SAVE_CMD,
    tutor_pri_no: proven.tutor_pri_no,
    the_date: proven.the_date,
    report_seq: '0',
    stu_pri_no: proven.stu_pri_no,
    record_seq: proven.record_seq,
    cm_seq: proven.cm_seq,
    clg_name_out: rawReportInput!.clg_name_out as string,
    progress_class: rawReportInput!.progress_class as string,
    homework_rate: rawReportInput!.homework_rate as string,
    daily_test: rawReportInput!.daily_test as string,
    today_homework: rawReportInput!.today_homework as string,
    word_delivere: rawReportInput!.word_delivere as string,
    total_eval: rawReportInput!.total_eval as string,
  };

  return buildDailyReportForm(merged);
}

/**
 * `edu-ops studyreport plan`:
 * Forced live read of the student's DailyRecord row (0 writes), validates all 14 `#dailyForm` fields
 * with `report_seq = 0`, refuses unverified fields unless supplied via `--report-input`, and emits
 * a deterministic `planSha256` valid for 15 minutes.
 */
export async function runStudyReportPlan(
  rt: StudyReportCommandRuntime,
  input: StudyReportPlanCommandInput,
): Promise<StudyReportPlanCommandOutput> {
  const checked = ['studyreport plan'];
  try {
    const rawDate = input.date.trim();
    const rawStudent = input.student.trim();
    if (!rawDate || !rawStudent) {
      refuse(
        'invalid_input',
        'studyreport_plan_invalid',
        checked,
        'Pass --date <YYYY-MM-DD> and --student <name|key>.',
      );
    }

    // Read & pre-check --report-input JSON shape before any LMS read.
    let rawReportInput: Record<string, unknown> | undefined;
    if (input.reportInputPath !== undefined) {
      rawReportInput = readJsonObjectFile(input.reportInputPath, checked);
      const allowed = new Set<string>(DAILY_REPORT_FORM_FIELDS);
      for (const key of Object.keys(rawReportInput)) {
        if (!allowed.has(key)) {
          refuse(
            'invalid_input',
            'daily_report_form_invalid',
            [...checked, key],
            `Unknown #dailyForm field "${key}" in --report-input.`,
          );
        }
      }
    }

    const sel = parseStudentSelectorArg(rawStudent);
    const dr = await readDailyRecord(resolveReader(rt), { ...sel, date: rawDate, forWrite: true });
    const snapshot = selectStudyReportCreateTarget(
      dr.data as unknown as Record<string, unknown>,
      rt.alimtalk.principal.teacherKey,
      [...checked, 'dailyrecord get'],
      { requireSavedFields: true },
    );

    const form = validateAndMergeReportInput(snapshot, rawReportInput, checked);
    const rowSnapshotSha256 = computeStudyReportRowSnapshotSha256(snapshot);
    const planSha256 = computeStudyReportPlanSha256({ form, rowSnapshotSha256 });
    const nowMs = rt.alimtalk.now?.() ?? Date.now();

    const plan: StudyReportSavePlan = {
      protocol: STUDYREPORT_PLAN_PROTOCOL,
      planSha256,
      target: {
        tutorPriNo: form.tutor_pri_no,
        reportDate: form.the_date,
        studentKey: form.stu_pri_no,
        recordKey: form.record_seq,
        membershipKey: form.cm_seq,
        reportSeq: '0',
      },
      form,
      fieldSources: {
        proven: [...PROVEN_DAILY_REPORT_FIELDS],
        teacherSupplied: [...UNVERIFIED_DAILY_REPORT_FIELDS],
      },
      rowSnapshotSha256,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + STUDYREPORT_PLAN_TTL_MS).toISOString(),
      writesAttempted: 0,
      automaticRetryAllowed: false,
    };

    if (input.outPath) {
      writeFileSync(input.outPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
    }

    const nextCommand = `edu-ops studyreport save --plan ${input.outPath ?? '<plan-file>'} --approve ${planSha256}`;
    return redactSensitive({
      plan,
      planSha256,
      form: plan.form,
      fieldSources: plan.fieldSources,
      expiresAt: plan.expiresAt,
      writesAttempted: 0 as const,
      automaticRetryAllowed: false as const,
      ...(input.outPath ? { savedToPath: input.outPath } : {}),
      nextCommand,
    });
  } catch (error) {
    mapAlimtalkRefusal(error, checked);
  }
}

function loadAndVerifyPlan(
  planPath: string,
  approve: string | undefined,
  nowMs: number,
  expectedTeacherKey: string,
  checked: readonly string[],
): StudyReportSavePlan {
  // Fail-closed BEFORE any HTTP call when --approve is omitted or malformed.
  if (!approve || !SHA256_HEX.test(approve)) {
    throw new DailyReportAlimtalkRefusal('user_approval_required');
  }
  if (!planPath.trim()) {
    refuse(
      'invalid_input',
      'studyreport_plan_invalid',
      checked,
      'Pass --plan <file> from "edu-ops studyreport plan --out <file>".',
    );
  }

  const loaded = readJsonObjectFile(planPath, checked);
  if (
    loaded.protocol !== STUDYREPORT_PLAN_PROTOCOL ||
    typeof loaded.planSha256 !== 'string' ||
    !SHA256_HEX.test(loaded.planSha256) ||
    typeof loaded.expiresAt !== 'string' ||
    typeof loaded.rowSnapshotSha256 !== 'string' ||
    !SHA256_HEX.test(loaded.rowSnapshotSha256) ||
    !loaded.form ||
    typeof loaded.form !== 'object' ||
    Array.isArray(loaded.form) ||
    !loaded.target ||
    typeof loaded.target !== 'object' ||
    Array.isArray(loaded.target)
  ) {
    refuse('invalid_input', 'studyreport_plan_invalid', checked, 'Invalid StudyReport plan JSON file.');
  }

  let form: DailyReportFormPayload;
  try {
    form = buildDailyReportForm(loaded.form as DailyReportFormInput);
  } catch {
    refuse('invalid_input', 'studyreport_plan_invalid', checked, 'StudyReport plan contains an invalid #dailyForm payload.');
  }
  if (form.report_seq !== '0') {
    refuse(
      'invalid_input',
      'studyreport_plan_invalid',
      checked,
      'StudyReport save only creates new reports (report_seq must be "0").',
    );
  }

  const target = loaded.target as Record<string, unknown>;
  if (
    target.tutorPriNo !== form.tutor_pri_no ||
    target.reportDate !== form.the_date ||
    target.studentKey !== form.stu_pri_no ||
    target.recordKey !== form.record_seq ||
    target.membershipKey !== form.cm_seq ||
    target.reportSeq !== '0'
  ) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }

  const recomputed = computeStudyReportPlanSha256({
    form,
    rowSnapshotSha256: loaded.rowSnapshotSha256,
  });
  if (loaded.planSha256 !== recomputed || approve !== recomputed) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }

  const expiresMs = Date.parse(loaded.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    throw new DailyReportAlimtalkRefusal('approval_expired');
  }

  if (expectedTeacherKey !== form.tutor_pri_no) {
    refuse(
      'permission_block',
      'prior_teacher_scope_forbidden',
      checked,
      'StudyReport plan belongs to a different teacher key.',
    );
  }

  return {
    ...(loaded as unknown as StudyReportSavePlan),
    form,
  };
}

/**
 * Defense-in-depth wrapper over `DailyReportAlimtalkTransport` for `studyreport save`:
 * permits ONLY `SetDailyReportData` (at most 1 POST) and read-only `DailyReportView` GET.
 * Explicitly forbids `postJson` and any `/alimtalk/` route so `studyreport save` can never send,
 * schedule, or cancel an Alimtalk.
 */
function guardStudyReportSaveTransport(inner: DailyReportAlimtalkTransport): {
  transport: DailyReportAlimtalkTransport;
  wasPostDispatched: () => boolean;
} {
  let postCount = 0;
  const transport: DailyReportAlimtalkTransport = {
    requireFreshAuth: () => inner.requireFreshAuth(),
    async get(path: string): Promise<HttpResponseLike> {
      const parsed = new URL(path, 'https://dc.gang-a.kr');
      if (
        parsed.pathname !== COURSE_COMMON_SERVLET_PATH ||
        parsed.searchParams.get('reqCmd') !== DAILY_REPORT_VIEW_CMD
      ) {
        refuse(
          'permission_block',
          'write_forbidden',
          [parsed.pathname],
          'studyreport save only allows read-only DailyReportView preview GETs.',
        );
      }
      return inner.get(path);
    },
    async postForm(
      path: string,
      body: string,
      headers: Readonly<Record<string, string>>,
    ): Promise<HttpResponseLike> {
      const params = new URLSearchParams(body);
      if (path !== COURSE_COMMON_SERVLET_PATH || params.get('reqCmd') !== DAILY_REPORT_SAVE_CMD) {
        refuse(
          'permission_block',
          'write_forbidden',
          [path],
          'studyreport save only allows CourseCommonServlet SetDailyReportData.',
        );
      }
      if (postCount > 0) {
        refuse(
          'permission_block',
          'write_forbidden',
          [path],
          'studyreport save permits at most one SetDailyReportData POST with 0 automatic retries.',
        );
      }
      postCount++;
      return inner.postForm(path, body, headers);
    },
    async postJson(path: string): Promise<HttpResponseLike> {
      refuse(
        'permission_block',
        'write_forbidden',
        [path],
        'studyreport save never sends, schedules, or cancels an Alimtalk.',
      );
    },
  };
  return {
    transport,
    wasPostDispatched: () => postCount > 0,
  };
}

function readRowHint(studentKey: string, reportDate: string): string {
  return `edu-ops dailyrecord get ${studentKey} --date ${reportDate} --for-write`;
}

function alimtalkPlanNextCommand(studentKey: string, reportDate: string): string {
  return `edu-ops alimtalk plan --date ${reportDate} --student ${studentKey} --out <file>`;
}

/**
 * `edu-ops studyreport save`:
 * Verifies `--approve <planSha256>` and 15m expiry with 0 HTTP calls, re-reads the live DailyRecord row
 * and refuses on drift or already-created report, opens a fresh write session (`withAlimtalkTransport('write')`),
 * calls `saveDailyReport` (`SetDailyReportData` + `DailyReportView`) ONCE with 0 automatic retries,
 * and confirms live `DailyRecord` readback (`reportState: 'created'` and matching positive `reportSeq`).
 * Sends NOTHING to parents.
 */
export async function runStudyReportSave(
  rt: StudyReportCommandRuntime,
  input: StudyReportSaveCommandInput,
): Promise<StudyReportSaveCommandOutput> {
  const checked = ['studyreport save'];
  try {
    const clock = rt.alimtalk.now ?? Date.now;
    const plan = loadAndVerifyPlan(
      input.planPath,
      input.approve,
      clock(),
      rt.alimtalk.principal.teacherKey,
      checked,
    );
    const { form } = plan;

    // Pre-write live DailyRecord re-read: refuse drift or already-created before opening write session.
    const preRead = await readDailyRecord(resolveReader(rt), {
      studentKey: form.stu_pri_no,
      date: form.the_date,
      forWrite: true,
    });
    const currentSnapshot = selectStudyReportCreateTarget(
      preRead.data as unknown as Record<string, unknown>,
      rt.alimtalk.principal.teacherKey,
      [...checked, 'dailyrecord get'],
      { requireSavedFields: true },
    );
    const currentRowSnapshotSha256 = computeStudyReportRowSnapshotSha256(currentSnapshot);
    if (
      currentSnapshot.recordKey !== form.record_seq ||
      currentSnapshot.membershipKey !== form.cm_seq ||
      currentSnapshot.teacherKey !== form.tutor_pri_no ||
      currentSnapshot.lessonDate !== form.the_date ||
      currentRowSnapshotSha256 !== plan.rowSnapshotSha256
    ) {
      refuse(
        'invalid_input',
        'report_target_drift',
        [...checked, 'dailyrecord get'],
        'The DailyRecord row changed since studyreport plan was created; re-run studyreport plan and obtain fresh teacher approval. Nothing was written.',
      );
    }

    // Re-check expiry immediately before opening the write session.
    if (clock() > Date.parse(plan.expiresAt)) {
      throw new DailyReportAlimtalkRefusal('approval_expired');
    }

    const readRowCommand = readRowHint(form.stu_pri_no, form.the_date);
    let postDispatched = false;
    let saveResult: SaveDailyReportResult;
    try {
      saveResult = await withAlimtalkTransport(rt.alimtalk, 'write', async (rawTransport) => {
        const guarded = guardStudyReportSaveTransport(rawTransport);
        try {
          return await saveDailyReport(guarded.transport, form, { verifyView: true });
        } finally {
          postDispatched = guarded.wasPostDispatched();
        }
      });
    } catch (error) {
      // If SetDailyReportData POST was already dispatched, effect is unknown: report unverified, NEVER retry.
      if (postDispatched) {
        const reasonCode =
          error instanceof DailyReportAlimtalkRefusal &&
          (error.code === 'daily_report_response_unreadable' || error.code === 'daily_report_save_failed')
            ? error.code
            : 'transport_uncertain';
        return redactSensitive({
          status: 'unverified' as const,
          effectStatus: 'uncertain' as const,
          planSha256: plan.planSha256,
          reasonCode,
          reportSeq: null,
          reportDate: form.the_date,
          studentKey: form.stu_pri_no,
          recordKey: form.record_seq,
          membershipKey: form.cm_seq,
          viewUrl: null,
          viewVerified: false,
          dailyRecordReadback: {
            verified: false as const,
            reportState: null,
            reportSeq: null,
          },
          writesAttempted: 1 as const,
          alimtalkSent: false as const,
          automaticRetryAllowed: false as const,
          readRowCommand,
        });
      }
      throw error;
    }

    if (saveResult.status !== 'saved' || !saveResult.viewVerified) {
      const reasonCode =
        saveResult.status === 'uncertain' ? saveResult.reasonCode : 'daily_report_view_unverified';
      return redactSensitive({
        status: 'unverified' as const,
        effectStatus: 'uncertain' as const,
        planSha256: plan.planSha256,
        reasonCode,
        reportSeq: saveResult.reportSeq,
        reportDate: form.the_date,
        studentKey: form.stu_pri_no,
        recordKey: form.record_seq,
        membershipKey: form.cm_seq,
        viewUrl: saveResult.viewUrl,
        viewVerified: false,
        dailyRecordReadback: {
          verified: false as const,
          reportState: null,
          reportSeq: null,
        },
        writesAttempted: 1 as const,
        alimtalkSent: false as const,
        automaticRetryAllowed: false as const,
        readRowCommand,
      });
    }

    // Post-save live DailyRecord readback: confirm reportState === 'created' and matching positive reportSeq.
    let readbackState: string | null = null;
    let readbackSeq: string | null = null;
    let dailyRecordConfirmed = false;
    try {
      const postRead = await readDailyRecord(resolveReader(rt), {
        studentKey: form.stu_pri_no,
        date: form.the_date,
        forWrite: true,
      });
      const postRecords = Array.isArray(postRead.data.records)
        ? (postRead.data.records as Record<string, unknown>[])
        : [];
      const matchingRow = postRecords.find(
        (r) =>
          r.recordStatus === 'observed' &&
          r.recordKey === form.record_seq &&
          r.membershipKey === form.cm_seq,
      );
      if (matchingRow) {
        readbackState = typeof matchingRow.reportState === 'string' ? matchingRow.reportState : null;
        readbackSeq = typeof matchingRow.reportSeq === 'string' ? matchingRow.reportSeq : null;
        dailyRecordConfirmed =
          readbackState === 'created' &&
          readbackSeq !== null &&
          KEY_DIGITS.test(readbackSeq) &&
          readbackSeq === saveResult.reportSeq;
      }
    } catch {
      dailyRecordConfirmed = false;
    }

    if (!dailyRecordConfirmed) {
      return redactSensitive({
        status: 'unverified' as const,
        effectStatus: 'uncertain' as const,
        planSha256: plan.planSha256,
        reasonCode: 'studyreport_readback_unconfirmed' as const,
        reportSeq: saveResult.reportSeq,
        reportDate: form.the_date,
        studentKey: form.stu_pri_no,
        recordKey: form.record_seq,
        membershipKey: form.cm_seq,
        viewUrl: saveResult.viewUrl,
        viewVerified: true,
        dailyRecordReadback: {
          verified: false as const,
          reportState: readbackState,
          reportSeq: readbackSeq,
        },
        writesAttempted: 1 as const,
        alimtalkSent: false as const,
        automaticRetryAllowed: false as const,
        readRowCommand,
      });
    }

    const nextCommand = alimtalkPlanNextCommand(form.stu_pri_no, form.the_date);
    return redactSensitive({
      status: 'saved' as const,
      effectStatus: 'confirmed' as const,
      planSha256: plan.planSha256,
      reportSeq: saveResult.reportSeq,
      reportDate: form.the_date,
      studentKey: form.stu_pri_no,
      recordKey: form.record_seq,
      membershipKey: form.cm_seq,
      viewUrl: saveResult.viewUrl,
      viewVerified: true as const,
      dailyRecordReadback: {
        verified: true as const,
        reportState: 'created' as const,
        reportSeq: saveResult.reportSeq,
      },
      writesAttempted: 1 as const,
      alimtalkSent: false as const,
      automaticRetryAllowed: false as const,
      nextCommand,
      next: {
        gate: 'G4' as const,
        command: nextCommand,
        note: 'Alimtalk sending stays a separate teacher approval; nothing was sent to parents.',
      },
    });
  } catch (error) {
    mapAlimtalkRefusal(error, checked);
  }
}
