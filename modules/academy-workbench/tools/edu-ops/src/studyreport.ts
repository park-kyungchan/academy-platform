import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  ACADEMY_ORIGIN,
  StaleSessionError,
  executeWithOwnerSession,
  isStaleSessionResponse,
  sourceDomParser,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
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
  type DailyReportFormField,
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
import { JOURNAL_HTTP_SOURCE_CONTRACT } from '../../../../../apps/academy/dc-gang-a/src/lms/lessonJournalHttp.ts';
import {
  mapAlimtalkRefusal,
  readJsonObjectFile,
  withAlimtalkTransport,
  type AlimtalkCommandRuntime,
} from './alimtalk.ts';
import {
  createGuardedReadTransport,
  parseStudentSelectorArg,
  readDailyRecord,
  type ReaderRuntime,
} from './readers.ts';
import {
  ISO_DATE,
  KEY_DIGITS,
  executeInStrictReadMode,
  guardReadOnlyRequest,
  redactSensitive,
  refuse,
  resolveDateInput,
} from './types.ts';

export const STUDYREPORT_PLAN_PROTOCOL = 'studyreport_save_v4' as const;
export const STUDYREPORT_PLAN_TTL_MS = ALIMTALK_PLAN_TTL_MS;
export const DAILY_REPORT_WINDOW_CMD = 'DailyReport' as const;
export const STUDYREPORT_BRANCH_CACHE_PROTOCOL = 'studyreport_branch_v1' as const;
export const STUDYREPORT_BRANCH_CACHE_FILENAME = 'studyreport-branch.json' as const;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_DAILY_REPORT_HTML_BYTES = 2 * 1024 * 1024;
// eslint-disable-next-line no-control-regex
const CTRL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LOGIN_HTML_RE =
  /normal_session_error\.jsp|popup_session_error\.jsp|webUserPass|세션이\s*만료|<input\b[^>]*type\s*=\s*["']?password/i;

/**
 * The 7 `#dailyForm` identity/protocol fields whose exact source is proven in the repository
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
 * The 3 `#dailyForm` text fields observed verbatim from the DailyRecord row in a real teacher-created
 * StudyReport (`progress_class == progress`, `today_homework == homework`, `word_delivere == lessonMemo`).
 */
export const ROW_VERBATIM_DAILY_REPORT_FIELDS = [
  'progress_class',
  'today_homework',
  'word_delivere',
] as const;

/**
 * The 2 `#dailyForm` assessment fields whose wire text is a shorter rendering than the DayRecord radio
 * labels (`lessonJournalHttp.ts:16-17`). ONLY codes actually observed in a real saved `#dailyForm` are
 * prefilled; every other code is refused (`report_field_needs_teacher`) rather than guessed.
 */
export const OBSERVED_HOMEWORK_RATE_TEXT: Readonly<Record<string, string>> = {
  '4': 'A',
};

export const OBSERVED_DAILY_TEST_TEXT: Readonly<Record<string, string>> = {
  '0': '미실시',
};

/**
 * `total_eval` `<select>` options observed in the LMS StudyReport window (`0` = `'-선택-'`, nothing chosen).
 * The teacher MUST choose `1`..`4` explicitly every time; `0`, blank, and ungrounded values are refused.
 */
export const STUDYREPORT_TOTAL_EVAL_OPTIONS = {
  '1': 'A+',
  '2': 'A',
  '3': 'B',
  '4': 'C',
} as const;

export type StudyReportTotalEvalCode = keyof typeof STUDYREPORT_TOTAL_EVAL_OPTIONS;

export interface StudyReportTotalEvalSelection {
  code: StudyReportTotalEvalCode;
  label: (typeof STUDYREPORT_TOTAL_EVAL_OPTIONS)[StudyReportTotalEvalCode];
}

export type StudyReportFieldSourceKind =
  | 'protocol_fixed'
  | 'row_identity'
  | 'row_verbatim'
  | 'row_observed_code'
  | 'daily_report_html'
  | 'daily_report_window_live'
  | 'cached_daily_report_window'
  | 'teacher_flag'
  | 'teacher_input';

export interface StudyReportRowSnapshot {
  lessonDate: string;
  teacherKey: string;
  studentKey: string;
  recordKey: string;
  membershipKey: string;
  reportState: 'not_created';
  fields: Record<DayRecordHistoryField, string>;
}

export interface StudyReportCreatedRowTarget {
  lessonDate: string;
  teacherKey: string;
  studentKey: string;
  recordKey: string;
  membershipKey: string;
  reportSeq: string;
}

export interface StudyReportFieldSources {
  byField: Record<DailyReportFormField, StudyReportFieldSourceKind>;
  proven: DailyReportFormField[];
  teacherSupplied: DailyReportFormField[];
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
  totalEval: StudyReportTotalEvalSelection;
  fieldSources: StudyReportFieldSources;
  rowSnapshotSha256: string;
  createdAt: string;
  expiresAt: string;
  writesAttempted: 0;
  automaticRetryAllowed: false;
}

export interface StudyReportPlanCommandInput {
  date: string;
  student: string;
  totalEval?: string;
  reportInputPath?: string;
  clgFromHtmlPath?: string;
  clgFromDate?: string;
  clgFromStudent?: string;
  outPath?: string;
}

export interface StudyReportPlanCommandOutput {
  plan: StudyReportSavePlan;
  planSha256: string;
  form: DailyReportFormPayload;
  totalEval: StudyReportTotalEvalSelection;
  fieldSources: StudyReportFieldSources;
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
  /** Host-private store directory holding the per-`collegeKey` branch cache (`studyreport-branch.json`, 0600). */
  storeDir?: string;
}

interface BranchCacheEntry {
  clgNameOut: string;
  sourceReportSeq: string;
  observedAt: string;
  sourceKind: 'daily_report_html' | 'daily_report_window_live';
}

interface BranchCacheFile {
  protocol: typeof STUDYREPORT_BRANCH_CACHE_PROTOCOL;
  branches: Record<string, BranchCacheEntry>;
}

function resolveReader(rt: StudyReportCommandRuntime): ReaderRuntime {
  return typeof rt.reader === 'function' ? rt.reader() : rt.reader;
}

export function computeStudyReportRowSnapshotSha256(snapshot: StudyReportRowSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

/**
 * Computes the approval digest bound into `studyreport save --approve <planSha256>`.
 * Includes `expiresAt` so editing the expiry in a saved plan JSON invalidates the approval
 * (`approval_plan_mismatch`, 0 HTTP calls), matching `dailyrecord-g3.ts` (`draftSha256`).
 */
export function computeStudyReportPlanSha256(input: {
  form: DailyReportFormPayload;
  rowSnapshotSha256: string;
  expiresAt: string;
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
      expiresAt: input.expiresAt,
    }),
  );
}

