import {canonicalJson,sha256Hex} from './gatedWriteLedger';

/**
 * DailyRecord -> StudyReport (`SetDailyReportData`) -> Parent KakaoTalk/Alimtalk
 * (`send_studyreport_alimtalk.jsp`, `sendMultiStudyReport`, `cancelAlimtalk`, `AlimtalkList`)
 * pinned wire protocol for `academy-ops-v4-cli-ontology` (specs/edu-ops/dailyrecord-alimtalk.md).
 *
 * Design guarantees:
 * - Strict 14-field `#dailyForm` validation for `SetDailyReportData`.
 * - Single deterministic `--dry-run` plan (`planSha256`) + single approval gate (no split `*_review` tokens).
 * - Pre-send idempotency gate refusing `alimtalk_already_sent` on `sent_alim_key > 0` OR live `AlimtalkList` match
 *   unless explicit `allowResend: true` override is approved into `planSha256`.
 * - Fresh auth on every mutating call, 0 auto-retries on uncertain transport, mandatory post-send readback.
 * - Zero student names, phone numbers, or message text in errors, plans, or ledger summaries (I6).
 */

export const COURSE_COMMON_SERVLET_PATH = '/servlet/controller.cct.common.CourseCommonServlet';
export const SEND_STUDYREPORT_ALIMTALK_PATH = '/alimtalk/send_studyreport_alimtalk.jsp';
export const ALIMTALK_SERVLET_PATH = '/servlet/controller.appui.alimtalk.AlimtalkServlet';

export const DAILY_REPORT_SAVE_CMD = 'SetDailyReportData';
export const DAILY_REPORT_VIEW_CMD = 'DailyReportView';
export const ALIMTALK_SEND_PROCESS = 'sendMultiStudyReport';
export const ALIMTALK_CANCEL_PROCESS = 'cancelAlimtalk';
export const ALIMTALK_LIST_PROCESS = 'AlimtalkList';

export const ALIMTALK_SEND_PATH = `${ALIMTALK_SERVLET_PATH}?p_process=${ALIMTALK_SEND_PROCESS}`;
export const ALIMTALK_CANCEL_PATH = `${ALIMTALK_SERVLET_PATH}?p_process=${ALIMTALK_CANCEL_PROCESS}`;
export const ALIMTALK_LIST_PATH = `${ALIMTALK_SERVLET_PATH}?p_process=${ALIMTALK_LIST_PROCESS}`;

export const ALIMTALK_PLAN_TTL_MS = 15 * 60 * 1000;

export const DAILY_REPORT_FORM_FIELDS = [
  'reqCmd',
  'tutor_pri_no',
  'the_date',
  'report_seq',
  'stu_pri_no',
  'record_seq',
  'cm_seq',
  'clg_name_out',
  'progress_class',
  'homework_rate',
  'daily_test',
  'today_homework',
  'word_delivere',
  'total_eval',
] as const;

export type DailyReportFormField = typeof DAILY_REPORT_FORM_FIELDS[number];

export type AlimtalkRefusalCode =
  | 'daily_report_form_invalid'
  | 'daily_report_save_failed'
  | 'daily_report_response_unreadable'
  | 'daily_report_view_unverified'
  | 'alimtalk_target_page_unreadable'
  | 'alimtalk_list_unreadable'
  | 'alimtalk_already_sent'
  | 'alimtalk_not_cancellable'
  | 'alimtalk_cancel_failed'
  | 'alimtalk_send_failed'
  | 'alimtalk_reserve_datetime_invalid'
  | 'alimtalk_plan_invalid'
  | 'alimtalk_target_not_found'
  | 'user_approval_required'
  | 'approval_plan_mismatch'
  | 'approval_expired'
  | 'authentication_required'
  | 'dispatch_fenced'
  | 'reconcile_blocks_retry';

export class DailyReportAlimtalkRefusal extends Error {
  constructor(
    readonly code: AlimtalkRefusalCode,
    readonly metadata?: Readonly<Record<string, string | number | boolean | null | readonly (string | number)[]>>,
  ) {
    super(code);
    this.name = 'DailyReportAlimtalkRefusal';
  }
}

export interface HttpResponseLike {
  status: number;
  body: string;
}

export interface DailyReportAlimtalkTransport {
  /** Must run a fresh authentication check before any write-class HTTP request. */
  requireFreshAuth(): Promise<void>;
  /** Read-only GET (e.g., DailyReportView, send_studyreport_alimtalk.jsp, AlimtalkList). */
  get(path: string): Promise<HttpResponseLike>;
  /** Write POST with `application/x-www-form-urlencoded; charset=UTF-8` body (`SetDailyReportData`). */
  postForm(path: string, body: string, headers: Readonly<Record<string, string>>): Promise<HttpResponseLike>;
  /** Write POST with `application/json; charset=utf-8` body (`sendMultiStudyReport`, `cancelAlimtalk`). */
  postJson(path: string, body: string, headers: Readonly<Record<string, string>>): Promise<HttpResponseLike>;
}

export interface AlimtalkLedgerFence {
  /** Durable pre-write fence recorded before any `sendMultiStudyReport` POST. Throw `DailyReportAlimtalkRefusal('dispatch_fenced' | 'reconcile_blocks_retry')` if open. */
  beginDispatch(context: {
    planSha256: string;
    reportDate: string;
    targetReportSeqs: readonly string[];
    /** Per-target `(student, report_seq)` pairs the ledger fences. */
    targets?: ReadonlyArray<{reportSeq: string; studentKey: string | null}>;
    reserveDateTime: string;
  }): Promise<void>;
  markUncertain?(context: {planSha256: string; reasonCode: string}): Promise<void>;
  settleDispatch?(context: {
    planSha256: string;
    outcome: 'sent_confirmed' | 'scheduled_confirmed' | 'unverified';
    sentAlimKeys: readonly number[];
  }): Promise<void>;
}

// ---- Validation primitives ------------------------------------------------------------------------

const POSITIVE_KEY = /^[1-9][0-9]{0,14}$/;
const ISO_DATE = /^(20\d{2})-(\d{2})-(\d{2})$/;
const RESERVE_DATETIME = /^(20\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
// eslint-disable-next-line no-control-regex
const NULL_OR_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LOGIN_PAGE_RE = /normal_session_error\.jsp|세션이\s*만료|webUserPass|<input[^>]+type\s*=\s*["']?password["']?/i;
const ERRFORM_REDIRECT_RE = /<form\b[^>]*\baction\s*=\s*['"]?\/error\/error\.jsp\b/i;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ALIMTALK_LIST_ROWS = 1000;
const ALIMTALK_NO_DATA_RE = /^(?:조회된\s*데이터가\s*없습니다|데이터가\s*없습니다|검색\s*결과가\s*없습니다|내역이\s*없습니다|no\s*data)\.?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function validateReserveDateTime(value: string): string {
  if (value === '') return '';
  const m = RESERVE_DATETIME.exec(value);
  if (!m) throw new DailyReportAlimtalkRefusal('alimtalk_reserve_datetime_invalid');
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]), hour = Number(m[4]), minute = Number(m[5]);
  if (hour > 23 || minute > 59) throw new DailyReportAlimtalkRefusal('alimtalk_reserve_datetime_invalid');
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    d.getUTCFullYear() !== year
    || d.getUTCMonth() !== month - 1
    || d.getUTCDate() !== day
    || d.getUTCHours() !== hour
    || d.getUTCMinutes() !== minute
  ) {
    throw new DailyReportAlimtalkRefusal('alimtalk_reserve_datetime_invalid');
  }
  return value;
}

