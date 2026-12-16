import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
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
  DAILYRECORD_RULES,
  validateTextField,
  type RuleSeverity,
  type TextField,
} from './dailyrecord-rules.ts';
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
  /** Fields filled from protocol/row/observed/cached sources (everything not supplied manually by the teacher). */
  grounded: DailyReportFormField[];
  /** Fields supplied explicitly by the teacher (`--total-eval` or `--report-input`). */
  teacherSupplied: DailyReportFormField[];
}

export interface StudyReportBranchProvenance {
  value: string;
  sourceKind: 'daily_report_html' | 'daily_report_window_live' | 'cached_daily_report_window' | 'teacher_input';
  collegeKey: string;
  /** Positive `report_seq` of the existing StudyReport window `clg_name_out` came from (html/live/cached). */
  sourceReportSeq?: string;
  /** ISO timestamp when `clg_name_out` was observed from that existing StudyReport window (html/live/cached). */
  observedAt?: string;
  /** Original extraction kind when served from the per-college cache (`daily_report_html` | `daily_report_window_live`). */
  cachedFrom?: 'daily_report_html' | 'daily_report_window_live';
}

export interface StudyReportWritingRuleViolation {
  rule: string;
  ruleId: string;
  severity: RuleSeverity;
  field: (typeof ROW_VERBATIM_DAILY_REPORT_FIELDS)[number];
  dailyRecordField: TextField;
  line?: number;
  start?: number;
  end?: number;
  units?: number;
}

export interface StudyReportWritingRulesReport {
  ok: boolean;
  errors: number;
  warnings: number;
  rulesChecked: number;
  checkedFields: readonly (typeof ROW_VERBATIM_DAILY_REPORT_FIELDS)[number][];
  violations: StudyReportWritingRuleViolation[];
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
  branchSource: StudyReportBranchProvenance;
  writingRules: StudyReportWritingRulesReport;
  warnings: string[];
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
  branchSource: StudyReportBranchProvenance;
  writingRules: StudyReportWritingRulesReport;
  warnings: string[];
  expiresAt: string;
  writesAttempted: 0;
  automaticRetryAllowed: false;
  savedToPath?: string;
  nextCommand: string;
}

export interface StudyReportBranchCommandInput {
  clgFromHtmlPath?: string;
  clgFromDate?: string;
  student?: string;
}