/**
 * Parses and validates the teacher's explicit `total_eval` choice (`1`=A+, `2`=A, `3`=B, `4`=C).
 * Accepts wire codes `'1'..'4'` or grade labels `'A+' | 'A⁺' | 'A' | 'B' | 'C'` (case-insensitive).
 * Refuses `'0'` (`'-선택-'`), blank, or any ungrounded value with `daily_report_form_invalid`.
 */
export function parseStudyReportTotalEval(
  raw: unknown,
  checked: readonly string[],
): StudyReportTotalEvalSelection {
  let token: string | null = null;
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
    token = String(raw);
  } else if (typeof raw === 'string') {
    token = raw.trim();
  }
  if (token !== null) {
    const upper = token.toUpperCase();
    if (upper === '1' || upper === 'A+' || upper === 'A⁺') {
      return { code: '1', label: STUDYREPORT_TOTAL_EVAL_OPTIONS['1'] };
    }
    if (upper === '2' || upper === 'A') {
      return { code: '2', label: STUDYREPORT_TOTAL_EVAL_OPTIONS['2'] };
    }
    if (upper === '3' || upper === 'B') {
      return { code: '3', label: STUDYREPORT_TOTAL_EVAL_OPTIONS['3'] };
    }
    if (upper === '4' || upper === 'C') {
      return { code: '4', label: STUDYREPORT_TOTAL_EVAL_OPTIONS['4'] };
    }
  }
  refuse(
    'invalid_input',
    'daily_report_form_invalid',
    [...checked, 'total_eval'],
    'total_eval requires an explicit teacher choice from the StudyReport select options: 1 (A+), 2 (A), 3 (B), or 4 (C). Value 0 (-선택-), blank, or free text is refused.',
  );
}

/**
 * Builds the exact `onDailyReport` StudyReport window path for an EXISTING report (`report_seq > 0` only).
 * Refuses `report_seq = 0` or malformed keys before any request can be constructed.
 */
export function buildDailyReportWindowPath(
  params: {
    tutorPriNo: string;
    theDate: string;
    reportSeq: string;
    stuPriNo: string;
    recordSeq: string;
    cmSeq: string;
  },
  checked: readonly string[] = ['studyreport plan'],
): string {
  if (
    !KEY_DIGITS.test(params.tutorPriNo) ||
    !ISO_DATE.test(params.theDate) ||
    !KEY_DIGITS.test(params.reportSeq) ||
    !KEY_DIGITS.test(params.stuPriNo) ||
    !KEY_DIGITS.test(params.recordSeq) ||
    !KEY_DIGITS.test(params.cmSeq)
  ) {
    refuse(
      'invalid_input',
      'studyreport_branch_unverified',
      checked,
      'Reading a StudyReport window for clg_name_out requires positive numeric keys (existing report_seq > 0) and an ISO date; report_seq 0 is forbidden.',
    );
  }
  const query = new URLSearchParams({
    reqCmd: DAILY_REPORT_WINDOW_CMD,
    tutor_pri_no: params.tutorPriNo,
    the_date: params.theDate,
    report_seq: params.reportSeq,
    stu_pri_no: params.stuPriNo,
    record_seq: params.recordSeq,
    cm_seq: params.cmSeq,
  });
  return `${COURSE_COMMON_SERVLET_PATH}?${query.toString()}`;
}

function validateClgNameOutText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.trim().length === 0 || value.length > 120 || CTRL_CHARS.test(value)) return null;
  return value;
}

/**
 * Extracts ONLY `clg_name_out` (and verifies `report_seq > 0` and optional `tutor_pri_no`) from a real
 * LMS StudyReport window HTML document (`#dailyForm`). Never reads or returns any student text.
 */