function normalizePositiveKey(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && POSITIVE_KEY.test(value.trim())) return value.trim();
  return null;
}

function normalizeNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^[0-9]{1,15}$/.test(value.trim())) return Number(value.trim());
  return null;
}

function validateSafeText(value: unknown, maxLen: number, allowEmpty: boolean): string {
  if (typeof value !== 'string') throw new DailyReportAlimtalkRefusal('daily_report_form_invalid');
  if (!allowEmpty && value.trim().length === 0) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid');
  if (value.length > maxLen || NULL_OR_CTRL.test(value)) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid');
  return value;
}

function assertNotLoginHtml(html: string): void {
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
  }
  if (LOGIN_PAGE_RE.test(html) || (html.length <= 512 && ERRFORM_REDIRECT_RE.test(html))) {
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }
}

// ---- 1. StudyReport Save (`SetDailyReportData`) & Preview (`DailyReportView`) ---------------------

export interface DailyReportFormInput {
  reqCmd?: 'SetDailyReportData';
  tutor_pri_no: string;
  the_date: string;
  report_seq?: string;
  stu_pri_no: string;
  record_seq: string;
  cm_seq: string;
  clg_name_out: string;
  progress_class: string;
  homework_rate: string;
  daily_test: string;
  today_homework: string;
  word_delivere: string;
  total_eval: string;
}

export type DailyReportFormPayload = Record<DailyReportFormField, string> & {
  reqCmd: typeof DAILY_REPORT_SAVE_CMD;
};

/** Validates and builds the exact 14 `#dailyForm` fields for `SetDailyReportData`. */
export function buildDailyReportForm(input: DailyReportFormInput): DailyReportFormPayload {
  if (!isRecord(input)) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid');
  const allowed = new Set<string>(DAILY_REPORT_FORM_FIELDS);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid', {field: key});
  }
  if (input.reqCmd !== undefined && input.reqCmd !== DAILY_REPORT_SAVE_CMD) {
    throw new DailyReportAlimtalkRefusal('daily_report_form_invalid', {field: 'reqCmd'});
  }
  const tutorPriNo = normalizePositiveKey(input.tutor_pri_no);
  const stuPriNo = normalizePositiveKey(input.stu_pri_no);
  const recordSeq = normalizePositiveKey(input.record_seq);
  const cmSeq = normalizePositiveKey(input.cm_seq);
  if (!tutorPriNo || !stuPriNo || !recordSeq || !cmSeq) {
    throw new DailyReportAlimtalkRefusal('daily_report_form_invalid');
  }
  if (typeof input.the_date !== 'string' || !isValidIsoDate(input.the_date)) {
    throw new DailyReportAlimtalkRefusal('daily_report_form_invalid', {field: 'the_date'});
  }
  let reportSeq = '';
  if (input.report_seq !== undefined && input.report_seq !== '' && input.report_seq !== '0') {
    const normalized = normalizePositiveKey(input.report_seq);
    if (!normalized) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid', {field: 'report_seq'});
    reportSeq = normalized;
  } else if (input.report_seq === '0') {
    reportSeq = '0';
  }
  return {
    reqCmd: DAILY_REPORT_SAVE_CMD,
    tutor_pri_no: tutorPriNo,
    the_date: input.the_date,
    report_seq: reportSeq,
    stu_pri_no: stuPriNo,
    record_seq: recordSeq,
    cm_seq: cmSeq,
    clg_name_out: validateSafeText(input.clg_name_out, 120, false),
    progress_class: validateSafeText(input.progress_class, 2000, true),
    homework_rate: validateSafeText(input.homework_rate, 100, true),
    daily_test: validateSafeText(input.daily_test, 100, true),
    today_homework: validateSafeText(input.today_homework, 2000, true),
    word_delivere: validateSafeText(input.word_delivere, 2000, true),
    total_eval: validateSafeText(input.total_eval, 4000, true),
  };
}

/** Encodes the 14 `#dailyForm` fields as `application/x-www-form-urlencoded` in canonical order. */
export function encodeDailyReportFormBody(form: DailyReportFormPayload): string {
  const params = new URLSearchParams();
  for (const field of DAILY_REPORT_FORM_FIELDS) {
    params.set(field, form[field]);
  }
  return params.toString();
}

/** Read-only preview URL for `CourseCommonServlet?reqCmd=DailyReportView`. */
export function buildDailyReportViewUrl(params: {reportSeq: string; clgNameOut: string; baseUrl?: string}): string {
  const reportSeq = normalizePositiveKey(params.reportSeq);
  if (!reportSeq) throw new DailyReportAlimtalkRefusal('daily_report_form_invalid', {field: 'report_seq'});
  const clgNameOut = validateSafeText(params.clgNameOut, 120, false);
  const query = new URLSearchParams({
    reqCmd: DAILY_REPORT_VIEW_CMD,
    report_seq: reportSeq,
    clg_name_out: clgNameOut,
  });
  const path = `${COURSE_COMMON_SERVLET_PATH}?${query.toString()}`;
  if (!params.baseUrl) return path;
  return params.baseUrl.replace(/\/+$/, '') + path;
}

/** Strictly parses `SetDailyReportData` JSON `{result: "OK", report_seq}` and refuses anything else. */
export function parseSetDailyReportDataResponse(body: string): {result: 'OK'; report_seq: string} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new DailyReportAlimtalkRefusal('daily_report_response_unreadable');
  }
  if (!isRecord(parsed)) throw new DailyReportAlimtalkRefusal('daily_report_response_unreadable');
  if (parsed.result !== 'OK') {
    throw new DailyReportAlimtalkRefusal('daily_report_save_failed');
  }
  const reportSeq = normalizePositiveKey(parsed.report_seq);
  if (!reportSeq) {
    throw new DailyReportAlimtalkRefusal('daily_report_response_unreadable');
  }
  return {result: 'OK', report_seq: reportSeq};
}

export type SaveDailyReportResult =
  | {
    status: 'saved';
    effectStatus: 'confirmed';
    reportSeq: string;
    viewUrl: string;
    viewVerified: boolean;
    formSha256: string;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  }
  | {
    status: 'uncertain';
    effectStatus: 'uncertain';
    reasonCode: 'transport_uncertain' | 'daily_report_view_unverified';
    reportSeq: string | null;
    viewUrl: string | null;
    viewVerified: false;
    formSha256: string;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  };

