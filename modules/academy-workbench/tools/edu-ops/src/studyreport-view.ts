import { lstatSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ACADEMY_ORIGIN,
  StaleSessionError,
  executeWithOwnerSession,
  isStaleSessionResponse,
  sourceDomParser,
  type AcademyCredential,
  type AcademyPrincipal,
  type SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import type { DailyReportAlimtalkTransport } from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import {
  DAY_RECORD_HISTORY_FIELDS,
  dayRecordMainBody,
  parseDayRecordHistoryPage,
  type DayRecordHistoryField,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts';
import { sha256Hex } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import { mapAlimtalkRefusal } from './alimtalk.ts';
import { writeNewFile } from './lesson.ts';
import {
  createGuardedReadTransport,
  parseStudentSelectorArg,
  resolveStudentLive,
  withReadOnlyLmsClient,
  type ReaderRuntime,
} from './readers.ts';
import {
  KEY_DIGITS,
  executeInStrictReadMode,
  guardReadOnlyRequest,
  redactSensitive,
  refuse,
  resolveDateInput,
} from './types.ts';

export const STUDYREPORT_VIEW_ROW_PROTOCOL = 'studyreport_view_row_v1' as const;

const DAY_RECORD_PATH = '/servlet/controller.cct.tutor.DayRecordServlet';
const ALLOWED_CCT_PATH_PREFIX = '/servlet/controller.cct.';
const ALLOWED_CCT_PATH_RE = /^\/servlet\/controller\.cct\.[A-Za-z0-9._]+$/;
const FORBIDDEN_VIEW_CMD_PREFIX = /^(?:set|udt|del|insert|update|save|send|cancel)/i;
const MAX_VIEW_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SCRIPT_FUNCTION_CHARS = 65_536;
// eslint-disable-next-line no-control-regex
const CTRL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The inline `<script>` functions on `DayRecordServlet` `Main` that `dayRecordReadProtocol.ts`
 * already inspects (`on*`, `set*`, `open*`).
 */
export const DAY_RECORD_VIEW_FUNCTIONS = [
  'onAttn',
  'onFoPrg',
  'onFoHw',
  'onFoMm',
  'onFoStuMemo',
  'onOpenDaysMain',
  'onDailyReport',
  'setDailyTest',
  'openHomeWorkRate',
] as const;

export type DayRecordViewFunctionName = (typeof DAY_RECORD_VIEW_FUNCTIONS)[number];
const DAY_RECORD_VIEW_FUNCTION_SET: ReadonlySet<string> = new Set(DAY_RECORD_VIEW_FUNCTIONS);

export interface StudyReportViewRuntime {
  principal: AcademyPrincipal;
  credential: () => AcademyCredential;
  transport?: SourceTransport;
  alimtalkTransport?: DailyReportAlimtalkTransport;
  cacheOnly?: boolean;
  now?: () => number;
}

export interface StudyReportViewCommandInput {
  date?: string;
  student?: string;
  reportSeq?: string;
  get?: string;
  outPath?: string;
}

export interface StudyReportViewRowSummary {
  report_seq: string | null;
  stu_pri_no: string;
  record_seq: string;
  cm_seq: string;
  reportState: 'created' | 'not_created' | 'drift' | 'no_control';
}

export interface StudyReportViewRowFile {
  protocol: typeof STUDYREPORT_VIEW_ROW_PROTOCOL;
  mode: 'row';
  observedAt: string;
  lessonDate: string;
  teacherKey: string;
  row: StudyReportViewRowSummary & {
    course_seq: string | null;
  };
  fields: Record<DayRecordHistoryField, string>;
  scriptFunctions: Partial<Record<DayRecordViewFunctionName, string>>;
  functionsFound: DayRecordViewFunctionName[];
  functionsMissing: DayRecordViewFunctionName[];
}

export interface StudyReportViewRowReceipt {
  mode: 'row';
  out: string;
  bytes: number;
  sha256: string;
  lessonDate: string;
  teacherKey: string;
  row: StudyReportViewRowSummary;
  functionsFound: DayRecordViewFunctionName[];
  writesAttempted: 0;
  automaticRetryAllowed: false;
}

export interface StudyReportViewFormFieldSummary {
  name: string | null;
  type: string;
  valueLength: number;
  hidden: boolean;
}

export interface StudyReportViewFormSummary {
  id: string | null;
  name: string | null;
  action: string | null;
  method: string | null;
  fields: StudyReportViewFormFieldSummary[];
}

export interface StudyReportViewHtmlSummary {
  formCount: number;
  forms: StudyReportViewFormSummary[];
}

export interface StudyReportViewGetReceipt {
  mode: 'get';
  reportSeq: string;
  pathname: string;
  out: string;
  httpStatus: number;
  bytes: number;
  sha256: string;
  contentType: string | null;
  htmlSummary: StudyReportViewHtmlSummary;
  writesAttempted: 0;
  automaticRetryAllowed: false;
}

export type StudyReportViewCommandOutput = StudyReportViewRowReceipt | StudyReportViewGetReceipt;

function assertOutputNotExists(outPath: string): void {
  const parent = dirname(outPath);
  let parentStat;
  try {
    parentStat = statSync(parent);
  } catch {
    refuse('invalid_input', 'output_path_invalid', [outPath], 'Output directory does not exist or is not accessible.');
  }
  if (!parentStat.isDirectory()) {
    refuse('invalid_input', 'output_path_invalid', [outPath], 'Output parent path is not a directory.');
  }
  try {
    lstatSync(outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    refuse('invalid_input', 'output_path_invalid', [outPath], 'Cannot inspect the output path.');
  }
  refuse('invalid_input', 'output_exists', [outPath], 'Refused to overwrite an existing file; pass a new path.');
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'of',
  'else',
  'do',
]);

function canStartRegex(prevNonWsChar: string, prevWord: string): boolean {
  if (!prevNonWsChar) return true;
  if ('(,=:[!&|?{};+-*%~^<>'.includes(prevNonWsChar)) return true;
  if (prevWord && REGEX_PRECEDING_KEYWORDS.has(prevWord)) return true;
  return false;
}

function skipJsString(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    i++;
  }
  return source.length;
}

function skipJsRegex(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '\n' || c === '\r') return i;
    if (inClass) {
      if (c === ']') inClass = false;
      i++;
      continue;
    }
    if (c === '[') {
      inClass = true;
      i++;
      continue;
    }
    if (c === '/') {
      i++;
      while (i < source.length && /[a-z]/i.test(source[i]!)) i++;
      return i;
    }
    i++;
  }
  return source.length;
}