export function extractClgNameOutFromDailyReportHtml(
  html: string,
  options: {
    expectedTeacherKey?: string;
    expectedReportSeq?: string;
    causeClass?: 'invalid_input' | 'parser_drift';
    checked?: readonly string[];
  } = {},
): { clgNameOut: string; reportSeq: string } {
  const checked = options.checked ?? ['studyreport plan', 'clg_name_out'];
  const causeClass = options.causeClass ?? 'invalid_input';
  if (Buffer.byteLength(html, 'utf8') > MAX_DAILY_REPORT_HTML_BYTES) {
    refuse(causeClass, 'studyreport_branch_unverified', checked, 'StudyReport HTML exceeded 2 MB safety cap.');
  }
  if (LOGIN_HTML_RE.test(html)) {
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }

  const doc = sourceDomParser.parseFromString(html, 'text/html');
  const form = doc.querySelector('form#dailyForm') ?? doc.querySelector('form[name="dailyForm"]');
  if (!form) {
    refuse(
      causeClass,
      'studyreport_branch_unverified',
      checked,
      'StudyReport HTML does not contain #dailyForm; pass an existing StudyReport window saved by edu-ops studyreport view.',
    );
  }

  const readUniqueControlValue = (name: string): string | null => {
    const matches = [...form.querySelectorAll(`[name="${name}"]`)];
    if (matches.length !== 1) return null;
    const el = matches[0]!;
    const attrVal = el.getAttribute('value');
    if (attrVal !== null) return attrVal;
    return typeof (el as HTMLInputElement).value === 'string' ? (el as HTMLInputElement).value : '';
  };

  const reportSeqRaw = readUniqueControlValue('report_seq')?.trim() ?? '';
  if (!KEY_DIGITS.test(reportSeqRaw)) {
    refuse(
      causeClass,
      'studyreport_branch_unverified',
      checked,
      'StudyReport #dailyForm must belong to an existing report (positive numeric report_seq > 0); report_seq 0 is forbidden.',
    );
  }
  if (options.expectedReportSeq && reportSeqRaw !== options.expectedReportSeq) {
    refuse(
      causeClass,
      'studyreport_branch_unverified',
      checked,
      'StudyReport #dailyForm report_seq did not match the requested existing report.',
    );
  }

  const tutorRaw = readUniqueControlValue('tutor_pri_no')?.trim() ?? '';
  if (options.expectedTeacherKey) {
    if (!KEY_DIGITS.test(tutorRaw)) {
      refuse(
        causeClass,
        'studyreport_branch_unverified',
        checked,
        'StudyReport #dailyForm is missing a valid tutor_pri_no field.',
      );
    }
    if (tutorRaw !== options.expectedTeacherKey) {
      refuse(
        'permission_block',
        'prior_teacher_scope_forbidden',
        checked,
        'StudyReport #dailyForm belongs to a different teacher key.',
      );
    }
  }

  const clgRaw = readUniqueControlValue('clg_name_out');
  const clgNameOut = validateClgNameOutText(clgRaw);
  if (!clgNameOut) {
    refuse(
      causeClass,
      'studyreport_branch_unverified',
      checked,
      'StudyReport #dailyForm is missing a valid non-empty clg_name_out field.',
    );
  }

  return { clgNameOut, reportSeq: reportSeqRaw };
}

export function studyReportBranchCachePath(storeDir: string): string {
  return join(storeDir, STUDYREPORT_BRANCH_CACHE_FILENAME);
}

function readBranchCacheFile(storeDir: string): BranchCacheFile | null {
  const path = studyReportBranchCachePath(storeDir);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BranchCacheFile>;
    if (
      !parsed ||
      parsed.protocol !== STUDYREPORT_BRANCH_CACHE_PROTOCOL ||
      !parsed.branches ||
      typeof parsed.branches !== 'object' ||
      Array.isArray(parsed.branches)
    ) {
      return null;
    }
    return parsed as BranchCacheFile;
  } catch {
    return null;
  }
}

export function readCachedBranchClgNameOut(
  storeDir: string | undefined,
  collegeKey: string,
): BranchCacheEntry | null {
  if (!storeDir || !KEY_DIGITS.test(collegeKey)) return null;
  const cache = readBranchCacheFile(storeDir);
  if (!cache || !Object.hasOwn(cache.branches, collegeKey)) return null;
  const entry = cache.branches[collegeKey];
  if (!entry || typeof entry !== 'object') return null;
  const validName = validateClgNameOutText(entry.clgNameOut);
  if (!validName || typeof entry.sourceReportSeq !== 'string' || !KEY_DIGITS.test(entry.sourceReportSeq)) {
    return null;
  }
  return {
    clgNameOut: validName,
    sourceReportSeq: entry.sourceReportSeq,
    observedAt: typeof entry.observedAt === 'string' ? entry.observedAt : '',
    sourceKind:
      entry.sourceKind === 'daily_report_window_live' ? 'daily_report_window_live' : 'daily_report_html',
  };
}