/**
 * Persists a StudyReport via `POST /servlet/controller.cct.common.CourseCommonServlet` (`SetDailyReportData`).
 * Requires fresh authentication, performs 0 auto-retries, strictly requires `{result: "OK", report_seq}`,
 * and verifies read-only `DailyReportView` unless `verifyView: false`.
 */
export async function saveDailyReport(
  transport: DailyReportAlimtalkTransport,
  input: DailyReportFormInput,
  options: {verifyView?: boolean} = {},
): Promise<SaveDailyReportResult> {
  const form = buildDailyReportForm(input);
  const formSha256 = sha256Hex(canonicalJson(form));
  try {
    await transport.requireFreshAuth();
  } catch (error) {
    if (error instanceof DailyReportAlimtalkRefusal) throw error;
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }
  const body = encodeDailyReportFormBody(form);
  let response: HttpResponseLike;
  try {
    response = await transport.postForm(COURSE_COMMON_SERVLET_PATH, body, {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    });
  } catch {
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      reasonCode: 'transport_uncertain',
      reportSeq: null,
      viewUrl: null,
      viewVerified: false,
      formSha256,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    throw new DailyReportAlimtalkRefusal('daily_report_save_failed', {httpStatus: response.status});
  }
  const saved = parseSetDailyReportDataResponse(response.body);
  const viewUrl = buildDailyReportViewUrl({reportSeq: saved.report_seq, clgNameOut: form.clg_name_out});
  if (options.verifyView === false) {
    return {
      status: 'saved',
      effectStatus: 'confirmed',
      reportSeq: saved.report_seq,
      viewUrl,
      viewVerified: false,
      formSha256,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  try {
    const viewResp = await transport.get(viewUrl);
    if (viewResp.status < 200 || viewResp.status >= 300 || !viewResp.body.trim() || LOGIN_PAGE_RE.test(viewResp.body)) {
      return {
        status: 'uncertain',
        effectStatus: 'uncertain',
        reasonCode: 'daily_report_view_unverified',
        reportSeq: saved.report_seq,
        viewUrl,
        viewVerified: false,
        formSha256,
        writesAttempted: 1,
        automaticRetryAllowed: false,
      };
    }
  } catch {
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      reasonCode: 'daily_report_view_unverified',
      reportSeq: saved.report_seq,
      viewUrl,
      viewVerified: false,
      formSha256,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  return {
    status: 'saved',
    effectStatus: 'confirmed',
    reportSeq: saved.report_seq,
    viewUrl,
    viewVerified: true,
    formSha256,
    writesAttempted: 1,
    automaticRetryAllowed: false,
  };
}

// ---- 2. Target Discovery (`send_studyreport_alimtalk.jsp`) & `AlimtalkList` Parsing ---------------

export interface AlimtalkTargetEntry {
  report_seq: string;
  stu_pri_no: string | null;
  /** Used strictly for in-memory dedup matching; never emitted into errors or PII-free summaries. */
  student_name: string | null;
  sent_alim_key: number;
  sent_is_reserve: boolean;
  sent_datetime: string | null;
  /** Preserves the exact raw target object from `allList` so `targetData` keeps every required field. */
  raw: Readonly<Record<string, unknown>>;
}

export interface SendStudyReportAlimtalkPage {
  schoolKey: string;
  sendUserKey: string;
  reportDate: string;
  allList: AlimtalkTargetEntry[];
}

export function buildSendStudyReportPagePath(params: {
  allReportSeqList: readonly string[];
  targetReportSeqList: readonly string[];
  reportDate: string;
}): string {
  if (!isValidIsoDate(params.reportDate)) {
    throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {field: 'reportDate'});
  }
  if (params.allReportSeqList.length === 0 || params.targetReportSeqList.length === 0) {
    throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {field: 'reportSeqList'});
  }
  const allNorm = params.allReportSeqList.map(s => {
    const k = normalizePositiveKey(s);
    if (!k) throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {field: 'allReportSeqList'});
    return k;
  });
  const targetNorm = params.targetReportSeqList.map(s => {
    const k = normalizePositiveKey(s);
    if (!k) throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {field: 'targetReportSeqList'});
    return k;
  });
  const query = new URLSearchParams({
    all_report_seq_list: allNorm.join(','),
    target_report_seq_list: targetNorm.join(','),
    report_date: params.reportDate,
  });
  return `${SEND_STUDYREPORT_ALIMTALK_PATH}?${query.toString()}`;
}

function extractBalancedJsonArray(source: string, openIndex: number): string | null {
  if (source[openIndex] !== '[') return null;
  let depth = 0;
  let inString: '"' | "'" | null = null;
  let escaped = false;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return null;
}

function extractJsScalarVar(html: string, names: readonly string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`(?:\\b(?:var|let|const)\\s+${name}|\\b${name})\\s*=\\s*(?:"([^"\\r\\n]*)"|'([^'\\r\\n]*)'|([0-9A-Za-z_-]+))\\s*;`);
    const m = re.exec(html);
    if (m) {
      const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val) return val;
    }
    const inputRe = new RegExp(`<input[^>]+(?:name|id)\\s*=\\s*["']${name}["'][^>]+value\\s*=\\s*["']([^"']+)["']`, 'i');
    const im = inputRe.exec(html);
    if (im && im[1]!.trim()) return im[1]!.trim();
    const inputRevRe = new RegExp(`<input[^>]+value\\s*=\\s*["']([^"']+)["'][^>]+(?:name|id)\\s*=\\s*["']${name}["']`, 'i');
    const irm = inputRevRe.exec(html);
    if (irm && irm[1]!.trim()) return irm[1]!.trim();
  }
  return null;
}

function parseReserveFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const norm = value.trim().toUpperCase();
    return norm === 'Y' || norm === '1' || norm === 'TRUE';
  }
  return false;
}

/**
 * Parses `allList`, `schoolKey`, `sendUserKey`, and `reportDate` from `GET /alimtalk/send_studyreport_alimtalk.jsp`.
 */