function scanBalancedFunctionBody(source: string, fnStart: number, openBrace: number): string | null {
  let depth = 0;
  let prevNonWsChar = '';
  let prevWord = '';
  for (let i = openBrace; i < source.length; i++) {
    if (i - fnStart > MAX_SCRIPT_FUNCTION_CHARS) return null;
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl < 0) return null;
      i = nl;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      i = skipJsString(source, i, c) - 1;
      prevNonWsChar = c;
      prevWord = '';
      continue;
    }
    if (c === '/' && canStartRegex(prevNonWsChar, prevWord)) {
      i = skipJsRegex(source, i) - 1;
      prevNonWsChar = '/';
      prevWord = '';
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
      prevWord = source.slice(i, j);
      prevNonWsChar = source[j - 1]!;
      i = j - 1;
      continue;
    }
    if (!/\s/.test(c)) {
      prevNonWsChar = c;
      prevWord = '';
    }
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(fnStart, i + 1);
      }
    }
  }
  return null;
}

/**
 * Extracts the full source text of each allowlisted inline `<script>` function on a `DayRecordServlet` `Main` page.
 * Does not execute JavaScript and skips external `<script src="...">` tags.
 */
export function extractDayRecordViewFunctions(
  html: string,
): {
  scriptFunctions: Partial<Record<DayRecordViewFunctionName, string>>;
  functionsFound: DayRecordViewFunctionName[];
  functionsMissing: DayRecordViewFunctionName[];
} {
  const doc = sourceDomParser.parseFromString(html, 'text/html');
  const collected = new Map<DayRecordViewFunctionName, string>();

  for (const script of doc.querySelectorAll('script')) {
    if (script.hasAttribute('src')) continue;
    const source = script.textContent ?? '';
    if (!source) continue;

    let prevNonWsChar = '';
    let prevWord = '';
    for (let i = 0; i < source.length; i++) {
      const c = source[i]!;
      const next = source[i + 1];
      if (c === '/' && next === '/') {
        const nl = source.indexOf('\n', i + 2);
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (c === '/' && next === '*') {
        const end = source.indexOf('*/', i + 2);
        if (end < 0) break;
        i = end + 1;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        i = skipJsString(source, i, c) - 1;
        prevNonWsChar = c;
        prevWord = '';
        continue;
      }
      if (c === '/' && canStartRegex(prevNonWsChar, prevWord)) {
        i = skipJsRegex(source, i) - 1;
        prevNonWsChar = '/';
        prevWord = '';
        continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        let j = i + 1;
        while (j < source.length && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
        const word = source.slice(i, j);
        if (word === 'function') {
          const rest = source.slice(i);
          const m = /^function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/.exec(rest);
          if (m && DAY_RECORD_VIEW_FUNCTION_SET.has(m[1]!)) {
            const fnName = m[1]! as DayRecordViewFunctionName;
            const openBrace = i + m[0].length - 1;
            const fullSource = scanBalancedFunctionBody(source, i, openBrace);
            if (fullSource && !collected.has(fnName)) {
              collected.set(fnName, fullSource);
            }
          }
        }
        prevWord = word;
        prevNonWsChar = source[j - 1]!;
        i = j - 1;
        continue;
      }
      if (!/\s/.test(c)) {
        prevNonWsChar = c;
        prevWord = '';
      }
    }
  }

  const scriptFunctions: Partial<Record<DayRecordViewFunctionName, string>> = {};
  const functionsFound: DayRecordViewFunctionName[] = [];
  const functionsMissing: DayRecordViewFunctionName[] = [];
  for (const name of DAY_RECORD_VIEW_FUNCTIONS) {
    const src = collected.get(name);
    if (src !== undefined) {
      scriptFunctions[name] = src;
      functionsFound.push(name);
    } else {
      functionsMissing.push(name);
    }
  }
  return { scriptFunctions, functionsFound, functionsMissing };
}

/**
 * Validates a Mode 2 `--get <path-and-query>` request BEFORE any HTTP call:
 * - HTTP GET only
 * - server-relative path starting with `/servlet/controller.cct.` (no full URL, no external host, no traversal)
 * - no `reqCmd` or `p_process` starting with Set/udt/Del/Insert/Update/Save/send/cancel (case-insensitive)
 * - passes the existing `guardReadOnlyRequest` (`requestEffect === 'read'`) inside `executeInStrictReadMode`
 */
export async function validateStudyReportViewGet(
  rawPathAndQuery: string,
  method = 'GET',
  expectedReportSeq?: string,
): Promise<URL> {
  if (method.toUpperCase() !== 'GET') {
    refuse(
      'permission_block',
      'write_forbidden',
      ['studyreport view'],
      'studyreport view permits HTTP GET only.',
    );
  }
  const trimmed = rawPathAndQuery.trim();
  if (!trimmed || CTRL_CHARS.test(trimmed)) {
    refuse(
      'invalid_input',
      'studyreport_view_path_invalid',
      ['--get'],
      'Pass a server-relative path and query starting with /servlet/controller.cct.',
    );
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//') || trimmed.includes('\\')) {
    refuse(
      'permission_block',
      'studyreport_view_path_forbidden',
      ['--get'],
      'Full URLs and external hosts are forbidden; pass a server-relative path starting with /servlet/controller.cct.',
    );
  }
  if (trimmed.includes('#')) {
    refuse(
      'permission_block',
      'studyreport_view_path_forbidden',
      ['--get'],
      'URL fragments are forbidden in --get.',
    );
  }
  const qIdx = trimmed.indexOf('?');
  const rawPathname = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  if (
    !rawPathname.startsWith(ALLOWED_CCT_PATH_PREFIX) ||
    rawPathname.includes('..') ||
    rawPathname.includes('//') ||
    /%2e|%2f|%5c/i.test(rawPathname)
  ) {
    refuse(
      'permission_block',
      'studyreport_view_path_forbidden',
      [rawPathname],
      'Only server-relative paths starting with /servlet/controller.cct. are allowed.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, ACADEMY_ORIGIN);
  } catch {
    refuse(
      'invalid_input',
      'studyreport_view_path_invalid',
      ['--get'],
      'Malformed path-and-query in --get.',
    );
  }

  if (
    parsed.origin !== ACADEMY_ORIGIN ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.pathname !== rawPathname ||
    !ALLOWED_CCT_PATH_RE.test(parsed.pathname)
  ) {
    refuse(
      'permission_block',
      'studyreport_view_path_forbidden',
      [parsed.pathname],
      'Only server-relative paths under /servlet/controller.cct. on the LMS origin are allowed.',
    );
  }

  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'reqcmd' || lowerKey === 'p_process') {
      if (FORBIDDEN_VIEW_CMD_PREFIX.test(value.trim())) {
        refuse(
          'permission_block',
          'write_forbidden',
          [parsed.pathname, key],
          `Mutating ${key} operation is forbidden in read-only studyreport view.`,
        );
      }
    }
  }

  // DailyReport is only proven read-only for an existing report_seq > 0; never allow report_seq=0,
  // missing/repeated report_seq, or a report_seq that disagrees with --report-seq.
  if (
    parsed.pathname === '/servlet/controller.cct.common.CourseCommonServlet' &&
    parsed.searchParams.get('reqCmd') === 'DailyReport'
  ) {
    const seqValues = parsed.searchParams.getAll('report_seq').map((v) => v.trim());
    if (seqValues.length !== 1 || !KEY_DIGITS.test(seqValues[0]!)) {
      refuse(
        'permission_block',
        'studyreport_view_path_forbidden',
        [parsed.pathname, 'report_seq'],
        'DailyReport may only be opened with a single positive existing report_seq (> 0); report_seq 0 is unproven and forbidden.',
      );
    }
    if (expectedReportSeq && seqValues[0] !== expectedReportSeq) {
      refuse(
        'permission_block',
        'studyreport_view_path_forbidden',
        [parsed.pathname, 'report_seq'],
        'DailyReport query report_seq must match --report-seq.',
      );
    }
  }

  await executeInStrictReadMode(async () => {
    guardReadOnlyRequest(parsed.href, { method: 'GET' });
  });

  return parsed;
}

function controlValueLength(el: Element): number {
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea') {
    return ((el as HTMLTextAreaElement).value ?? el.textContent ?? '').length;
  }
  if (tag === 'select') {
    const options = [...el.querySelectorAll('option')];
    const selected =
      options.find((o) => o.hasAttribute('selected')) ??
      options.find((o) => (o as HTMLOptionElement).selected) ??
      options[0];
    if (!selected) return 0;
    return (selected.getAttribute('value') ?? selected.textContent ?? '').length;
  }
  const attrVal = el.getAttribute('value');
  if (attrVal !== null) return attrVal.length;
  const type = (el.getAttribute('type') ?? 'text').trim().toLowerCase();
  if (type === 'checkbox' || type === 'radio') return 0;
  return ((el as HTMLInputElement).value ?? '').length;
}