export interface StudyReportBranchCommandOutput {
  action: 'inspect' | 'seeded';
  collegeKey: string;
  cached: boolean;
  branchSource: StudyReportBranchProvenance | null;
  writesAttempted: 0;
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

const MAX_BRANCH_CACHE_BYTES = 1024 * 1024;

function isBranchCachePathUnsafe(storeDir: string | undefined): boolean {
  if (!storeDir) return false;
  const path = studyReportBranchCachePath(storeDir);
  try {
    const st = lstatSync(path);
    return !st.isFile() || st.isSymbolicLink();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function parseBranchCacheEntry(entry: unknown): BranchCacheEntry | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const validName = validateClgNameOutText(rec.clgNameOut);
  if (!validName || typeof rec.sourceReportSeq !== 'string' || !KEY_DIGITS.test(rec.sourceReportSeq)) {
    return null;
  }
  if (rec.sourceKind !== 'daily_report_html' && rec.sourceKind !== 'daily_report_window_live') {
    return null;
  }
  if (typeof rec.observedAt !== 'string' || !Number.isFinite(Date.parse(rec.observedAt))) {
    return null;
  }
  return {
    clgNameOut: validName,
    sourceReportSeq: rec.sourceReportSeq,
    observedAt: rec.observedAt,
    sourceKind: rec.sourceKind,
  };
}

function readBranchCacheFile(storeDir: string): BranchCacheFile | null {
  const path = studyReportBranchCachePath(storeDir);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_BRANCH_CACHE_BYTES) return null;
    const parsed = JSON.parse(readFileSync(fd, 'utf8')) as Partial<BranchCacheFile>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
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
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function readCachedBranchClgNameOut(
  storeDir: string | undefined,
  collegeKey: string,
): BranchCacheEntry | null {
  if (!storeDir || !KEY_DIGITS.test(collegeKey)) return null;
  const cache = readBranchCacheFile(storeDir);
  if (!cache || !Object.hasOwn(cache.branches, collegeKey)) return null;
  return parseBranchCacheEntry(cache.branches[collegeKey]);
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
): boolean {
  if (!storeDir || !KEY_DIGITS.test(input.collegeKey)) return false;
  const validated = parseBranchCacheEntry({
    clgNameOut: input.clgNameOut,
    sourceReportSeq: input.sourceReportSeq,
    observedAt: input.observedAt,
    sourceKind: input.sourceKind,
  });
  if (!validated) return false;

  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const targetPath = studyReportBranchCachePath(storeDir);
  try {
    const st = lstatSync(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  const existing = readBranchCacheFile(storeDir);
  const branches: Record<string, BranchCacheEntry> = {};
  if (existing) {
    for (const [k, rawEntry] of Object.entries(existing.branches)) {
      if (!KEY_DIGITS.test(k)) continue;
      const parsedEntry = parseBranchCacheEntry(rawEntry);
      if (parsedEntry) branches[k] = parsedEntry;
    }
  }
  branches[input.collegeKey] = validated;
  const next: BranchCacheFile = {
    protocol: STUDYREPORT_BRANCH_CACHE_PROTOCOL,
    branches,
  };
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    return false;
  }
}

const STUDYREPORT_TEXT_FIELD_MAP: readonly {
  field: (typeof ROW_VERBATIM_DAILY_REPORT_FIELDS)[number];
  dailyRecordField: TextField;
}[] = [
  { field: 'progress_class', dailyRecordField: 'progress' },
  { field: 'today_homework', dailyRecordField: 'homework' },
  { field: 'word_delivere', dailyRecordField: 'lessonMemo' },
];

/**
 * Runs the DailyRecord writing-rules validators (`dailyrecord-rules.ts`: T4 banned words, M6 vocabulary,
 * F1 formatting / literal `\n`, F9 length, etc.) over the three parent-facing StudyReport text fields.
 * Strictly PII-free: reports only rule codes, ruleIds, field names, severities, and line/offset numbers,
 * never copying student or parent text. Non-blocking so legitimate hand edits in the LMS never lock out
 * the teacher, while surfacing every violation prominently before teacher approval.
 */
export function validateStudyReportTextFields(
  form: Pick<DailyReportFormPayload, 'progress_class' | 'today_homework' | 'word_delivere'>,
): { writingRules: StudyReportWritingRulesReport; warnings: string[] } {
  const violations: StudyReportWritingRuleViolation[] = [];
  for (const mapping of STUDYREPORT_TEXT_FIELD_MAP) {
    const raw = validateTextField(mapping.dailyRecordField, form[mapping.field]);
    for (const item of raw) {
      violations.push({
        rule: item.rule,
        ruleId: item.ruleId,
        severity: item.severity,
        field: mapping.field,
        dailyRecordField: mapping.dailyRecordField,
        ...(item.line !== undefined ? { line: item.line } : {}),
        ...(item.start !== undefined ? { start: item.start } : {}),
        ...(item.end !== undefined ? { end: item.end } : {}),
        ...(item.units !== undefined ? { units: item.units } : {}),
      });
    }
  }
  const errors = violations.filter((v) => v.severity === 'error').length;
  const warningCount = violations.length - errors;
  const warnings = violations.map((v) => {
    const loc =
      v.line !== undefined
        ? `, line ${v.line}`
        : v.units !== undefined
          ? `, ${v.units} units`
          : '';
    return `${v.field}: ${v.rule} (${v.ruleId}, ${v.severity}${loc})`;
  });
  return {
    writingRules: {
      ok: errors === 0,
      errors,
      warnings: warningCount,
      rulesChecked: DAILYRECORD_RULES.length,
      checkedFields: [...ROW_VERBATIM_DAILY_REPORT_FIELDS],
      violations,
    },
    warnings,
  };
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

/**
 * For a DailyRecord daily-test code 1..10 (radio label `일일 테스트 <code*10>점`): a candidate the teacher confirms,
 * in the form a teacher used for a saved StudyReport (`90점` for code 9). It is never prefilled: no StudyReport
 * window that the LMS itself filled for these codes has been observed.
 */
function dailyTestCandidateHint(code: string): string {
  if (!/^(?:[1-9]|10)$/.test(code)) return '';
  return `, e.g. after the teacher confirms it: {"daily_test":"${Number(code) * 10}점"}`;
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
        `daily_test (row dailyTestAssessment="${code}"${assessmentLabelHint('dailyTestAssessment', code)} has no observed StudyReport form rendering; supply daily_test in --report-input${dailyTestCandidateHint(code)})`,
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
  const groundedList: DailyReportFormField[] = [];
  const teacherList: DailyReportFormField[] = [];
  for (const field of DAILY_REPORT_FORM_FIELDS) {
    const src = byField[field];
    if (src === 'teacher_flag' || src === 'teacher_input') {
      teacherList.push(field);
    } else {
      groundedList.push(field);
    }
  }

  return {
    form,
    totalEval: totalEval!,
    fieldSources: {
      byField,
      grounded: groundedList,
      teacherSupplied: teacherList,
    },
  };
}

/**
 * `edu-ops studyreport plan`:
 * Forced live read of the student's DailyRecord row (0 writes), prefills every grounded `#dailyForm`
 * field from the row (verbatim text + observed code mappings + cached/extracted `clg_name_out`),
 * requires the teacher's explicit `total_eval` choice (`1`=A+, `2`=A, `3`=B, `4`=C), refuses any
 * ungrounded field (`report_field_needs_teacher`), runs a non-blocking writing-rules check over the
 * three text fields, persists any newly extracted branch cache entry ONLY after all checks and `--out`
 * succeed, and emits `planSha256` bound to the form, row snapshot, and 15-minute `expiresAt`.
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
    const observedAtNow = new Date(nowMs).toISOString();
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

    // If --clg-from-html is supplied, validate and extract clg_name_out BEFORE any LMS HTTP call,
    // but defer writing the branch cache until ALL plan checks and --out succeed.
    let resolvedBranch:
      | {
          clgNameOut: string;
          sourceKind: 'daily_report_html' | 'daily_report_window_live' | 'cached_daily_report_window';
          sourceReportSeq: string;
          observedAt: string;
          cachedFrom?: 'daily_report_html' | 'daily_report_window_live';
        }
      | undefined;
    let pendingBranchCacheWrite:
      | {
          collegeKey: string;
          clgNameOut: string;
          sourceReportSeq: string;
          observedAt: string;
          sourceKind: 'daily_report_html' | 'daily_report_window_live';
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
      pendingBranchCacheWrite = {
        collegeKey: rt.alimtalk.principal.collegeKey,
        clgNameOut: extracted.clgNameOut,
        sourceReportSeq: extracted.reportSeq,
        observedAt: observedAtNow,
        sourceKind: 'daily_report_html',
      };
      resolvedBranch = {
        clgNameOut: extracted.clgNameOut,
        sourceKind: 'daily_report_html',
        sourceReportSeq: extracted.reportSeq,
        observedAt: observedAtNow,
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
      pendingBranchCacheWrite = {
        collegeKey: rt.alimtalk.principal.collegeKey,
        clgNameOut: fetched.clgNameOut,
        sourceReportSeq: fetched.reportSeq,
        observedAt: observedAtNow,
        sourceKind: 'daily_report_window_live',
      };
      resolvedBranch = {
        clgNameOut: fetched.clgNameOut,
        sourceKind: 'daily_report_window_live',
        sourceReportSeq: fetched.reportSeq,
        observedAt: observedAtNow,
      };
    } else if (!resolvedBranch) {
      const cached = readCachedBranchClgNameOut(rt.storeDir, rt.alimtalk.principal.collegeKey);
      if (cached) {
        resolvedBranch = {
          clgNameOut: cached.clgNameOut,
          sourceKind: 'cached_daily_report_window',
          sourceReportSeq: cached.sourceReportSeq,
          observedAt: cached.observedAt,
          cachedFrom: cached.sourceKind,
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

    const branchSource: StudyReportBranchProvenance =
      fieldSources.byField.clg_name_out === 'teacher_input'
        ? {
            value: form.clg_name_out,
            sourceKind: 'teacher_input',
            collegeKey: rt.alimtalk.principal.collegeKey,
            ...(resolvedBranch
              ? {
                  sourceReportSeq: resolvedBranch.sourceReportSeq,
                  observedAt: resolvedBranch.observedAt,
                }
              : {}),
          }
        : {
            value: form.clg_name_out,
            sourceKind: resolvedBranch!.sourceKind,
            collegeKey: rt.alimtalk.principal.collegeKey,
            sourceReportSeq: resolvedBranch!.sourceReportSeq,
            observedAt: resolvedBranch!.observedAt,
            ...(resolvedBranch!.cachedFrom ? { cachedFrom: resolvedBranch!.cachedFrom } : {}),
          };

    const { writingRules, warnings } = validateStudyReportTextFields(form);

    const rowSnapshotSha256 = computeStudyReportRowSnapshotSha256(snapshot);
    const createdAt = observedAtNow;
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
      branchSource,
      writingRules,
      warnings,
      rowSnapshotSha256,
      createdAt,
      expiresAt,
      writesAttempted: 0,
      automaticRetryAllowed: false,
    };

    if (input.outPath) {
      writeFileSync(input.outPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
    }

    // Write the per-college branch cache ONLY after every plan check and --out write have succeeded.
    if (pendingBranchCacheWrite) {
      writeCachedBranchClgNameOut(rt.storeDir, pendingBranchCacheWrite);
    }

    const nextCommand = `edu-ops studyreport save --plan ${input.outPath ?? '<plan-file>'} --approve ${planSha256}`;
    return redactSensitive({
      plan,
      planSha256,
      form: plan.form,
      totalEval: plan.totalEval,
      fieldSources: plan.fieldSources,
      branchSource: plan.branchSource,
      writingRules: plan.writingRules,
      warnings: plan.warnings,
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

/**
 * `edu-ops studyreport branch`:
 * Inspect or explicitly seed the per-`collegeKey` 0600 branch cache (`<storeDir>/studyreport-branch.json`)
 * independently of any target-date StudyReport plan (0 LMS writes). Useful before the first plan of a lesson
 * day when no target row is ready yet, or to audit the cached `clg_name_out` provenance.
 */
export async function runStudyReportBranch(
  rt: StudyReportCommandRuntime,
  input: StudyReportBranchCommandInput,
): Promise<StudyReportBranchCommandOutput> {
  const checked = ['studyreport branch'];
  try {
    const clgFromHtmlPath = input.clgFromHtmlPath?.trim() || undefined;
    const clgFromDateRaw = input.clgFromDate?.trim() || undefined;
    const studentRaw = input.student?.trim() || undefined;
    const collegeKey = rt.alimtalk.principal.collegeKey;

    if (clgFromHtmlPath && clgFromDateRaw) {
      refuse(
        'invalid_input',
        'studyreport_branch_invalid',
        checked,
        'Pass at most one of --clg-from-html or --clg-from-date.',
      );
    }
    if (studentRaw && !clgFromDateRaw) {
      refuse(
        'invalid_input',
        'studyreport_branch_invalid',
        [...checked, '--student'],
        '--student requires --clg-from-date <YYYY-MM-DD>.',
      );
    }
    if (clgFromDateRaw && !studentRaw) {
      refuse(
        'invalid_input',
        'studyreport_branch_invalid',
        [...checked, '--student'],
        '--clg-from-date requires --student <name|key> naming a student with an existing StudyReport on that date.',
      );
    }

    if (isBranchCachePathUnsafe(rt.storeDir)) {
      refuse(
        'permission_block',
        'studyreport_branch_cache_unsafe',
        checked,
        'The branch cache path must be a regular file (symlinks and non-regular files are refused).',
      );
    }

    if (!clgFromHtmlPath && !clgFromDateRaw) {
      const cached = readCachedBranchClgNameOut(rt.storeDir, collegeKey);
      return redactSensitive({
        action: 'inspect' as const,
        collegeKey,
        cached: cached !== null,
        branchSource: cached
          ? {
              value: cached.clgNameOut,
              sourceKind: 'cached_daily_report_window' as const,
              collegeKey,
              sourceReportSeq: cached.sourceReportSeq,
              observedAt: cached.observedAt,
              cachedFrom: cached.sourceKind,
            }
          : null,
        writesAttempted: 0 as const,
      });
    }

    const nowMs = rt.alimtalk.now?.() ?? Date.now();
    const observedAt = new Date(nowMs).toISOString();
    let extracted: { clgNameOut: string; reportSeq: string };
    let sourceKind: 'daily_report_html' | 'daily_report_window_live';

    if (clgFromHtmlPath) {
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
      extracted = extractClgNameOutFromDailyReportHtml(html, {
        expectedTeacherKey: rt.alimtalk.principal.teacherKey,
        causeClass: 'invalid_input',
        checked: [...checked, '--clg-from-html'],
      });
      sourceKind = 'daily_report_html';
    } else {
      const clgFromDate = resolveDateInput(clgFromDateRaw!, nowMs, 'today');
      const sel = parseStudentSelectorArg(studentRaw!);
      const reader = resolveReader(rt);
      const seedDr = await readDailyRecord(reader, { ...sel, date: clgFromDate, forWrite: true });
      const seedRow = selectStudyReportCreatedTarget(
        seedDr.data as unknown as Record<string, unknown>,
        rt.alimtalk.principal.teacherKey,
        [...checked, '--clg-from-date'],
      );
      extracted = await fetchClgNameOutFromExistingReport(rt, seedRow, [...checked, '--clg-from-date']);
      sourceKind = 'daily_report_window_live';
    }

    const written = writeCachedBranchClgNameOut(rt.storeDir, {
      collegeKey,
      clgNameOut: extracted.clgNameOut,
      sourceReportSeq: extracted.reportSeq,
      observedAt,
      sourceKind,
    });
    if (!written) {
      refuse(
        'permission_block',
        'studyreport_branch_cache_unsafe',
        checked,
        'Could not safely write the 0600 branch cache file (missing storeDir or unsafe target path).',
      );
    }

    return redactSensitive({
      action: 'seeded' as const,
      collegeKey,
      cached: true,
      branchSource: {
        value: extracted.clgNameOut,
        sourceKind,
        collegeKey,
        sourceReportSeq: extracted.reportSeq,
        observedAt,
      },
      writesAttempted: 0 as const,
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