export function parseSendStudyReportAlimtalkPage(html: string): SendStudyReportAlimtalkPage {
  assertNotLoginHtml(html);
  const schoolKey = extractJsScalarVar(html, ['schoolKey', 'school_key']);
  const sendUserKey = extractJsScalarVar(html, ['sendUserKey', 'send_user_key']);
  const reportDate = extractJsScalarVar(html, ['reportDate', 'report_date']);
  if (!schoolKey || !sendUserKey || !reportDate || !isValidIsoDate(reportDate)) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
  }

  let rawAllList: unknown = null;
  const jsonParseMatch = /\ballList\s*=\s*JSON\.parse\(\s*(["'])([\s\S]*?)\1\s*\)/.exec(html);
  if (jsonParseMatch) {
    try {
      const unescaped = jsonParseMatch[1] === '"'
        ? JSON.parse(`"${jsonParseMatch[2]!}"`)
        : jsonParseMatch[2]!.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      rawAllList = JSON.parse(unescaped);
    } catch {
      throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    }
  } else {
    const assignMatch = /\ballList\s*=\s*\[/.exec(html);
    if (!assignMatch) {
      throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    }
    const arrayOpen = assignMatch.index + assignMatch[0].length - 1;
    const arrayLiteral = extractBalancedJsonArray(html, arrayOpen);
    if (!arrayLiteral) {
      throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    }
    try {
      rawAllList = JSON.parse(arrayLiteral);
    } catch {
      throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    }
  }

  if (!Array.isArray(rawAllList) || rawAllList.length > 500) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
  }

  const allList: AlimtalkTargetEntry[] = rawAllList.map(item => {
    if (!isRecord(item)) throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    const reportSeq = normalizePositiveKey(item.report_seq);
    if (!reportSeq) throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    const sentAlimKey = item.sent_alim_key === undefined || item.sent_alim_key === null || item.sent_alim_key === ''
      ? 0
      : normalizeNonNegativeInt(item.sent_alim_key);
    if (sentAlimKey === null) throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
    const stuPriNo = item.stu_pri_no !== undefined && item.stu_pri_no !== null && item.stu_pri_no !== ''
      ? normalizePositiveKey(item.stu_pri_no)
      : item.student_pri_no !== undefined && item.student_pri_no !== null && item.student_pri_no !== ''
        ? normalizePositiveKey(item.student_pri_no)
        : item.student_key !== undefined && item.student_key !== null && item.student_key !== ''
          ? normalizePositiveKey(item.student_key)
          : null;
    const studentName = typeof item.student_name === 'string' && item.student_name.trim()
      ? item.student_name.trim()
      : null;
    const sentDatetime = typeof item.sent_datetime === 'string' && item.sent_datetime.trim()
      ? item.sent_datetime.trim()
      : null;
    return {
      report_seq: reportSeq,
      stu_pri_no: stuPriNo,
      student_name: studentName,
      sent_alim_key: sentAlimKey,
      sent_is_reserve: parseReserveFlag(item.sent_is_reserve),
      sent_datetime: sentDatetime,
      raw: Object.freeze({...item}),
    };
  });

  return {schoolKey, sendUserKey, reportDate, allList};
}

export interface AlimtalkListRow {
  alimKey: number | null;
  reportSeq: string | null;
  studentKey: string | null;
  studentName: string | null;
  sentAt: string | null;
  reportDate: string | null;
  templateTitle: string | null;
  /** The 4th cell as parsed. Live rows carry the template title here (`스터디 리포트`), not a delivery state. */
  status: string | null;
  isReserved: boolean;
  /** `attr`: `data-report-date` of the row; `sent_at`: the date of the sent/reserved datetime cell (not the report's date). */
  reportDateSource?: 'attr' | 'sent_at' | null;
  isCancelled: boolean;
  sender: string | null;
  cells: string[];
}

function cleanCell(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b(?:jsessionid|cookie|user_jumin)\s*[=:]\s*\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

function readTagAttr(tagOpen: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tagOpen);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim() || null;
}

/** Parses `GET /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList` HTML table rows (zero external DOM deps). */
export function parseAlimtalkListHtml(html: string): AlimtalkListRow[] {
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
    throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable');
  }
  if (LOGIN_PAGE_RE.test(html)) {
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }
  const tableMatches = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)];
  if (tableMatches.length === 0) {
    throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable');
  }
  const rows: AlimtalkListRow[] = [];
  for (const tableMatch of tableMatches) {
    const tableBody = tableMatch[1] ?? '';
    const trMatches = [...tableBody.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)];
    for (const trMatch of trMatches) {
      const trAttrs = trMatch[1] ?? '';
      const trInner = trMatch[2] ?? '';
      const tdMatches = [...trInner.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)];
      if (tdMatches.length === 0) continue;
      if (tdMatches.length === 1) {
        const colspan = Number(readTagAttr(tdMatches[0]![1] ?? '', 'colspan') ?? '1');
        const txt = cleanCell(stripTags(tdMatches[0]![2] ?? ''));
        if (colspan > 1 || !txt || ALIMTALK_NO_DATA_RE.test(txt)) continue;
      }
      const cells = tdMatches.map(td => cleanCell(stripTags(td[2] ?? '')));
      if (cells.every(c => !c)) continue;
      if (rows.length >= MAX_ALIMTALK_LIST_ROWS) {
        throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable');
      }
      const alimKeyAttr = readTagAttr(trAttrs, 'data-alim-key')
        ?? /cancelAlimtalk\(\s*['"]?([1-9][0-9]{0,14})['"]?\s*\)/.exec(trInner)?.[1]
        ?? /alim_key["']?\s*[:=]\s*["']?([1-9][0-9]{0,14})/.exec(trInner)?.[1]
        ?? null;
      const alimKey = alimKeyAttr ? normalizeNonNegativeInt(alimKeyAttr) : null;
      const reportSeqAttr = readTagAttr(trAttrs, 'data-report-seq')
        ?? /report_seq["']?\s*[:=]\s*["']?([1-9][0-9]{0,14})/.exec(trInner)?.[1]
        ?? null;
      const reportSeq = reportSeqAttr ? normalizePositiveKey(reportSeqAttr) : null;
      const studentKeyAttr = readTagAttr(trAttrs, 'data-stu-pri-no')
        ?? /stu_pri_no["']?\s*[:=]\s*["']?([1-9][0-9]{0,14})/.exec(trInner)?.[1]
        ?? null;
      const studentKey = studentKeyAttr ? normalizePositiveKey(studentKeyAttr) : null;

      const sentAt = cells.find(c => /\b20\d{2}[-./]\d{2}[-./]\d{2}\b/.test(c)) ?? null;
      const dateMatch = sentAt ? /(20\d{2})[-./](\d{2})[-./](\d{2})/.exec(sentAt) : null;
      const reportDateAttr = readTagAttr(trAttrs, 'data-report-date');
      const reportDate = reportDateAttr
        ?? (dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null);
      const reportDateSource = reportDateAttr ? 'attr' as const : dateMatch ? 'sent_at' as const : null;
      const studentName = cells[1] || null;
      const templateTitle = cells[2] || null;
      const status = cells[3] || null;
      const sender = cells[4] || null;
      const statusJoined = `${status ?? ''} ${cells.join(' ')}`;
      const isCancelled = /취소|cancel/i.test(statusJoined);
      const isReserved = !isCancelled && /예약|reserve|scheduled|발송대기/i.test(statusJoined);

      rows.push({
        alimKey,
        reportSeq,
        studentKey,
        studentName,
        sentAt,
        reportDate,
        templateTitle,
        status,
        isReserved,
        isCancelled,
        reportDateSource,
        sender,
        cells,
      });
    }
  }
  return rows;
}

/**
 * Whether a list row is the dispatch `alimKey`: the key the row's markup names (`data-alim-key`, the cancel
 * control), or, when the markup names none (a delivered row has no cancel control), a cell that is exactly the key.
 */
export function alimtalkListRowHasKey(row: AlimtalkListRow, alimKey: number): boolean {
  if (row.alimKey !== null) return row.alimKey === alimKey;
  return row.cells.includes(String(alimKey));
}

// ---- 3. Strict Pre-Send Idempotency Gate ----------------------------------------------------------

export interface AlimtalkDedupConflict {
  reportSeq: string;
  studentKey: string | null;
  source: 'allList_sent_alim_key' | 'alimtalk_list_match';
  existingAlimKey: number | null;
  isReserved: boolean;
}

/**
 * Evaluates pre-send idempotency against BOTH `send_studyreport_alimtalk.jsp` (`sent_alim_key > 0`)
 * and live `AlimtalkList` rows (excluding cancelled rows). Returns PII-free conflicts.
 */
export function detectAlimtalkDuplicates(
  targets: readonly AlimtalkTargetEntry[],
  reportDate: string,
  alimtalkListRows: readonly AlimtalkListRow[],
): AlimtalkDedupConflict[] {
  const conflicts: AlimtalkDedupConflict[] = [];
  const activeRows = alimtalkListRows.filter(row => !row.isCancelled);

  for (const target of targets) {
    if (target.sent_alim_key > 0) {
      conflicts.push({
        reportSeq: target.report_seq,
        studentKey: target.stu_pri_no,
        source: 'allList_sent_alim_key',
        existingAlimKey: target.sent_alim_key,
        isReserved: target.sent_is_reserve,
      });
      continue;
    }
    const matchingRow = activeRows.find(row => {
      if (row.reportSeq && row.reportSeq === target.report_seq) return true;
      const sameDate = row.reportDate === reportDate;
      if (!sameDate) return false;
      if (target.stu_pri_no && row.studentKey && row.studentKey === target.stu_pri_no) return true;
      if (target.student_name && (row.studentName === target.student_name || row.cells.some(c => c === target.student_name))) {
        return true;
      }
      return false;
    });
    if (matchingRow) {
      conflicts.push({
        reportSeq: target.report_seq,
        studentKey: target.stu_pri_no,
        source: 'alimtalk_list_match',
        existingAlimKey: matchingRow.alimKey,
        isReserved: matchingRow.isReserved,
      });
    }
  }

  return conflicts;
}

// ---- 4. Plan (`--dry-run`) & Execute (`sendMultiStudyReport`) & Cancel (`cancelAlimtalk`) ---------

export interface PlanAlimtalkDispatchRequest {
  allReportSeqList: readonly string[];
  targetReportSeqList: readonly string[];
  reportDate: string;
  /** `""` for immediate send, or `"yyyy-MM-dd HH:mm"` in KST for scheduled send. */
  reserveDateTime?: string;
  /** Explicit override allowing re-dispatch even if `sent_alim_key > 0` or `AlimtalkList` has an existing send. */
  allowResend?: boolean;
  now?: number;
}

export interface AlimtalkTargetSummary {
  reportSeq: string;
  studentKey: string | null;
  priorSentAlimKey: number;
  priorIsReserve: boolean;
  priorSentDatetime: string | null;
}

export interface SendMultiStudyReportPayload {
  schoolKey: string;
  sendUserKey: string;
  targetData: Readonly<Record<string, unknown>>[];
  reserveDateTime: string;
  reportDate: string;
}

export interface AlimtalkDispatchPlan {
  protocol: 'studyreport_alimtalk_v4';
  planSha256: string;
  mode: 'immediate' | 'scheduled';
  schoolKey: string;
  sendUserKey: string;
  reportDate: string;
  reserveDateTime: string;
  allowResend: boolean;
  allReportSeqList: string[];
  targetReportSeqList: string[];
  targetSummary: AlimtalkTargetSummary[];
  sendPayload: SendMultiStudyReportPayload;
  createdAt: string;
  expiresAt: string;
  writesAttempted: 0;
  automaticRetryAllowed: false;
}

/** Deterministic plan digest bound to the single teacher approval gate (includes 15-minute `expiresAt`). */
export function computeAlimtalkPlanSha256(plan: {
  schoolKey: string;
  sendUserKey: string;
  reportDate: string;
  reserveDateTime: string;
  allowResend: boolean;
  targetReportSeqList: readonly string[];
  targetData: readonly Readonly<Record<string, unknown>>[];
  expiresAt: string;
}): string {
  return sha256Hex(canonicalJson({
    protocol: 'studyreport_alimtalk_v4',
    schoolKey: plan.schoolKey,
    sendUserKey: plan.sendUserKey,
    reportDate: plan.reportDate,
    reserveDateTime: plan.reserveDateTime,
    allowResend: plan.allowResend,
    targetReportSeqList: [...plan.targetReportSeqList],
    targetDataSha256: sha256Hex(canonicalJson(plan.targetData)),
    expiresAt: plan.expiresAt,
  }));
}

/**
 * Verifies an Alimtalk dispatch plan's approval digest (including bound `expiresAt`) and TTL
 * strictly offline (0 HTTP calls). Shared by `edu-ops alimtalk send` (before opening any write
 * session or saving StudyReport) and `executeAlimtalkDispatch`.
 */
export function verifyAlimtalkPlanApproval(
  plan: AlimtalkDispatchPlan,
  approvedPlanSha256: string | undefined,
  nowMs: number = Date.now(),
): void {
  if (!approvedPlanSha256 || typeof approvedPlanSha256 !== 'string' || !SHA256_HEX.test(approvedPlanSha256)) {
    throw new DailyReportAlimtalkRefusal('user_approval_required');
  }
  if (
    !isRecord(plan) ||
    plan.protocol !== 'studyreport_alimtalk_v4' ||
    typeof plan.planSha256 !== 'string' ||
    !SHA256_HEX.test(plan.planSha256) ||
    typeof plan.expiresAt !== 'string' ||
    typeof plan.schoolKey !== 'string' ||
    typeof plan.sendUserKey !== 'string' ||
    typeof plan.reportDate !== 'string' ||
    typeof plan.reserveDateTime !== 'string' ||
    typeof plan.allowResend !== 'boolean' ||
    !Array.isArray(plan.targetReportSeqList) ||
    !isRecord(plan.sendPayload) ||
    !Array.isArray(plan.sendPayload.targetData)
  ) {
    throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid');
  }
  validateReserveDateTime(plan.reserveDateTime);
  if (plan.sendPayload.reserveDateTime !== plan.reserveDateTime ||
      plan.sendPayload.schoolKey !== plan.schoolKey ||
      plan.sendPayload.sendUserKey !== plan.sendUserKey ||
      plan.sendPayload.reportDate !== plan.reportDate) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }
  const expiresMs = Date.parse(plan.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid');
  }
  const recomputed = computeAlimtalkPlanSha256({
    schoolKey: plan.schoolKey,
    sendUserKey: plan.sendUserKey,
    reportDate: plan.reportDate,
    reserveDateTime: plan.reserveDateTime,
    allowResend: plan.allowResend,
    targetReportSeqList: plan.targetReportSeqList,
    targetData: plan.sendPayload.targetData,
    expiresAt: plan.expiresAt,
  });
  if (plan.planSha256 !== recomputed || approvedPlanSha256 !== recomputed) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }
  if (nowMs > expiresMs) {
    throw new DailyReportAlimtalkRefusal('approval_expired');
  }
}