function isControlHidden(el: Element, type: string): boolean {
  if (type === 'hidden') return true;
  if (el.hasAttribute('hidden')) return true;
  const style = el.getAttribute('style') ?? '';
  return /\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style);
}

function sanitizeFormAction(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/;jsessionid=[^?#]*/i, '');
}

/**
 * Parses a structural summary of `<form>` elements and their controls from HTML.
 * Never includes input/textarea/select values — only `name`, `type`, `valueLength`, and `hidden`.
 */
export function summarizeStudyReportHtml(
  body: string,
  contentType: string | null,
): StudyReportViewHtmlSummary {
  const ct = (contentType ?? '').toLowerCase();
  const looksHtml =
    ct.includes('html') ||
    ct.includes('xml') ||
    (ct === '' && body.trimStart().startsWith('<'));
  if (!looksHtml || !body.trim()) {
    return { formCount: 0, forms: [] };
  }
  const doc = sourceDomParser.parseFromString(body, 'text/html');
  const forms: StudyReportViewFormSummary[] = [...doc.querySelectorAll('form')].map((form) => {
    const fields: StudyReportViewFormFieldSummary[] = [
      ...form.querySelectorAll('input, textarea, select'),
    ].map((el) => {
      const tag = el.tagName.toLowerCase();
      const type =
        tag === 'input'
          ? (el.getAttribute('type') ?? 'text').trim().toLowerCase() || 'text'
          : tag;
      return {
        name: el.getAttribute('name')?.trim() || null,
        type,
        valueLength: controlValueLength(el),
        hidden: isControlHidden(el, type),
      };
    });
    return {
      id: form.getAttribute('id')?.trim() || null,
      name: form.getAttribute('name')?.trim() || null,
      action: sanitizeFormAction(form.getAttribute('action')),
      method: form.getAttribute('method')?.trim() || null,
      fields,
    };
  });
  return { formCount: forms.length, forms };
}

async function runStudyReportViewRow(
  rt: StudyReportViewRuntime,
  input: { date: string; student: string; outPath: string },
): Promise<StudyReportViewRowReceipt> {
  const checked = ['studyreport view'];
  const nowMs = rt.now?.() ?? Date.now();
  const resolvedDate = resolveDateInput(input.date.trim(), nowMs, 'today');
  const sel = parseStudentSelectorArg(input.student.trim());
  if (!sel.studentKey && !sel.studentName) {
    refuse(
      'invalid_input',
      'studyreport_view_invalid',
      checked,
      'Pass --date <YYYY-MM-DD>, --student <name|key>, and --out <file>.',
    );
  }
  assertOutputNotExists(input.outPath);

  // Forced live read via the same read-only LMS client & parser as dailyrecord get / studyreport plan,
  // with noSessionCache (0 automatic retries) and 0 cache writes.
  const readerRt: ReaderRuntime = {
    cache: null as unknown as ReaderRuntime['cache'],
    principal: rt.principal,
    credential: rt.credential,
    transport: rt.transport,
    sessionCache: null,
    noSessionCache: true,
    fresh: true,
    cacheOnly: false,
  };

  const { value } = await withReadOnlyLmsClient(readerRt, async (client) => {
    const student = await resolveStudentLive(client, rt.principal, sel, {
      teacherKey: rt.principal.teacherKey,
    });
    const html = await client.fetchReadPage({
      path: DAY_RECORD_PATH,
      method: 'POST',
      body: dayRecordMainBody(resolvedDate, rt.principal.teacherKey),
    });
    const page = parseDayRecordHistoryPage(html, sourceDomParser.parseFromString);
    if (page.date !== null && page.date !== resolvedDate) {
      refuse(
        'parser_drift',
        'day_record_scope_conflict',
        [...checked, 'DayRecordServlet'],
        'Returned date differed from requested date.',
      );
    }
    if (page.forbiddenMarker || (page.teacherKey !== null && page.teacherKey !== rt.principal.teacherKey)) {
      refuse(
        'permission_block',
        'prior_teacher_scope_forbidden',
        [...checked, 'DayRecordServlet'],
        'studyreport view is strictly scoped to the signed-in teacher.',
      );
    }
    const mine = page.rows.filter((r) => r.studentKey === student.studentKey);
    if (mine.length === 0) {
      refuse(
        'no_data',
        'no_record_on_date',
        [...checked, 'DayRecordServlet'],
        'The student has no DailyRecord row on this date for this teacher; check the date and student.',
      );
    }
    if (mine.length > 1) {
      refuse(
        'invalid_input',
        'report_target_ambiguous',
        [...checked, 'DayRecordServlet'],
        `The student has ${mine.length} DailyRecord rows on this date; studyreport view requires a single unambiguous row.`,
      );
    }
    const targetRow = mine[0]!;
    const reportState: StudyReportViewRowSummary['reportState'] = targetRow.reportState ?? 'no_control';
    const reportSeq =
      reportState === 'created'
        ? (targetRow.reportSeq ?? null)
        : reportState === 'not_created'
          ? '0'
          : null;

    const fields = {} as Record<DayRecordHistoryField, string>;
    for (const field of DAY_RECORD_HISTORY_FIELDS) {
      const found = targetRow.fields.find((entry) => entry.field === field);
      fields[field] = typeof found?.value === 'string' ? found.value : '';
    }

    const extracted = extractDayRecordViewFunctions(html);
    return {
      studentKey: student.studentKey,
      courseKey: targetRow.courseKey ?? null,
      recordKey: targetRow.recordKey,
      membershipKey: targetRow.membershipKey,
      reportSeq,
      reportState,
      fields,
      ...extracted,
    };
  });

  const filePayload: StudyReportViewRowFile = {
    protocol: STUDYREPORT_VIEW_ROW_PROTOCOL,
    mode: 'row',
    observedAt: new Date(nowMs).toISOString(),
    lessonDate: resolvedDate,
    teacherKey: rt.principal.teacherKey,
    row: {
      report_seq: value.reportSeq,
      stu_pri_no: value.studentKey,
      record_seq: value.recordKey,
      cm_seq: value.membershipKey,
      course_seq: value.courseKey,
      reportState: value.reportState,
    },
    fields: value.fields,
    scriptFunctions: value.scriptFunctions,
    functionsFound: value.functionsFound,
    functionsMissing: value.functionsMissing,
  };

  const serialized = JSON.stringify(filePayload, null, 2) + '\n';
  writeNewFile(input.outPath, serialized);

  return redactSensitive({
    mode: 'row' as const,
    out: input.outPath,
    bytes: Buffer.byteLength(serialized, 'utf8'),
    sha256: sha256Hex(serialized),
    lessonDate: resolvedDate,
    teacherKey: rt.principal.teacherKey,
    row: {
      report_seq: value.reportSeq,
      stu_pri_no: value.studentKey,
      record_seq: value.recordKey,
      cm_seq: value.membershipKey,
      reportState: value.reportState,
    },
    functionsFound: value.functionsFound,
    writesAttempted: 0 as const,
    automaticRetryAllowed: false as const,
  });
}

async function runStudyReportViewGet(
  rt: StudyReportViewRuntime,
  input: { reportSeq: string; get: string; outPath: string },
): Promise<StudyReportViewGetReceipt> {
  const checked = ['studyreport view'];
  const reportSeq = input.reportSeq.trim();
  if (!KEY_DIGITS.test(reportSeq)) {
    refuse(
      'invalid_input',
      'studyreport_view_invalid',
      [...checked, '--report-seq'],
      'Pass a positive numeric --report-seq <n>.',
    );
  }
  assertOutputNotExists(input.outPath);

  // Strict pre-request validation + existing read guard (0 HTTP calls on refusal).
  const parsedUrl = await validateStudyReportViewGet(input.get, 'GET', reportSeq);

  const response = await executeInStrictReadMode(async () => {
    if (rt.alimtalkTransport && !rt.transport) {
      guardReadOnlyRequest(parsedUrl.href, { method: 'GET' });
      const raw = await rt.alimtalkTransport.get(parsedUrl.pathname + parsedUrl.search);
      if (Buffer.byteLength(raw.body, 'utf8') > MAX_VIEW_RESPONSE_BYTES) {
        refuse('parser_drift', 'source_response_too_large', [parsedUrl.pathname], 'LMS response exceeded 2 MB safety cap.');
      }
      const headers = new Headers();
      const ct = (raw as { contentType?: string | null }).contentType ?? null;
      if (ct) headers.set('content-type', ct);
      if (isStaleSessionResponse({ status: raw.status, headers }, raw.body, { cookieRequired: true, allowHttp500Stale: true })) {
        throw new StaleSessionError('studyreport_view_stale_session');
      }
      return { status: raw.status, body: raw.body, contentType: ct };
    }

    const { transport: guardedTransport } = createGuardedReadTransport(rt.transport ?? fetch);
    return executeWithOwnerSession({
      mode: 'read',
      principal: rt.principal,
      credential: rt.credential,
      transport: guardedTransport,
      sessionCache: null,
      noSessionCache: true,
      run: async (client) => {
        const session = client.exportSessionCookie();
        if (!session) {
          refuse('system_error', 'authentication_required', [parsedUrl.pathname], 'LMS session cookie missing after authentication.');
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
        if (Buffer.byteLength(body, 'utf8') > MAX_VIEW_RESPONSE_BYTES) {
          refuse('parser_drift', 'source_response_too_large', [parsedUrl.pathname], 'LMS response exceeded 2 MB safety cap.');
        }
        if (isStaleSessionResponse(resp, body, { cookieRequired: true, allowHttp500Stale: true })) {
          client.close();
          throw new StaleSessionError('studyreport_view_stale_session');
        }
        return {
          status: resp.status,
          body,
          contentType: resp.headers.get('content-type'),
        };
      },
    });
  });

  writeNewFile(input.outPath, response.body);
  const htmlSummary = summarizeStudyReportHtml(response.body, response.contentType);

  return redactSensitive({
    mode: 'get' as const,
    reportSeq,
    pathname: parsedUrl.pathname,
    out: input.outPath,
    httpStatus: response.status,
    bytes: Buffer.byteLength(response.body, 'utf8'),
    sha256: sha256Hex(response.body),
    contentType: response.contentType,
    htmlSummary,
    writesAttempted: 0 as const,
    automaticRetryAllowed: false as const,
  });
}

/**
 * `edu-ops studyreport view`: strictly read-only diagnostic (0 writes, 0 automatic retries,
 * 0 cache/ledger writes).
 * - Mode 1 (`--date`, `--student`, `--out`): live DailyRecord row + allowlisted inline `<script>` functions.
 * - Mode 2 (`--report-seq`, `--get`, `--out`): single guarded read-only GET under `/servlet/controller.cct.`.
 */
export async function runStudyReportView(
  rt: StudyReportViewRuntime,
  input: StudyReportViewCommandInput,
): Promise<StudyReportViewCommandOutput> {
  const checked = ['studyreport view'];
  try {
    if (rt.cacheOnly) {
      refuse(
        'invalid_input',
        'studyreport_view_invalid',
        [...checked, '--cache-only'],
        'studyreport view requires a live LMS read; omit --cache-only.',
      );
    }
    const outPath = input.outPath?.trim() ?? '';
    if (!outPath) {
      refuse(
        'invalid_input',
        'studyreport_view_invalid',
        [...checked, '--out'],
        'Pass --out <file> (new 0600 file; as root under /var/lib/academy-read/edu-ops/files/).',
      );
    }

    const hasRowFlags = input.date !== undefined || input.student !== undefined;
    const hasGetFlags = input.reportSeq !== undefined || input.get !== undefined;

    if (hasRowFlags && hasGetFlags) {
      refuse(
        'invalid_input',
        'studyreport_view_invalid',
        checked,
        'Choose one mode: either (--date and --student) OR (--report-seq and --get), not both.',
      );
    }
    if (!hasRowFlags && !hasGetFlags) {
      refuse(
        'invalid_input',
        'studyreport_view_invalid',
        checked,
        'Pass either (--date <YYYY-MM-DD> --student <name|key> --out <file>) or (--report-seq <n> --get <path-and-query> --out <file>).',
      );
    }

    if (hasRowFlags) {
      const date = input.date?.trim() ?? '';
      const student = input.student?.trim() ?? '';
      if (!date || !student) {
        refuse(
          'invalid_input',
          'studyreport_view_invalid',
          checked,
          'Row view mode requires both --date <YYYY-MM-DD> and --student <name|key> with --out <file>.',
        );
      }
      return await runStudyReportViewRow(rt, { date, student, outPath });
    }

    const reportSeq = input.reportSeq?.trim() ?? '';
    const getPath = input.get?.trim() ?? '';
    if (!reportSeq || !getPath) {
      refuse(
        'invalid_input',
        'studyreport_view_invalid',
        checked,
        'GET view mode requires both --report-seq <n> and --get <path-and-query> with --out <file>.',
      );
    }
    return await runStudyReportViewGet(rt, { reportSeq, get: getPath, outPath });
  } catch (error) {
    mapAlimtalkRefusal(error, checked);
  }
}