export function writeCachedBranchClgNameOut(
  storeDir: string | undefined,
  input: {
    collegeKey: string;
    clgNameOut: string;
    sourceReportSeq: string;
    observedAt: string;
    sourceKind: 'daily_report_html' | 'daily_report_window_live';
  },
): void {
  if (!storeDir || !KEY_DIGITS.test(input.collegeKey)) return;
  const validName = validateClgNameOutText(input.clgNameOut);
  if (!validName || !KEY_DIGITS.test(input.sourceReportSeq)) return;

  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const targetPath = studyReportBranchCachePath(storeDir);
  try {
    const st = lstatSync(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const existing = readBranchCacheFile(storeDir);
  const next: BranchCacheFile = {
    protocol: STUDYREPORT_BRANCH_CACHE_PROTOCOL,
    branches: {
      ...(existing?.branches ?? {}),
      [input.collegeKey]: {
        clgNameOut: validName,
        sourceReportSeq: input.sourceReportSeq,
        observedAt: input.observedAt,
        sourceKind: input.sourceKind,
      },
    },
  };
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmpPath, targetPath);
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

/**
 * Selects an existing CREATED StudyReport row (`report_seq > 0`) on `--clg-from-date` for one-time
 * read-only `clg_name_out` discovery. Never selects `report_seq = 0`.
 */
export function selectStudyReportCreatedTarget(
  drData: Record<string, unknown>,
  expectedTeacherKey: string,
  checked: readonly string[],
): StudyReportCreatedRowTarget {
  const records = Array.isArray(drData.records) ? (drData.records as Record<string, unknown>[]) : [];
  const observed = records.filter((r) => r.recordStatus === 'observed');
  if (observed.length === 0) {
    const reason =
      typeof records[0]?.reasonCode === 'string' ? (records[0].reasonCode as string) : 'no_record_on_date';
    refuse(
      reason === 'prior_teacher_scope_forbidden' ? 'permission_block' : 'no_data',
      reason,
      checked,
      'No DailyRecord row on --clg-from-date for this student and teacher; choose a date with an existing StudyReport.',
    );
  }
  if (observed.some((r) => r.reportState === 'drift')) {
    refuse(
      'parser_drift',
      'report_target_drift',
      checked,
      'The StudyReport control on --clg-from-date does not match its row; inspect the row in the LMS.',
    );
  }

  const created = observed.filter(
    (r) => r.reportState === 'created' && typeof r.reportSeq === 'string' && KEY_DIGITS.test(r.reportSeq),
  );
  if (created.length === 0) {
    if (observed.some((r) => r.reportState === 'not_created')) {
      refuse(
        'no_data',
        'study_report_not_created',
        checked,
        'The DailyRecord row on --clg-from-date has no created StudyReport (report_seq 0); opening report_seq 0 is forbidden. Choose a date with an already-created StudyReport.',
      );
    }
    refuse(
      'parser_drift',
      'report_control_missing',
      checked,
      'The DailyRecord row on --clg-from-date has no StudyReport control.',
    );
  }
  const distinctSeqs = [...new Set(created.map((r) => String(r.reportSeq)))];
  if (distinctSeqs.length > 1) {
    refuse(
      'invalid_input',
      'report_target_ambiguous',
      checked,
      'Multiple distinct created StudyReports exist on --clg-from-date; pass --clg-from-html from studyreport view instead.',
    );
  }

  const row = created[0]!;
  const resolvedStudent = (drData.student ?? {}) as Record<string, unknown>;
  const dates = Array.isArray(drData.dates) ? (drData.dates as string[]) : [];
  const studentKey = typeof resolvedStudent.studentKey === 'string' ? resolvedStudent.studentKey.trim() : '';
  const teacherKey = typeof row.teacherKey === 'string' ? row.teacherKey.trim() : '';
  const recordKey = typeof row.recordKey === 'string' ? row.recordKey.trim() : '';
  const membershipKey = typeof row.membershipKey === 'string' ? row.membershipKey.trim() : '';
  const lessonDate = typeof row.lessonDate === 'string' ? row.lessonDate.trim() : (dates[0] ?? '');
  const reportSeq = String(row.reportSeq).trim();

  if (teacherKey !== expectedTeacherKey) {
    refuse(
      'permission_block',
      'prior_teacher_scope_forbidden',
      checked,
      'Reading an existing StudyReport window for clg_name_out is strictly scoped to the signed-in teacher.',
    );
  }
  if (
    !KEY_DIGITS.test(studentKey) ||
    !KEY_DIGITS.test(teacherKey) ||
    !KEY_DIGITS.test(recordKey) ||
    !KEY_DIGITS.test(membershipKey) ||
    !KEY_DIGITS.test(reportSeq) ||
    !ISO_DATE.test(lessonDate)
  ) {
    refuse(
      'parser_drift',
      'report_target_drift',
      checked,
      'The existing DailyRecord row keys on --clg-from-date are missing or malformed.',
    );
  }

  return {
    lessonDate,
    teacherKey,
    studentKey,
    recordKey,
    membershipKey,
    reportSeq,
  };
}

/**
 * Fetches ONE existing StudyReport window (`reqCmd=DailyReport`, strictly `report_seq > 0`)
 * through `executeInStrictReadMode` + `guardReadOnlyRequest` (0 writes, 0 automatic retries)
 * and extracts ONLY `clg_name_out` from `#dailyForm`.
 */
async function fetchClgNameOutFromExistingReport(
  rt: StudyReportCommandRuntime,
  seedRow: StudyReportCreatedRowTarget,
  checked: readonly string[],
): Promise<{ clgNameOut: string; reportSeq: string }> {
  const windowPath = buildDailyReportWindowPath(
    {
      tutorPriNo: seedRow.teacherKey,
      theDate: seedRow.lessonDate,
      reportSeq: seedRow.reportSeq,
      stuPriNo: seedRow.studentKey,
      recordSeq: seedRow.recordKey,
      cmSeq: seedRow.membershipKey,
    },
    checked,
  );
  const parsedUrl = new URL(windowPath, ACADEMY_ORIGIN);

  const response = await executeInStrictReadMode(async () => {
    if (rt.alimtalk.alimtalkTransport && !rt.alimtalk.transport) {
      guardReadOnlyRequest(parsedUrl.href, { method: 'GET' });
      const raw = await rt.alimtalk.alimtalkTransport.get(windowPath);
      if (Buffer.byteLength(raw.body, 'utf8') > MAX_DAILY_REPORT_HTML_BYTES) {
        refuse('parser_drift', 'studyreport_branch_unverified', checked, 'StudyReport window exceeded 2 MB safety cap.');
      }
      if (
        isStaleSessionResponse(
          { status: raw.status, headers: new Headers() },
          raw.body,
          { cookieRequired: true, allowHttp500Stale: true },
        )
      ) {
        throw new StaleSessionError('studyreport_branch_stale_session');
      }
      return raw;
    }

    const { transport: guardedTransport } = createGuardedReadTransport(rt.alimtalk.transport ?? fetch);
    return executeWithOwnerSession({
      mode: 'read',
      principal: rt.alimtalk.principal,
      credential: rt.alimtalk.credential,
      transport: guardedTransport,
      sessionCache: null,
      noSessionCache: true,
      run: async (client) => {
        const session = client.exportSessionCookie();
        if (!session) {
          throw new DailyReportAlimtalkRefusal('authentication_required');
        }
        const init: RequestInit = {
          method: 'GET',
          headers: {
            Cookie: `JSESSIONID=${session.jsessionId}`,
            Origin: ACADEMY_ORIGIN,
            Referer: `${ACADEMY_ORIGIN}/c_login.jsp`,
          },
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(20000),
        };
        guardReadOnlyRequest(parsedUrl.href, init);
        const resp = await guardedTransport(parsedUrl.href, init);
        const body = await resp.text();
        if (Buffer.byteLength(body, 'utf8') > MAX_DAILY_REPORT_HTML_BYTES) {
          refuse('parser_drift', 'studyreport_branch_unverified', checked, 'StudyReport window exceeded 2 MB safety cap.');
        }
        if (isStaleSessionResponse(resp, body, { cookieRequired: true, allowHttp500Stale: true })) {
          client.close();
          throw new StaleSessionError('studyreport_branch_stale_session');
        }
        return { status: resp.status, body };
      },
    });
  });

  if (response.status < 200 || response.status >= 300) {
    refuse(
      'parser_drift',
      'studyreport_branch_unverified',
      checked,
      `Guarded DailyReport window GET returned HTTP ${response.status}.`,
    );
  }

  return extractClgNameOutFromDailyReportHtml(response.body, {
    expectedTeacherKey: rt.alimtalk.principal.teacherKey,
    expectedReportSeq: seedRow.reportSeq,
    causeClass: 'parser_drift',
    checked,
  });
}

function normalizeOptionalStringKey(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string') return value.trim();
  return null;
}

function assessmentLabelHint(
  field: 'previousHomeworkAssessment' | 'dailyTestAssessment',
  code: string,
): string {
  const table =
    field === 'previousHomeworkAssessment'
      ? JOURNAL_HTTP_SOURCE_CONTRACT.assessmentLabels.homework_radio
      : JOURNAL_HTTP_SOURCE_CONTRACT.assessmentLabels.daily_test_radio;
  if (Object.hasOwn(table, code)) {
    return ` [${(table as Readonly<Record<string, string>>)[code]}]`;
  }
  return '';
}

function buildPrefilledForm(params: {
  snapshot: StudyReportRowSnapshot;
  rawReportInput: Record<string, unknown> | undefined;
  flagTotalEval: StudyReportTotalEvalSelection | undefined;
  resolvedBranch: { clgNameOut: string; sourceKind: 'daily_report_html' | 'daily_report_window_live' | 'cached_daily_report_window' } | undefined;
  explicitBranchSource: boolean;
  checked: readonly string[];
}): {
  form: DailyReportFormPayload;
  totalEval: StudyReportTotalEvalSelection;
  fieldSources: StudyReportFieldSources;
} {
  const { snapshot, rawReportInput, flagTotalEval, resolvedBranch, explicitBranchSource, checked } = params;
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

  const byField: Record<DailyReportFormField, StudyReportFieldSourceKind> = {
    reqCmd: 'protocol_fixed',
    tutor_pri_no: 'row_identity',
    the_date: 'row_identity',
    report_seq: 'protocol_fixed',
    stu_pri_no: 'row_identity',
    record_seq: 'row_identity',
    cm_seq: 'row_identity',
    clg_name_out: 'teacher_input',
    progress_class: 'row_verbatim',
    homework_rate: 'row_observed_code',
    daily_test: 'row_observed_code',
    today_homework: 'row_verbatim',
    word_delivere: 'row_verbatim',
    total_eval: 'teacher_flag',
  };

  const missingFields: DailyReportFormField[] = [];
  const missingReasons: string[] = [];

  // 1. Verbatim text fields observed directly from the DailyRecord row (teacher may override via --report-input).
  let progressClass: unknown;
  if (rawReportInput && rawReportInput.progress_class !== undefined) {
    progressClass = rawReportInput.progress_class;
    byField.progress_class = 'teacher_input';
  } else {
    progressClass = snapshot.fields.progress;
    byField.progress_class = 'row_verbatim';
  }

  let todayHomework: unknown;
  if (rawReportInput && rawReportInput.today_homework !== undefined) {
    todayHomework = rawReportInput.today_homework;
    byField.today_homework = 'teacher_input';
  } else {
    todayHomework = snapshot.fields.homework;
    byField.today_homework = 'row_verbatim';
  }

  let wordDelivere: unknown;
  if (rawReportInput && rawReportInput.word_delivere !== undefined) {
    wordDelivere = rawReportInput.word_delivere;
    byField.word_delivere = 'teacher_input';
  } else {
    wordDelivere = snapshot.fields.lessonMemo;
    byField.word_delivere = 'row_verbatim';
  }

  // 2. homework_rate: ONLY observed code ('4' -> 'A') is prefilled; all other codes refuse rather than guess.
  let homeworkRate: unknown;
  if (rawReportInput && rawReportInput.homework_rate !== undefined) {
    homeworkRate = rawReportInput.homework_rate;
    byField.homework_rate = 'teacher_input';
  } else {
    const code = snapshot.fields.previousHomeworkAssessment.trim();
    if (Object.hasOwn(OBSERVED_HOMEWORK_RATE_TEXT, code)) {
      homeworkRate = OBSERVED_HOMEWORK_RATE_TEXT[code]!;
      byField.homework_rate = 'row_observed_code';
    } else {
      missingFields.push('homework_rate');
      missingReasons.push(
        `homework_rate (row previousHomeworkAssessment="${code}"${assessmentLabelHint('previousHomeworkAssessment', code)} has no observed StudyReport form rendering; supply homework_rate in --report-input)`,
      );
    }
  }

  // 3. daily_test: ONLY observed code ('0' -> '미실시') is prefilled; all other codes refuse rather than guess.
  let dailyTest: unknown;
  if (rawReportInput && rawReportInput.daily_test !== undefined) {
    dailyTest = rawReportInput.daily_test;
    byField.daily_test = 'teacher_input';
  } else {
    const code = snapshot.fields.dailyTestAssessment.trim();
    if (Object.hasOwn(OBSERVED_DAILY_TEST_TEXT, code)) {
      dailyTest = OBSERVED_DAILY_TEST_TEXT[code]!;
      byField.daily_test = 'row_observed_code';
    } else {
      missingFields.push('daily_test');
      missingReasons.push(
        `daily_test (row dailyTestAssessment="${code}"${assessmentLabelHint('dailyTestAssessment', code)} has no observed StudyReport form rendering; supply daily_test in --report-input)`,
      );
    }
  }

  // 4. clg_name_out: explicit --report-input, or obtained once from a real report_seq > 0 DailyReport window (cached per collegeKey).
  let clgNameOut: unknown;
  if (rawReportInput && rawReportInput.clg_name_out !== undefined) {
    if (explicitBranchSource && resolvedBranch && rawReportInput.clg_name_out !== resolvedBranch.clgNameOut) {
      refuse(
        'invalid_input',
        'daily_report_form_invalid',
        [...checked, 'clg_name_out'],
        'clg_name_out in --report-input disagrees with the value extracted from the existing StudyReport window.',
      );
    }
    clgNameOut = rawReportInput.clg_name_out;
    byField.clg_name_out = 'teacher_input';
  } else if (resolvedBranch) {
    clgNameOut = resolvedBranch.clgNameOut;
    byField.clg_name_out = resolvedBranch.sourceKind;
  } else {
    missingFields.push('clg_name_out');
    missingReasons.push(
      'clg_name_out (not cached for this branch; pass --clg-from-html <studyreport-view-html>, --clg-from-date <YYYY-MM-DD> for an existing report_seq > 0, or supply clg_name_out in --report-input)',
    );
  }

  // 5. total_eval: ALWAYS chosen explicitly by the teacher (never defaulted, derived, or guessed).
  let totalEval: StudyReportTotalEvalSelection | undefined;
  const inputTotalEval =
    rawReportInput && rawReportInput.total_eval !== undefined
      ? parseStudyReportTotalEval(rawReportInput.total_eval, checked)
      : undefined;
  if (flagTotalEval && inputTotalEval) {
    if (flagTotalEval.code !== inputTotalEval.code) {
      refuse(
        'invalid_input',
        'daily_report_form_invalid',
        [...checked, 'total_eval'],
        '--total-eval disagrees with total_eval in --report-input.',
      );
    }
    totalEval = flagTotalEval;
    byField.total_eval = 'teacher_flag';
  } else if (flagTotalEval) {
    totalEval = flagTotalEval;
    byField.total_eval = 'teacher_flag';
  } else if (inputTotalEval) {
    totalEval = inputTotalEval;
    byField.total_eval = 'teacher_input';
  } else {
    missingFields.push('total_eval');
    missingReasons.push(
      'total_eval (teacher must choose every time: pass --total-eval <A+|A|B|C|1|2|3|4>; 1=A+, 2=A, 3=B, 4=C)',
    );
  }

  if (missingFields.length > 0) {
    refuse(
      'invalid_input',
      'report_field_needs_teacher',
      [...checked, ...missingFields],
      `Fields require teacher input or grounding: ${missingReasons.join('; ')}.`,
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
    clg_name_out: clgNameOut as string,
    progress_class: progressClass as string,
    homework_rate: homeworkRate as string,
    daily_test: dailyTest as string,
    today_homework: todayHomework as string,
    word_delivere: wordDelivere as string,
    total_eval: totalEval!.code,
  };

  const form = buildDailyReportForm(merged);
  const provenList: DailyReportFormField[] = [];
  const teacherList: DailyReportFormField[] = [];
  for (const field of DAILY_REPORT_FORM_FIELDS) {
    const src = byField[field];
    if (src === 'teacher_flag' || src === 'teacher_input') {
      teacherList.push(field);
    } else {
      provenList.push(field);
    }
  }

  return {
    form,
    totalEval: totalEval!,
    fieldSources: {
      byField,
      proven: provenList,
      teacherSupplied: teacherList,
    },
  };
}

/**
 * `edu-ops studyreport plan`:
 * Forced live read of the student's DailyRecord row (0 writes), prefills every grounded `#dailyForm`
 * field from the row (verbatim text + observed code mappings + cached/extracted `clg_name_out`),
 * requires the teacher's explicit `total_eval` choice (`1`=A+, `2`=A, `3`=B, `4`=C), refuses any
 * ungrounded field (`report_field_needs_teacher`), and emits a `planSha256` bound to the form,
 * row snapshot, and 15-minute `expiresAt`.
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

    const clgFromHtmlPath = input.clgFromHtmlPath?.trim() || undefined;
    const clgFromDateRaw = input.clgFromDate?.trim() || undefined;
    const clgFromStudentRaw = input.clgFromStudent?.trim() || undefined;
    if (clgFromHtmlPath && clgFromDateRaw) {
      refuse(
        'invalid_input',
        'studyreport_plan_invalid',
        checked,
        'Pass at most one of --clg-from-html or --clg-from-date.',
      );
    }
    if (clgFromStudentRaw && !clgFromDateRaw) {
      refuse(
        'invalid_input',
        'studyreport_plan_invalid',
        [...checked, '--clg-from-student'],
        '--clg-from-student requires --clg-from-date <YYYY-MM-DD>.',
      );
    }

    const nowMs = rt.alimtalk.now?.() ?? Date.now();
    const clgFromDate = clgFromDateRaw ? resolveDateInput(clgFromDateRaw, nowMs, 'today') : undefined;

    // Validate --total-eval BEFORE any LMS HTTP call so bad choices fail closed with 0 requests.
    const flagTotalEval =
      input.totalEval !== undefined ? parseStudyReportTotalEval(input.totalEval, checked) : undefined;

    // Read & pre-check --report-input JSON shape BEFORE any LMS HTTP call.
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
      if (rawReportInput.total_eval !== undefined) {
        const parsedInputEval = parseStudyReportTotalEval(rawReportInput.total_eval, checked);
        if (flagTotalEval && flagTotalEval.code !== parsedInputEval.code) {
          refuse(
            'invalid_input',
            'daily_report_form_invalid',
            [...checked, 'total_eval'],
            '--total-eval disagrees with total_eval in --report-input.',
          );
        }
      }
    }

    // If --clg-from-html is supplied, validate and extract clg_name_out BEFORE any LMS HTTP call.
    let resolvedBranch:
      | {
          clgNameOut: string;
          sourceKind: 'daily_report_html' | 'daily_report_window_live' | 'cached_daily_report_window';
        }
      | undefined;
    let explicitBranchSource = false;

    if (clgFromHtmlPath) {
      explicitBranchSource = true;
      let html: string;
      try {
        html = readFileSync(clgFromHtmlPath, 'utf8');
      } catch {
        refuse(
          'invalid_input',
          'input_file_unreadable',
          [...checked, '--clg-from-html'],
          `Could not read StudyReport HTML file: ${clgFromHtmlPath}`,
        );
      }
      const extracted = extractClgNameOutFromDailyReportHtml(html, {
        expectedTeacherKey: rt.alimtalk.principal.teacherKey,
        causeClass: 'invalid_input',
        checked: [...checked, '--clg-from-html'],
      });
      if (
        rawReportInput &&
        rawReportInput.clg_name_out !== undefined &&
        rawReportInput.clg_name_out !== extracted.clgNameOut
      ) {
        refuse(
          'invalid_input',
          'daily_report_form_invalid',
          [...checked, 'clg_name_out'],
          'clg_name_out in --report-input disagrees with the value extracted from --clg-from-html.',
        );
      }
      writeCachedBranchClgNameOut(rt.storeDir, {
        collegeKey: rt.alimtalk.principal.collegeKey,
        clgNameOut: extracted.clgNameOut,
        sourceReportSeq: extracted.reportSeq,
        observedAt: new Date(nowMs).toISOString(),
        sourceKind: 'daily_report_html',
      });
      resolvedBranch = {
        clgNameOut: extracted.clgNameOut,
        sourceKind: 'daily_report_html',
      };
    }

    const sel = parseStudentSelectorArg(rawStudent);
    const reader = resolveReader(rt);
    const dr = await readDailyRecord(reader, { ...sel, date: rawDate, forWrite: true });
    const snapshot = selectStudyReportCreateTarget(
      dr.data as unknown as Record<string, unknown>,
      rt.alimtalk.principal.teacherKey,
      [...checked, 'dailyrecord get'],
      { requireSavedFields: true },
    );

    if (clgFromDate) {
      explicitBranchSource = true;
      const seedSel = clgFromStudentRaw ? parseStudentSelectorArg(clgFromStudentRaw) : sel;
      const seedDr = await readDailyRecord(reader, { ...seedSel, date: clgFromDate, forWrite: true });
      const seedRow = selectStudyReportCreatedTarget(
        seedDr.data as unknown as Record<string, unknown>,
        rt.alimtalk.principal.teacherKey,
        [...checked, '--clg-from-date'],
      );
      const fetched = await fetchClgNameOutFromExistingReport(rt, seedRow, [...checked, '--clg-from-date']);
      if (
        rawReportInput &&
        rawReportInput.clg_name_out !== undefined &&
        rawReportInput.clg_name_out !== fetched.clgNameOut
      ) {
        refuse(
          'invalid_input',
          'daily_report_form_invalid',
          [...checked, 'clg_name_out'],
          'clg_name_out in --report-input disagrees with the value extracted from --clg-from-date.',
        );
      }
      writeCachedBranchClgNameOut(rt.storeDir, {
        collegeKey: rt.alimtalk.principal.collegeKey,
        clgNameOut: fetched.clgNameOut,
        sourceReportSeq: fetched.reportSeq,
        observedAt: new Date(nowMs).toISOString(),
        sourceKind: 'daily_report_window_live',
      });
      resolvedBranch = {
        clgNameOut: fetched.clgNameOut,
        sourceKind: 'daily_report_window_live',
      };
    } else if (!resolvedBranch) {
      const cached = readCachedBranchClgNameOut(rt.storeDir, rt.alimtalk.principal.collegeKey);
      if (cached) {
        resolvedBranch = {
          clgNameOut: cached.clgNameOut,
          sourceKind: 'cached_daily_report_window',
        };
      }
    }

    const { form, totalEval, fieldSources } = buildPrefilledForm({
      snapshot,
      rawReportInput,
      flagTotalEval,
      resolvedBranch,
      explicitBranchSource,
      checked,
    });

    const rowSnapshotSha256 = computeStudyReportRowSnapshotSha256(snapshot);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + STUDYREPORT_PLAN_TTL_MS).toISOString();
    const planSha256 = computeStudyReportPlanSha256({ form, rowSnapshotSha256, expiresAt });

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
      totalEval,
      fieldSources,
      rowSnapshotSha256,
      createdAt,
      expiresAt,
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
      totalEval: plan.totalEval,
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
  if (!Object.hasOwn(STUDYREPORT_TOTAL_EVAL_OPTIONS, form.total_eval)) {
    refuse(
      'invalid_input',
      'studyreport_plan_invalid',
      [...checked, 'total_eval'],
      'StudyReport plan must carry an explicit total_eval wire code (1=A+, 2=A, 3=B, 4=C).',
    );
  }
  if (loaded.totalEval !== undefined) {
    const te = loaded.totalEval as Record<string, unknown>;
    const expectedLabel = STUDYREPORT_TOTAL_EVAL_OPTIONS[form.total_eval as StudyReportTotalEvalCode];
    if (!te || typeof te !== 'object' || Array.isArray(te) || te.code !== form.total_eval || te.label !== expectedLabel) {
      throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
    }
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

  const expiresMs = Date.parse(loaded.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    refuse('invalid_input', 'studyreport_plan_invalid', checked, 'StudyReport plan has a malformed expiresAt timestamp.');
  }

  const recomputed = computeStudyReportPlanSha256({
    form,
    rowSnapshotSha256: loaded.rowSnapshotSha256,
    expiresAt: loaded.expiresAt,
  });
  if (loaded.planSha256 !== recomputed || approve !== recomputed) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }

  if (nowMs > expiresMs) {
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
 * Verifies `--approve <planSha256>` (including bound `expiresAt`) and 15m expiry with 0 HTTP calls,
 * re-reads the live DailyRecord row and refuses on drift or already-created report, opens a fresh
 * write session (`withAlimtalkTransport('write')`), calls `saveDailyReport` (`SetDailyReportData` +
 * `DailyReportView`) ONCE with 0 automatic retries, and confirms live `DailyRecord` readback
 * (`reportState: 'created'` and matching positive `reportSeq`). Sends NOTHING to parents.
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