/**
 * `--dry-run` preview for StudyReport Alimtalk send/schedule.
 * Performs 0 write requests, checks pre-send idempotency against both `send_studyreport_alimtalk.jsp`
 * and `AlimtalkList`, and emits a deterministic `planSha256` for single teacher approval.
 */
export async function planAlimtalkDispatch(
  transport: Pick<DailyReportAlimtalkTransport, 'get'>,
  request: PlanAlimtalkDispatchRequest,
): Promise<AlimtalkDispatchPlan> {
  const reserveDateTime = validateReserveDateTime(request.reserveDateTime ?? '');
  const allowResend = request.allowResend === true;
  const pagePath = buildSendStudyReportPagePath({
    allReportSeqList: request.allReportSeqList,
    targetReportSeqList: request.targetReportSeqList,
    reportDate: request.reportDate,
  });

  const [pageResp, listResp] = await Promise.all([
    transport.get(pagePath),
    transport.get(ALIMTALK_LIST_PATH),
  ]);
  if (pageResp.status < 200 || pageResp.status >= 300) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable', {httpStatus: pageResp.status});
  }
  if (listResp.status < 200 || listResp.status >= 300) {
    throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable', {httpStatus: listResp.status});
  }

  const page = parseSendStudyReportAlimtalkPage(pageResp.body);
  const listRows = parseAlimtalkListHtml(listResp.body);

  if (page.reportDate !== request.reportDate) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable');
  }

  const normalizedTargets = [...new Set(request.targetReportSeqList.map(s => normalizePositiveKey(s)!))];
  const normalizedAll = [...new Set(request.allReportSeqList.map(s => normalizePositiveKey(s)!))];
  const bySeq = new Map(page.allList.map(entry => [entry.report_seq, entry]));
  const selectedTargets: AlimtalkTargetEntry[] = [];
  for (const seq of normalizedTargets) {
    const found = bySeq.get(seq);
    if (!found) {
      // The page lists only the reports of all_report_seq_list on that date; a student or record key lands here.
      throw new DailyReportAlimtalkRefusal('alimtalk_target_not_found', {missingReportSeq: seq});
    }
    selectedTargets.push(found);
  }

  const conflicts = detectAlimtalkDuplicates(selectedTargets, page.reportDate, listRows);
  if (conflicts.length > 0 && !allowResend) {
    throw new DailyReportAlimtalkRefusal('alimtalk_already_sent', {
      conflictReportSeqs: conflicts.map(c => c.reportSeq),
      conflictCount: conflicts.length,
    });
  }

  const targetData = selectedTargets.map(t => t.raw);
  const sendPayload: SendMultiStudyReportPayload = {
    schoolKey: page.schoolKey,
    sendUserKey: page.sendUserKey,
    targetData,
    reserveDateTime,
    reportDate: page.reportDate,
  };
  const nowMs = request.now ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ALIMTALK_PLAN_TTL_MS).toISOString();
  const planSha256 = computeAlimtalkPlanSha256({
    schoolKey: page.schoolKey,
    sendUserKey: page.sendUserKey,
    reportDate: page.reportDate,
    reserveDateTime,
    allowResend,
    targetReportSeqList: normalizedTargets,
    targetData,
    expiresAt,
  });
  const targetSummary: AlimtalkTargetSummary[] = selectedTargets.map(t => ({
    reportSeq: t.report_seq,
    studentKey: t.stu_pri_no,
    priorSentAlimKey: t.sent_alim_key,
    priorIsReserve: t.sent_is_reserve,
    priorSentDatetime: t.sent_datetime,
  }));

  return {
    protocol: 'studyreport_alimtalk_v4',
    planSha256,
    mode: reserveDateTime === '' ? 'immediate' : 'scheduled',
    schoolKey: page.schoolKey,
    sendUserKey: page.sendUserKey,
    reportDate: page.reportDate,
    reserveDateTime,
    allowResend,
    allReportSeqList: normalizedAll,
    targetReportSeqList: normalizedTargets,
    targetSummary,
    sendPayload,
    createdAt,
    expiresAt,
    writesAttempted: 0,
    automaticRetryAllowed: false,
  };
}

export interface ExecuteAlimtalkDispatchParams {
  plan: AlimtalkDispatchPlan;
  approvedPlanSha256?: string;
  now?: number;
  ledgerFence?: AlimtalkLedgerFence;
  updateCache?: (rows: readonly {alimKey: number; studentKey: string; reportSeq: string; reportDate: string; isReserve: boolean}[]) => void;
}

export type ExecuteAlimtalkDispatchResult =
  | {
    status: 'sent_confirmed' | 'scheduled_confirmed';
    effectStatus: 'confirmed';
    planSha256: string;
    mode: 'immediate' | 'scheduled';
    sentAlimKeys: number[];
    readbackVerified: true;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  }
  | {
    status: 'unverified' | 'uncertain';
    effectStatus: 'uncertain';
    planSha256: string;
    mode: 'immediate' | 'scheduled';
    reasonCode: 'transport_uncertain' | 'alimtalk_send_failed' | 'alimtalk_response_unreadable' | 'readback_unconfirmed';
    sentAlimKeys: number[];
    readbackVerified: false;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  };

/**
 * Executes a single teacher-approved Alimtalk dispatch (`sendMultiStudyReport`).
 * - Verifies `approvedPlanSha256` matches recomputed `planSha256` and expiry BEFORE any HTTP call.
 * - Requires fresh auth.
 * - Re-checks live dedup (`send_studyreport_alimtalk.jsp` + `AlimtalkList`) before POST.
 * - Sends ONE JSON UTF-8 POST with 0 auto-retries; transport or response uncertainty returns `effectStatus: "uncertain"`.
 * - Performs post-send readback to confirm server-assigned `sent_alim_key` / `AlimtalkList` row.
 */
export async function executeAlimtalkDispatch(
  transport: DailyReportAlimtalkTransport,
  params: ExecuteAlimtalkDispatchParams,
): Promise<ExecuteAlimtalkDispatchResult> {
  const {plan, approvedPlanSha256, ledgerFence} = params;
  const nowMs = params.now ?? Date.now();
  verifyAlimtalkPlanApproval(plan, approvedPlanSha256, nowMs);

  try {
    await transport.requireFreshAuth();
  } catch (error) {
    if (error instanceof DailyReportAlimtalkRefusal) throw error;
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }

  // Live pre-send dedup re-check immediately before POST
  const pagePath = buildSendStudyReportPagePath({
    allReportSeqList: plan.allReportSeqList,
    targetReportSeqList: plan.targetReportSeqList,
    reportDate: plan.reportDate,
  });
  const [prePageResp, preListResp] = await Promise.all([
    transport.get(pagePath),
    transport.get(ALIMTALK_LIST_PATH),
  ]);
  if (prePageResp.status < 200 || prePageResp.status >= 300) {
    throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable', {httpStatus: prePageResp.status});
  }
  if (preListResp.status < 200 || preListResp.status >= 300) {
    throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable', {httpStatus: preListResp.status});
  }
  const prePage = parseSendStudyReportAlimtalkPage(prePageResp.body);
  const preList = parseAlimtalkListHtml(preListResp.body);
  const preBySeq = new Map(prePage.allList.map(e => [e.report_seq, e]));
  const preTargets = plan.targetReportSeqList.map(seq => {
    const entry = preBySeq.get(seq);
    if (!entry) throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {missingReportSeq: seq});
    return entry;
  });
  const priorKeyBySeq = new Map(preTargets.map(t => [t.report_seq, t.sent_alim_key]));

  if (!plan.allowResend) {
    const conflicts = detectAlimtalkDuplicates(preTargets, plan.reportDate, preList);
    if (conflicts.length > 0) {
      throw new DailyReportAlimtalkRefusal('alimtalk_already_sent', {
        conflictReportSeqs: conflicts.map(c => c.reportSeq),
        conflictCount: conflicts.length,
      });
    }
  }

  if (ledgerFence) {
    await ledgerFence.beginDispatch({
      planSha256: plan.planSha256,
      reportDate: plan.reportDate,
      targetReportSeqs: plan.targetReportSeqList,
      targets: plan.targetSummary.map(t => ({reportSeq: t.reportSeq, studentKey: t.studentKey})),
      reserveDateTime: plan.reserveDateTime,
    });
  }

  // Single POST, 0 auto-retries
  let postResp: HttpResponseLike;
  try {
    postResp = await transport.postJson(
      ALIMTALK_SEND_PATH,
      JSON.stringify(plan.sendPayload),
      {'Content-Type': 'application/json; charset=utf-8'},
    );
  } catch {
    await ledgerFence?.markUncertain?.({planSha256: plan.planSha256, reasonCode: 'transport_uncertain'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      planSha256: plan.planSha256,
      mode: plan.mode,
      reasonCode: 'transport_uncertain',
      sentAlimKeys: [],
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(postResp.body);
  } catch {
    await ledgerFence?.markUncertain?.({planSha256: plan.planSha256, reasonCode: 'alimtalk_response_unreadable'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      planSha256: plan.planSha256,
      mode: plan.mode,
      reasonCode: 'alimtalk_response_unreadable',
      sentAlimKeys: [],
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  if (postResp.status < 200 || postResp.status >= 300 || !isRecord(parsedBody) || parsedBody.result !== 'OK') {
    const reasonCode = isRecord(parsedBody) && typeof parsedBody.fail_message === 'string'
      ? 'alimtalk_send_failed' as const
      : 'alimtalk_response_unreadable' as const;
    await ledgerFence?.markUncertain?.({planSha256: plan.planSha256, reasonCode});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      planSha256: plan.planSha256,
      mode: plan.mode,
      reasonCode,
      sentAlimKeys: [],
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  // Post-send readback
  try {
    const [postPageResp, postListResp] = await Promise.all([
      transport.get(pagePath),
      transport.get(ALIMTALK_LIST_PATH),
    ]);
    if (postPageResp.status < 200 || postPageResp.status >= 300 || postListResp.status < 200 || postListResp.status >= 300) {
      return {
        status: 'unverified',
        effectStatus: 'uncertain',
        planSha256: plan.planSha256,
        mode: plan.mode,
        reasonCode: 'readback_unconfirmed',
        sentAlimKeys: [],
        readbackVerified: false,
        writesAttempted: 1,
        automaticRetryAllowed: false,
      };
    }
    const postPage = parseSendStudyReportAlimtalkPage(postPageResp.body);
    const postList = parseAlimtalkListHtml(postListResp.body);
    const postBySeq = new Map(postPage.allList.map(e => [e.report_seq, e]));
    const sentAlimKeys: number[] = [];
    const cacheRows: Array<{alimKey: number; studentKey: string; reportSeq: string; reportDate: string; isReserve: boolean}> = [];
    let allConfirmed = postPage.reportDate === plan.reportDate;
    // Keyed on the server-assigned `sent_alim_key` of the target page and the one live list row that carries
    // that key. The list has no delivery-state text (its 4th cell is the template title), so an immediate send
    // is confirmed by the row's presence, not cancelled and not reserved; a scheduled one by a reserved row.
    for (const seq of plan.targetReportSeqList) {
      const entry = postBySeq.get(seq);
      const target = plan.targetSummary.find(t => t.reportSeq === seq);
      const key = entry?.sent_alim_key ?? 0;
      const rows = key > 0 ? postList.filter(r => alimtalkListRowHasKey(r, key)) : [];
      const row = rows.length === 1 && !rows[0]!.isCancelled ? rows[0] : undefined;
      const reserved = plan.mode === 'scheduled';
      if (!entry || !target?.studentKey || entry.stu_pri_no !== target.studentKey ||
          entry.sent_alim_key <= 0 || (plan.allowResend && entry.sent_alim_key === priorKeyBySeq.get(seq)) ||
          entry.sent_is_reserve !== reserved || !row || row.isReserved !== reserved ||
          (row.reportSeq !== null && row.reportSeq !== seq) ||
          (row.studentKey !== null && row.studentKey !== target.studentKey) ||
          (row.reportDateSource === 'attr' && row.reportDate !== plan.reportDate)) {
        allConfirmed = false;
        continue;
      }
      sentAlimKeys.push(entry.sent_alim_key);
      cacheRows.push({alimKey: entry.sent_alim_key, studentKey: target.studentKey, reportSeq: seq, reportDate: plan.reportDate, isReserve: reserved});
    }

    if (!allConfirmed) {
      return {
        status: 'unverified',
        effectStatus: 'uncertain',
        planSha256: plan.planSha256,
        mode: plan.mode,
        reasonCode: 'readback_unconfirmed',
        sentAlimKeys,
        readbackVerified: false,
        writesAttempted: 1,
        automaticRetryAllowed: false,
      };
    }

    const confirmedStatus = plan.mode === 'scheduled' ? 'scheduled_confirmed' as const : 'sent_confirmed' as const;
    params.updateCache?.(cacheRows);
    await ledgerFence?.settleDispatch?.({planSha256: plan.planSha256, outcome: confirmedStatus, sentAlimKeys});
    return {
      status: confirmedStatus,
      effectStatus: 'confirmed',
      planSha256: plan.planSha256,
      mode: plan.mode,
      sentAlimKeys,
      readbackVerified: true,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  } catch {
    return {
      status: 'unverified',
      effectStatus: 'uncertain',
      planSha256: plan.planSha256,
      mode: plan.mode,
      reasonCode: 'readback_unconfirmed',
      sentAlimKeys: [],
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
}

export interface CancelAlimtalkPlan {
  protocol: 'cancel_alimtalk_v4';
  planSha256: string;
  alimKey: number;
  reportDate?: string;
  allReportSeqList?: string[];
  targetReportSeqList?: string[];
}

export function planCancelAlimtalk(input: {
  alimKey: number | string;
  reportDate?: string;
  allReportSeqList?: readonly string[];
  targetReportSeqList?: readonly string[];
}): CancelAlimtalkPlan {
  const alimKey = normalizeNonNegativeInt(input.alimKey);
  if (alimKey === null || alimKey <= 0) {
    throw new DailyReportAlimtalkRefusal('alimtalk_plan_invalid', {field: 'alimKey'});
  }
  const canonical = {
    protocol: 'cancel_alimtalk_v4' as const,
    alimKey,
    ...(input.reportDate ? {reportDate: input.reportDate} : {}),
    ...(input.targetReportSeqList ? {targetReportSeqList: [...input.targetReportSeqList]} : {}),
  };
  return {
    protocol: 'cancel_alimtalk_v4',
    planSha256: sha256Hex(canonicalJson(canonical)),
    alimKey,
    ...(input.reportDate ? {reportDate: input.reportDate} : {}),
    ...(input.allReportSeqList ? {allReportSeqList: [...input.allReportSeqList]} : {}),
    ...(input.targetReportSeqList ? {targetReportSeqList: [...input.targetReportSeqList]} : {}),
  };
}

export interface CancelScheduledAlimtalkParams {
  alimKey: number | string;
  approvedPlanSha256?: string;
  reportDate?: string;
  allReportSeqList?: readonly string[];
  targetReportSeqList?: readonly string[];
}

export type CancelScheduledAlimtalkResult =
  | {
    status: 'cancelled_confirmed';
    effectStatus: 'confirmed';
    alimKey: number;
    readbackVerified: true;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  }
  | {
    status: 'unverified' | 'uncertain';
    effectStatus: 'uncertain';
    alimKey: number;
    reasonCode: 'transport_uncertain' | 'alimtalk_cancel_failed' | 'readback_unconfirmed';
    readbackVerified: false;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  };

/**
 * Cancels a scheduled Alimtalk (`POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=cancelAlimtalk`).
 * Verifies the dispatch is scheduled (`sent_is_reserve`) before posting (refuses `alimtalk_not_cancellable`
 * for already-delivered dispatches with 0 POSTs), verifies `{result: "OK"}`, and confirms via readback.
 */
export async function cancelScheduledAlimtalk(
  transport: DailyReportAlimtalkTransport,
  params: CancelScheduledAlimtalkParams,
): Promise<CancelScheduledAlimtalkResult> {
  const plan = planCancelAlimtalk(params);
  if (!params.approvedPlanSha256 || !SHA256_HEX.test(params.approvedPlanSha256)) {
    throw new DailyReportAlimtalkRefusal('user_approval_required');
  }
  if (params.approvedPlanSha256 !== plan.planSha256) {
    throw new DailyReportAlimtalkRefusal('approval_plan_mismatch');
  }

  try {
    await transport.requireFreshAuth();
  } catch (error) {
    if (error instanceof DailyReportAlimtalkRefusal) throw error;
    throw new DailyReportAlimtalkRefusal('authentication_required');
  }

  // Verify the dispatch is currently a scheduled (reserved) Alimtalk before sending cancel POST
  const listResp = await transport.get(ALIMTALK_LIST_PATH);
  if (listResp.status < 200 || listResp.status >= 300) {
    throw new DailyReportAlimtalkRefusal('alimtalk_list_unreadable', {httpStatus: listResp.status});
  }
  const listRows = parseAlimtalkListHtml(listResp.body);
  let verifiedReserved = listRows.some(r => r.alimKey === plan.alimKey && r.isReserved && !r.isCancelled);
  let explicitlyNonCancellable = listRows.some(r => r.alimKey === plan.alimKey && (!r.isReserved || r.isCancelled));

  if (plan.reportDate && plan.allReportSeqList?.length && plan.targetReportSeqList?.length) {
    const pagePath = buildSendStudyReportPagePath({
      allReportSeqList: plan.allReportSeqList,
      targetReportSeqList: plan.targetReportSeqList,
      reportDate: plan.reportDate,
    });
    const pageResp = await transport.get(pagePath);
    if (pageResp.status < 200 || pageResp.status >= 300) {
      throw new DailyReportAlimtalkRefusal('alimtalk_target_page_unreadable', {httpStatus: pageResp.status});
    }
    const page = parseSendStudyReportAlimtalkPage(pageResp.body);
    const matchingEntry = page.allList.find(e => e.sent_alim_key === plan.alimKey);
    if (matchingEntry) {
      if (matchingEntry.sent_is_reserve) verifiedReserved = true;
      else explicitlyNonCancellable = true;
    }
  }

  if (explicitlyNonCancellable || !verifiedReserved) {
    throw new DailyReportAlimtalkRefusal('alimtalk_not_cancellable', {alimKey: plan.alimKey});
  }

  let postResp: HttpResponseLike;
  try {
    postResp = await transport.postJson(
      ALIMTALK_CANCEL_PATH,
      JSON.stringify({alim_key: plan.alimKey}),
      {'Content-Type': 'application/json; charset=utf-8'},
    );
  } catch {
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      alimKey: plan.alimKey,
      reasonCode: 'transport_uncertain',
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(postResp.body);
  } catch {
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      alimKey: plan.alimKey,
      reasonCode: 'alimtalk_cancel_failed',
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  if (postResp.status < 200 || postResp.status >= 300 || !isRecord(parsed) || parsed.result !== 'OK') {
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      alimKey: plan.alimKey,
      reasonCode: 'alimtalk_cancel_failed',
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  // Post-cancel readback
  try {
    const afterListResp = await transport.get(ALIMTALK_LIST_PATH);
    if (afterListResp.status < 200 || afterListResp.status >= 300) {
      return {
        status: 'unverified',
        effectStatus: 'uncertain',
        alimKey: plan.alimKey,
        reasonCode: 'readback_unconfirmed',
        readbackVerified: false,
        writesAttempted: 1,
        automaticRetryAllowed: false,
      };
    }
    const afterRows = parseAlimtalkListHtml(afterListResp.body);
    const matchingAfter = afterRows.filter(r => r.alimKey === plan.alimKey);
    if (matchingAfter.length !== 1 || !matchingAfter[0]!.isCancelled) {
      return {
        status: 'unverified',
        effectStatus: 'uncertain',
        alimKey: plan.alimKey,
        reasonCode: 'readback_unconfirmed',
        readbackVerified: false,
        writesAttempted: 1,
        automaticRetryAllowed: false,
      };
    }
    return {
      status: 'cancelled_confirmed',
      effectStatus: 'confirmed',
      alimKey: plan.alimKey,
      readbackVerified: true,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  } catch {
    return {
      status: 'unverified',
      effectStatus: 'uncertain',
      alimKey: plan.alimKey,
      reasonCode: 'readback_unconfirmed',
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
}
