import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  COURSE_COMMON_SERVLET_PATH,
  DAILY_REPORT_FORM_FIELDS,
  type DailyReportAlimtalkTransport,
  type HttpResponseLike,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { prepareWorkerArgs, shouldDelegateToWorker } from '../src/delegate.ts';
import {
  OBSERVED_DAILY_TEST_TEXT,
  OBSERVED_HOMEWORK_RATE_TEXT,
  PROVEN_DAILY_REPORT_FIELDS,
  ROW_VERBATIM_DAILY_REPORT_FIELDS,
  STUDYREPORT_BRANCH_CACHE_PROTOCOL,
  STUDYREPORT_PLAN_TTL_MS,
  STUDYREPORT_TOTAL_EVAL_OPTIONS,
  readCachedBranchClgNameOut,
  studyReportBranchCachePath,
  writeCachedBranchClgNameOut,
} from '../src/studyreport.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

// Strictly invented synthetic test identities (zero real student PII, zero real credentials).
const DATE = '2031-03-03';
const PRIOR_DATE = '2031-03-01';
const BASE_TIME = Date.parse('2031-03-03T09:00:00Z');
const PRINCIPAL: AcademyPrincipal = {
  teacherLabel: 'Synthetic Teacher',
  teacherKey: '99001',
  collegeKey: '88001',
};
const SYNTHETIC_CREDENTIAL = (): AcademyCredential => ({
  username: 'synthetic-teacher',
  password: ['syn', 'pw'].join('-'),
});

const LOGIN_HTML =
  '<form id="loginForm" name="loginForm" method="post">' +
  '<input name="p_process"><input name="p_prino"><input name="p_groupno">' +
  '<input name="userpwd"><input name="userid"><input name="cf_pc"><input name="cf_user">' +
  '<input name="autoLoginCheck"><input name="autoLoginKey"></form>' +
  '<script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';

const PRINCIPAL_HTML =
  '<a href="/logout">Synthetic Teacher- [로그아웃]</a>' +
  '<form name="userForm"><input name="pri_no" value="99001"></form>' +
  '<form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studyreport-spec-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RowFixture {
  studentKey: string;
  studentName: string;
  courseKey: string;
  recordKey: string;
  membershipKey: string;
  attendance: string;
  progress: string;
  homework: string;
  lessonMemo: string;
  dailyTest: string;
  homeworkRate: string;
  /** null => omit onDailyReport control; '0' => not_created; positive => created */
  reportSeq: string | null;
  /** optional override for the student arg of onDailyReport to simulate control drift */
  reportControlStudentKey?: string;
}

interface StudyReportWorld {
  rows: RowFixture[];
  /** Optional rows for other dates (keyed by ISO date), e.g., an earlier date with a created report. */
  rowsByDate?: Record<string, RowFixture[]>;
  /** Optional DailyReport window HTML returned for GET CourseCommonServlet?reqCmd=DailyReport. */
  dailyReportWindowHtml?: string;
  lmsReads: Array<{ method: string; path: string; search: string }>;
  authChecks: number;
  gets: string[];
  postForms: Array<{ path: string; body: string; headers: Record<string, string> }>;
  postJsons: Array<{ path: string; body: string }>;
  postFormMode: 'ok' | 'throw' | 'unreadable' | 'fail_json' | 'http_500';
  assignedReportSeq: string;
  viewMode: 'ok' | 'http_500' | 'empty' | 'login' | 'throw';
  /** whether a successful SetDailyReportData POST updates the DayRecord page readback */
  updateDayRecordOnSave: boolean;
  /** optional wrong reportSeq written into DayRecord readback to test readback mismatch */
  readbackReportSeqOverride?: string;
}

function renderExistingDailyReportHtml(opts: {
  reportSeq?: string;
  tutorPriNo?: string;
  clgNameOut?: string;
} = {}): string {
  const reportSeq = opts.reportSeq ?? '6600';
  const tutorPriNo = opts.tutorPriNo ?? PRINCIPAL.teacherKey;
  const clgNameOut = opts.clgNameOut ?? 'Synthetic Academy Branch';
  return `<!doctype html>
<html>
<body>
  <form id="dailyForm" name="dailyForm" method="post" action="/servlet/controller.cct.common.CourseCommonServlet">
    <input type="hidden" name="reqCmd" value="SetDailyReportData" />
    <input type="hidden" name="tutor_pri_no" value="${tutorPriNo}" />
    <input type="hidden" name="the_date" value="${PRIOR_DATE}" />
    <input type="hidden" name="report_seq" value="${reportSeq}" />
    <input type="hidden" name="stu_pri_no" value="77001" />
    <input type="hidden" name="record_seq" value="5401" />
    <input type="hidden" name="cm_seq" value="3101" />
    <input type="hidden" name="clg_name_out" value="${clgNameOut}" />
    <textarea name="progress_class">Prior Progress Should Never Leak</textarea>
    <input type="text" name="homework_rate" value="A" />
    <input type="text" name="daily_test" value="미실시" />
    <textarea name="today_homework">Prior Homework Should Never Leak</textarea>
    <textarea name="word_delivere">Prior Memo Should Never Leak</textarea>
    <select name="total_eval">
      <option value="0">-선택-</option>
      <option value="1">A+</option>
      <option value="2" selected>A</option>
      <option value="3">B</option>
      <option value="4">C</option>
    </select>
  </form>
</body>
</html>`;
}

function makeWorld(over: Partial<StudyReportWorld> = {}): StudyReportWorld {
  return {
    rows: [
      {
        studentKey: '77001',
        studentName: 'Student Alpha',
        courseKey: '3001',
        recordKey: '5501',
        membershipKey: '3101',
        attendance: 'Y',
        progress: '- Synthetic Book 1-1 completed',
        homework: '- 2031-03-05까지\n- Synthetic Book 1-2 p.10-12',
        lessonMemo: '- Steady focus today.',
        // Default observed codes: dailyTest '0' -> '미실시', homeworkRate '4' -> 'A'
        dailyTest: '0',
        homeworkRate: '4',
        reportSeq: '0',
      },
    ],
    rowsByDate: {
      [PRIOR_DATE]: [
        {
          studentKey: '77001',
          studentName: 'Student Alpha',
          courseKey: '3001',
          recordKey: '5401',
          membershipKey: '3101',
          attendance: 'Y',
          progress: '- Prior Book 1-0 completed',
          homework: '- 2031-03-03까지',
          lessonMemo: '- Prior memo.',
          dailyTest: '0',
          homeworkRate: '4',
          reportSeq: '6600',
        },
      ],
    },
    dailyReportWindowHtml: renderExistingDailyReportHtml(),
    lmsReads: [],
    authChecks: 0,
    gets: [],
    postForms: [],
    postJsons: [],
    postFormMode: 'ok',
    assignedReportSeq: '6601',
    viewMode: 'ok',
    updateDayRecordOnSave: true,
    ...over,
  };
}

function renderDayRecordHtml(rows: RowFixture[], iso: string, teacherKey: string): string {
  const trs = rows
    .map((r) => {
      const reportCell =
        r.reportSeq === null
          ? '<td></td>'
          : `<td><img onclick="javascript:onDailyReport(${r.reportSeq},${r.reportControlStudentKey ?? r.studentKey},${r.recordKey},${r.membershipKey});" /></td>`;
      return (
        `<tr>` +
        `<td><a onclick="onOpenDaysMain('${r.studentKey}')">${r.studentName}</a></td>` +
        `<td><select onchange="onAttn(0,'${r.courseKey}','${r.studentKey}','${r.recordKey}','${r.membershipKey}')"><option value="${r.attendance}" selected>${r.attendance}</option></select></td>` +
        `<td><textarea onfocusout="onFoPrg(0,'${r.courseKey}','${r.studentKey}','${r.recordKey}','${r.membershipKey}')">${r.progress}</textarea></td>` +
        `<td><textarea onfocusout="onFoHw(0,'${r.courseKey}','${r.studentKey}','${r.recordKey}','${r.membershipKey}')">${r.homework}</textarea></td>` +
        `<td><textarea onfocusout="onFoMm(0,'${r.courseKey}','${r.studentKey}','${r.recordKey}','${r.membershipKey}')">${r.lessonMemo}</textarea></td>` +
        `<td><button onclick="setDailyTest('${r.recordKey}','${r.membershipKey}',1)">${r.dailyTest}</button></td>` +
        `<td><table><tr><td><a onclick="openHomeWorkRate('5500','${r.membershipKey}',1)">${r.homeworkRate}</a></td></tr></table></td>` +
        reportCell +
        `</tr>`
      );
    })
    .join('\n');
  return `<!doctype html><html><body><input name="std_date" value="${iso}"><input name="teacher_pri_no" value="${teacherKey}"><table>${trs}</table><script>function onDailyReport(report_seq,stu_pri_no,record_seq,cm_seq){}</script></body></html>`;
}

function createLmsTransport(w: StudyReportWorld): SourceTransport {
  const syntheticCookie = ['JSESSIONID', 'syn-cookie-val'].join('=') + '; Path=/';
  return async (url, init) => {
    const parsed = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : '';
    w.lmsReads.push({ method, path: parsed.pathname, search: parsed.search });

    if (parsed.pathname === '/c_login.jsp' || parsed.pathname === '/') {
      return new Response(LOGIN_HTML, { status: 200, headers: { 'Set-Cookie': syntheticCookie } });
    }
    if (parsed.pathname === '/servlet/controller.login.LoginServlet') {
      return new Response(PRINCIPAL_HTML, { status: 200, headers: { 'Set-Cookie': syntheticCookie } });
    }
    if (parsed.pathname === '/common/main.jsp' || parsed.pathname.includes('MainFrame')) {
      return new Response(PRINCIPAL_HTML, { status: 200 });
    }
    const form = new URLSearchParams(body);
    const reqCmd = form.get('reqCmd') ?? parsed.searchParams.get('reqCmd');
    if (parsed.pathname === '/servlet/controller.coursemanage.CourseManageServlet' && reqCmd === 'StudyCourse') {
      return new Response(PRINCIPAL_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (parsed.pathname === '/servlet/controller.first.RegAppCommandServlet' && reqCmd === 'getStudentList') {
      return Response.json({
        result: 'OK',
        student_list: [
          { user_key: '77001', user_name: 'Student Alpha', grade_name: 'M1', user_jumin: '000000-0000000' },
        ],
      });
    }
    if (parsed.pathname === '/servlet/controller.cct.tutor.DayRecordServlet') {
      const ymd = form.get('std_ymd') ?? DATE.replaceAll('-', '');
      const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
      const tk = form.get('teacher_pri_no') ?? PRINCIPAL.teacherKey;
      const rows = iso === DATE ? w.rows : (w.rowsByDate?.[iso] ?? []);
      return new Response(renderDayRecordHtml(rows, iso, tk), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (parsed.pathname === COURSE_COMMON_SERVLET_PATH && method === 'GET' && reqCmd === 'DailyReport') {
      return new Response(w.dailyReportWindowHtml ?? renderExistingDailyReportHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    return new Response('not found', { status: 404 });
  };
}

function createAlimtalkTransport(w: StudyReportWorld): DailyReportAlimtalkTransport {
  return {
    async requireFreshAuth() {
      w.authChecks++;
    },
    async get(path: string): Promise<HttpResponseLike> {
      w.gets.push(path);
      if (path.includes('reqCmd=DailyReportView')) {
        if (w.viewMode === 'throw') throw new Error('ECONNRESET');
        if (w.viewMode === 'http_500') return { status: 500, body: 'server error' };
        if (w.viewMode === 'empty') return { status: 200, body: '   ' };
        if (w.viewMode === 'login') return { status: 200, body: '<html>normal_session_error.jsp</html>' };
        return { status: 200, body: '<html><body><div>StudyReport Preview OK</div></body></html>' };
      }
      return { status: 404, body: '' };
    },
    async postForm(path: string, body: string, headers: Readonly<Record<string, string>>): Promise<HttpResponseLike> {
      w.postForms.push({ path, body, headers: { ...headers } });
      if (w.postFormMode === 'throw') throw new Error('ETIMEDOUT');
      if (w.postFormMode === 'http_500') return { status: 500, body: '<html>500</html>' };
      if (w.postFormMode === 'unreadable') return { status: 200, body: '<html>unexpected error</html>' };
      if (w.postFormMode === 'fail_json') return { status: 200, body: JSON.stringify({ result: 'FAIL', report_seq: 0 }) };
      if (w.updateDayRecordOnSave && w.rows[0]) {
        w.rows[0].reportSeq = w.readbackReportSeqOverride ?? w.assignedReportSeq;
      }
      return { status: 200, body: JSON.stringify({ result: 'OK', report_seq: w.assignedReportSeq }) };
    },
    async postJson(path: string, body: string): Promise<HttpResponseLike> {
      w.postJsons.push({ path, body });
      throw new Error('studyreport must never call postJson');
    },
  };
}

function makeOverrides(
  w: StudyReportWorld,
  storeDir: string,
  nowMs = BASE_TIME,
  principal: AcademyPrincipal = PRINCIPAL,
): CliRuntimeOverrides {
  return {
    storeDir,
    principal,
    credential: SYNTHETIC_CREDENTIAL,
    transport: createLmsTransport(w),
    alimtalkTransport: createAlimtalkTransport(w),
    now: () => nowMs,
  };
}

function writeReportInput(dir: string, obj: Record<string, unknown>, name = 'report-input.json'): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(obj, null, 2));
  return path;
}

function writeExistingReportHtml(
  dir: string,
  opts: { reportSeq?: string; tutorPriNo?: string; clgNameOut?: string } = {},
  name = 'existing-report.html',
): string {
  const path = join(dir, name);
  writeFileSync(path, renderExistingDailyReportHtml(opts));
  return path;
}

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R12
describe('dailyrecord_alimtalk_r12_studyreport_plan_zero_writes_deterministic_and_refusals', () => {
  test('plan prefills verbatim row text, observed codes (4->A, 0->미실시), and cached clg_name_out without --report-input, binds expiresAt & total_eval into planSha256, and writes 0600 files with 0 PII', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const htmlPath = writeExistingReportHtml(dir);
    const outPath = join(dir, 'sr-plan.json');

    expect(OBSERVED_HOMEWORK_RATE_TEXT).toEqual({ '4': 'A' });
    expect(OBSERVED_DAILY_TEST_TEXT).toEqual({ '0': '미실시' });
    expect(STUDYREPORT_TOTAL_EVAL_OPTIONS).toEqual({ '1': 'A+', '2': 'A', '3': 'B', '4': 'C' });
    expect([...ROW_VERBATIM_DAILY_REPORT_FIELDS]).toEqual(['progress_class', 'today_homework', 'word_delivere']);

    // First call: obtain clg_name_out once via --clg-from-html and pass --total-eval A (no --report-input!)
    const res1 = await runCli(
      [
        'studyreport',
        'plan',
        '--date',
        DATE,
        '--student',
        '77001',
        '--total-eval',
        'A',
        '--clg-from-html',
        htmlPath,
        '--out',
        outPath,
      ],
      makeOverrides(w, dir, BASE_TIME),
    );
    expect(res1.exitCode).toBe(EXIT_OK);
    const json1 = JSON.parse(res1.stdout);
    expect(json1.ok).toBe(true);
    expect(json1.command).toBe('studyreport plan');
    expect(json1.data.writesAttempted).toBe(0);
    expect(json1.data.automaticRetryAllowed).toBe(false);
    expect(json1.data.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(json1.data.form)).toEqual([...DAILY_REPORT_FORM_FIELDS]);
    expect(json1.data.form.reqCmd).toBe('SetDailyReportData');
    expect(json1.data.form.tutor_pri_no).toBe('99001');
    expect(json1.data.form.the_date).toBe(DATE);
    expect(json1.data.form.report_seq).toBe('0');
    expect(json1.data.form.stu_pri_no).toBe('77001');
    expect(json1.data.form.record_seq).toBe('5501');
    expect(json1.data.form.cm_seq).toBe('3101');
    expect(json1.data.form.clg_name_out).toBe('Synthetic Academy Branch');
    expect(json1.data.form.progress_class).toBe('- Synthetic Book 1-1 completed');
    expect(json1.data.form.today_homework).toBe('- 2031-03-05까지\n- Synthetic Book 1-2 p.10-12');
    expect(json1.data.form.word_delivere).toBe('- Steady focus today.');
    expect(json1.data.form.homework_rate).toBe('A');
    expect(json1.data.form.daily_test).toBe('미실시');
    expect(json1.data.form.total_eval).toBe('2');
    expect(json1.data.totalEval).toEqual({ code: '2', label: 'A' });
    expect(json1.data.fieldSources.byField).toEqual({
      reqCmd: 'protocol_fixed',
      tutor_pri_no: 'row_identity',
      the_date: 'row_identity',
      report_seq: 'protocol_fixed',
      stu_pri_no: 'row_identity',
      record_seq: 'row_identity',
      cm_seq: 'row_identity',
      clg_name_out: 'daily_report_html',
      progress_class: 'row_verbatim',
      homework_rate: 'row_observed_code',
      daily_test: 'row_observed_code',
      today_homework: 'row_verbatim',
      word_delivere: 'row_verbatim',
      total_eval: 'teacher_flag',
    });
    expect(json1.data.fieldSources.grounded).toHaveLength(13);
    expect(json1.data.fieldSources.proven).toBeUndefined();
    expect(json1.data.fieldSources.teacherSupplied).toEqual(['total_eval']);
    expect(json1.data.branchSource).toEqual({
      value: 'Synthetic Academy Branch',
      sourceKind: 'daily_report_html',
      collegeKey: '88001',
      sourceReportSeq: '6600',
      observedAt: new Date(BASE_TIME).toISOString(),
    });
    expect(json1.data.writingRules.checkedFields).toEqual(['progress_class', 'today_homework', 'word_delivere']);
    expect(Array.isArray(json1.data.warnings)).toBe(true);
    expect(Date.parse(json1.data.expiresAt) - BASE_TIME).toBe(STUDYREPORT_PLAN_TTL_MS);
    expect(w.postForms).toHaveLength(0);
    expect(w.postJsons).toHaveLength(0);
    expect(existsSync(outPath)).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    // Per-branch cache was persisted as 0600 with zero student text/PII.
    const branchCachePath = studyReportBranchCachePath(dir);
    expect(existsSync(branchCachePath)).toBe(true);
    expect(statSync(branchCachePath).mode & 0o777).toBe(0o600);
    const branchCacheText = readFileSync(branchCachePath, 'utf8');
    expect(branchCacheText).not.toContain('Prior Progress Should Never Leak');
    expect(branchCacheText).not.toContain('Student Alpha');

    // Second call at the SAME timestamp without --clg-from-html reuses cached clg_name_out, prints full provenance, and yields exact same planSha256.
    const res2 = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', 'Student Alpha', '--total-eval', '2'],
      makeOverrides(w, dir, BASE_TIME),
    );
    expect(res2.exitCode).toBe(EXIT_OK);
    const json2 = JSON.parse(res2.stdout);
    expect(json2.data.fieldSources.byField.clg_name_out).toBe('cached_daily_report_window');
    expect(json2.data.branchSource).toEqual({
      value: 'Synthetic Academy Branch',
      sourceKind: 'cached_daily_report_window',
      collegeKey: '88001',
      sourceReportSeq: '6600',
      observedAt: new Date(BASE_TIME).toISOString(),
      cachedFrom: 'daily_report_html',
    });
    expect(json2.data.planSha256).toBe(json1.data.planSha256);

    // Call at a LATER timestamp changes expiresAt and therefore changes planSha256 (expiresAt bound into digest).
    const res3 = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      makeOverrides(w, dir, BASE_TIME + 60_000),
    );
    expect(res3.exitCode).toBe(EXIT_OK);
    const json3 = JSON.parse(res3.stdout);
    expect(json3.data.planSha256).not.toBe(json1.data.planSha256);

    // Changing total_eval changes planSha256.
    const res4 = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A+'],
      makeOverrides(w, dir, BASE_TIME),
    );
    expect(res4.exitCode).toBe(EXIT_OK);
    const json4 = JSON.parse(res4.stdout);
    expect(json4.data.form.total_eval).toBe('1');
    expect(json4.data.totalEval).toEqual({ code: '1', label: 'A+' });
    expect(json4.data.planSha256).not.toBe(json1.data.planSha256);

    // Zero PII in CLI output or saved plan file (no student name, parent phone, or cookie/password).
    const planFileText = readFileSync(outPath, 'utf8');
    for (const text of [res1.stdout, res2.stdout, planFileText]) {
      expect(text).not.toContain('Student Alpha');
      expect(text).not.toContain('000-0000-0000');
      expect(text).not.toContain('syn-pw');
      expect(text).not.toContain('syn-cookie-val');
    }
  });

  test('plan refuses report_field_needs_teacher for unobserved homework_rate and daily_test codes instead of guessing, and accepts them via --report-input', async () => {
    const dir = makeTempDir();
    const htmlPath = writeExistingReportHtml(dir);
    // Seed branch cache once.
    const seedW = makeWorld();
    const seeded = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', htmlPath],
      makeOverrides(seedW, dir),
    );
    expect(seeded.exitCode).toBe(EXIT_OK);

    // Unobserved homework_rate codes must all refuse (never guess A+ vs A⁺, B+ vs B⁺, etc.)
    for (const code of ['-1', '0', '1', '2', '3', '5', '']) {
      const w = makeWorld();
      w.rows[0]!.homeworkRate = code;
      w.rows[0]!.dailyTest = '0';
      const outPath = join(dir, `hw-${code || 'blank'}.json`);
      const res = await runCli(
        ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--out', outPath],
        makeOverrides(w, dir),
      );
      expect(res.exitCode, `homeworkRate=${code}`).toBe(EXIT_REFUSED);
      const json = JSON.parse(res.stdout);
      expect(json.reasonCode).toBe('report_field_needs_teacher');
      expect(json.checked).toContain('homework_rate');
      expect(json.checked).not.toContain('daily_test');
      expect(json.checked).not.toContain('progress_class');
      expect(existsSync(outPath)).toBe(false);
    }

    // Unobserved daily_test codes must all refuse (never guess '90' vs '90점')
    for (const code of ['-1', '1', '5', '9', '10', '']) {
      const w = makeWorld();
      w.rows[0]!.homeworkRate = '4';
      w.rows[0]!.dailyTest = code;
      const res = await runCli(
        ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'B'],
        makeOverrides(w, dir),
      );
      expect(res.exitCode, `dailyTest=${code}`).toBe(EXIT_REFUSED);
      const json = JSON.parse(res.stdout);
      expect(json.reasonCode).toBe('report_field_needs_teacher');
      expect(json.checked).toContain('daily_test');
      expect(json.checked).not.toContain('homework_rate');
      // Codes 1..10 name a candidate for the teacher to confirm; -1 and blank name none.
      const candidate = /^(?:[1-9]|10)$/.test(code) ? `{"daily_test":"${Number(code) * 10}점"}` : null;
      if (candidate) expect(json.nextAction).toContain(candidate);
      else expect(json.nextAction).not.toContain('{"daily_test"');
    }

    // Supplying only the two ungrounded codes via --report-input succeeds while still prefilling the 3 verbatim fields!
    const wBoth = makeWorld();
    wBoth.rows[0]!.homeworkRate = '5';
    wBoth.rows[0]!.dailyTest = '9';
    const partialPath = writeReportInput(dir, { homework_rate: 'A+', daily_test: '90점' }, 'codes-only.json');
    const okRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'C', '--report-input', partialPath],
      makeOverrides(wBoth, dir),
    );
    expect(okRes.exitCode).toBe(EXIT_OK);
    const okJson = JSON.parse(okRes.stdout);
    expect(okJson.data.form.homework_rate).toBe('A+');
    expect(okJson.data.form.daily_test).toBe('90점');
    expect(okJson.data.form.progress_class).toBe('- Synthetic Book 1-1 completed');
    expect(okJson.data.form.total_eval).toBe('4');
    expect(okJson.data.totalEval).toEqual({ code: '4', label: 'C' });
    expect(okJson.data.fieldSources.byField.homework_rate).toBe('teacher_input');
    expect(okJson.data.fieldSources.byField.daily_test).toBe('teacher_input');
    expect(okJson.data.fieldSources.byField.progress_class).toBe('row_verbatim');
    expect(okJson.data.fieldSources.byField.total_eval).toBe('teacher_flag');
  });

  test('total_eval must be explicitly chosen by teacher (1..4 / A+|A|B|C), refuses omitted, 0, -선택-, free text, or flag/file conflict', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const clgOnlyPath = writeReportInput(dir, { clg_name_out: 'Synthetic Academy Branch' }, 'clg-only.json');

    // Omitting total_eval refuses report_field_needs_teacher naming only total_eval (everything else grounded!)
    const missing = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', clgOnlyPath],
      makeOverrides(w, dir),
    );
    expect(missing.exitCode).toBe(EXIT_REFUSED);
    const missingJson = JSON.parse(missing.stdout);
    expect(missingJson.reasonCode).toBe('report_field_needs_teacher');
    expect(missingJson.checked).toContain('total_eval');
    expect(missingJson.checked).not.toContain('progress_class');
    expect(missingJson.checked).not.toContain('today_homework');
    expect(missingJson.checked).not.toContain('word_delivere');
    expect(missingJson.checked).not.toContain('homework_rate');
    expect(missingJson.checked).not.toContain('daily_test');
    expect(missingJson.checked).not.toContain('clg_name_out');

    // Invalid total_eval values (including 0 and -선택-) refuse daily_report_form_invalid with 0 LMS calls
    for (const bad of ['0', '-선택-', '', 'D', 'B+', '5', 'Solid lesson mastery.']) {
      const wBad = makeWorld();
      const res = await runCli(
        ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', bad, '--report-input', clgOnlyPath],
        makeOverrides(wBad, dir),
      );
      expect(res.exitCode, `bad total_eval=${bad}`).toBe(EXIT_REFUSED);
      expect(JSON.parse(res.stdout).reasonCode).toBe('daily_report_form_invalid');
      expect(wBad.lmsReads).toHaveLength(0);
    }

    // Valid total_eval via --report-input (label or wire code)
    const viaInputPath = writeReportInput(dir, { clg_name_out: 'Synthetic Academy Branch', total_eval: 'b' }, 'with-eval.json');
    const viaInput = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', viaInputPath],
      makeOverrides(w, dir),
    );
    expect(viaInput.exitCode).toBe(EXIT_OK);
    const viaInputJson = JSON.parse(viaInput.stdout);
    expect(viaInputJson.data.form.total_eval).toBe('3');
    expect(viaInputJson.data.totalEval).toEqual({ code: '3', label: 'B' });
    expect(viaInputJson.data.fieldSources.byField.total_eval).toBe('teacher_input');

    // Conflict between --total-eval and --report-input.total_eval refuses with 0 LMS calls
    const wConflict = makeWorld();
    const conflict = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A+', '--report-input', viaInputPath],
      makeOverrides(wConflict, dir),
    );
    expect(conflict.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(conflict.stdout).reasonCode).toBe('daily_report_form_invalid');
    expect(wConflict.lmsReads).toHaveLength(0);
  });

  test('clg_name_out can be obtained once via guarded --clg-from-date (report_seq > 0), is scoped per collegeKey, and refuses report_seq 0 / foreign teacher / missing source', async () => {
    const dir = makeTempDir();

    // 1. Without cache or any clg source, plan refuses report_field_needs_teacher naming clg_name_out
    const wNoClg = makeWorld();
    const noClg = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      makeOverrides(wNoClg, dir),
    );
    expect(noClg.exitCode).toBe(EXIT_REFUSED);
    const noClgJson = JSON.parse(noClg.stdout);
    expect(noClgJson.reasonCode).toBe('report_field_needs_teacher');
    expect(noClgJson.checked).toContain('clg_name_out');
    expect(noClgJson.checked).not.toContain('total_eval');

    // 2. --clg-from-date pointing to a date whose row has report_seq=0 refuses study_report_not_created with 0 DailyReport GETs
    const wZero = makeWorld({
      rowsByDate: {
        [PRIOR_DATE]: [
          {
            studentKey: '77001',
            studentName: 'Student Alpha',
            courseKey: '3001',
            recordKey: '5401',
            membershipKey: '3101',
            attendance: 'Y',
            progress: '- Prior',
            homework: '',
            lessonMemo: '',
            dailyTest: '0',
            homeworkRate: '4',
            reportSeq: '0',
          },
        ],
      },
    });
    const zeroSeed = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-date', PRIOR_DATE],
      makeOverrides(wZero, dir),
    );
    expect(zeroSeed.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(zeroSeed.stdout).reasonCode).toBe('study_report_not_created');
    expect(wZero.lmsReads.filter((r) => r.path === COURSE_COMMON_SERVLET_PATH)).toHaveLength(0);

    // 3. --clg-from-date pointing to a date with created report_seq=6600 fetches guarded DailyReport GET once and caches per collegeKey
    const wLive = makeWorld();
    const liveSeed = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-date', PRIOR_DATE],
      makeOverrides(wLive, dir),
    );
    expect(liveSeed.exitCode).toBe(EXIT_OK);
    const liveJson = JSON.parse(liveSeed.stdout);
    expect(liveJson.data.form.clg_name_out).toBe('Synthetic Academy Branch');
    expect(liveJson.data.fieldSources.byField.clg_name_out).toBe('daily_report_window_live');
    expect(liveJson.data.branchSource).toEqual({
      value: 'Synthetic Academy Branch',
      sourceKind: 'daily_report_window_live',
      collegeKey: '88001',
      sourceReportSeq: '6600',
      observedAt: new Date(BASE_TIME).toISOString(),
    });
    const windowGets = wLive.lmsReads.filter((r) => r.path === COURSE_COMMON_SERVLET_PATH);
    expect(windowGets).toHaveLength(1);
    expect(windowGets[0]!.method).toBe('GET');
    expect(windowGets[0]!.search).toContain('reqCmd=DailyReport');
    expect(windowGets[0]!.search).toContain('report_seq=6600');
    expect(windowGets[0]!.search).toContain(`the_date=${PRIOR_DATE}`);

    // 4. Cached entry is bound to collegeKey 88001: a different collegeKey (88002) MUST NOT inherit it
    const otherCollegePrincipal: AcademyPrincipal = { ...PRINCIPAL, collegeKey: '88002' };
    const wOtherClg = makeWorld();
    const otherClgTransport: SourceTransport = async (url, init) => {
      const resp = await createLmsTransport(wOtherClg)(url, init);
      const text = await resp.text();
      return new Response(text.replaceAll('value="88001"', 'value="88002"'), {
        status: resp.status,
        headers: resp.headers,
      });
    };
    const otherClgRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      {
        ...makeOverrides(wOtherClg, dir, BASE_TIME, otherCollegePrincipal),
        transport: otherClgTransport,
      },
    );
    expect(otherClgRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(otherClgRes.stdout).reasonCode).toBe('report_field_needs_teacher');
    expect(JSON.parse(otherClgRes.stdout).checked).toContain('clg_name_out');

    // 5. --clg-from-html with report_seq=0 or foreign tutor_pri_no refuses before any LMS call
    const dir2 = makeTempDir();
    const zeroHtml = writeExistingReportHtml(dir2, { reportSeq: '0' }, 'zero.html');
    const wZeroHtml = makeWorld();
    const zeroHtmlRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', zeroHtml],
      makeOverrides(wZeroHtml, dir2),
    );
    expect(zeroHtmlRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(zeroHtmlRes.stdout).reasonCode).toBe('studyreport_branch_unverified');
    expect(wZeroHtml.lmsReads).toHaveLength(0);

    const foreignHtml = writeExistingReportHtml(dir2, { tutorPriNo: '99999' }, 'foreign.html');
    const wForeignHtml = makeWorld();
    const foreignHtmlRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', foreignHtml],
      makeOverrides(wForeignHtml, dir2),
    );
    expect(foreignHtmlRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(foreignHtmlRes.stdout).reasonCode).toBe('prior_teacher_scope_forbidden');
    expect(wForeignHtml.lmsReads).toHaveLength(0);

    // 6. Conflicting flags: both --clg-from-html and --clg-from-date, or --clg-from-student alone
    const bothFlags = await runCli(
      [
        'studyreport',
        'plan',
        '--date',
        DATE,
        '--student',
        '77001',
        '--total-eval',
        'A',
        '--clg-from-html',
        zeroHtml,
        '--clg-from-date',
        PRIOR_DATE,
      ],
      makeOverrides(makeWorld(), dir2),
    );
    expect(bothFlags.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(bothFlags.stdout).reasonCode).toBe('studyreport_plan_invalid');

    const orphanStudent = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-student', '77001'],
      makeOverrides(makeWorld(), dir2),
    );
    expect(orphanStudent.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(orphanStudent.stdout).reasonCode).toBe('studyreport_plan_invalid');
  });

  test('plan refuses study_report_already_created, no_record_on_date, dailyrecord_not_saved, report_control_missing, report_target_drift, report_target_ambiguous, and mismatched identity keys', async () => {
    const dir = makeTempDir();
    const inputPath = writeReportInput(dir, { clg_name_out: 'Synthetic Academy Branch' });

    // Already created
    const wCreated = makeWorld();
    wCreated.rows[0]!.reportSeq = '6601';
    const createdRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wCreated, dir),
    );
    expect(createdRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(createdRes.stdout).reasonCode).toBe('study_report_already_created');
    expect(wCreated.postForms).toHaveLength(0);

    // No record on date
    const wEmpty = makeWorld({ rows: [] });
    const emptyRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wEmpty, dir),
    );
    expect(emptyRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(emptyRes.stdout).reasonCode).toBe('no_record_on_date');

    // Blank/unsaved DailyRecord (progress blank, attendance blank)
    const wBlank = makeWorld();
    wBlank.rows[0]!.attendance = '';
    wBlank.rows[0]!.progress = '   ';
    const blankRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wBlank, dir),
    );
    expect(blankRes.exitCode).toBe(EXIT_REFUSED);
    const blankJson = JSON.parse(blankRes.stdout);
    expect(blankJson.reasonCode).toBe('dailyrecord_not_saved');
    expect(blankJson.checked).toContain('attendance');
    expect(blankJson.checked).toContain('progress');

    // Missing report control
    const wNoCtrl = makeWorld();
    wNoCtrl.rows[0]!.reportSeq = null;
    const noCtrlRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wNoCtrl, dir),
    );
    expect(noCtrlRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(noCtrlRes.stdout).reasonCode).toBe('report_control_missing');

    // Drifted report control (names another student)
    const wDrift = makeWorld();
    wDrift.rows[0]!.reportControlStudentKey = '77009';
    const driftRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wDrift, dir),
    );
    expect(driftRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(driftRes.stdout).reasonCode).toBe('report_target_drift');

    // Ambiguous multiple rows for same student on same date
    const wMulti = makeWorld();
    wMulti.rows.push({ ...wMulti.rows[0]!, recordKey: '5502', membershipKey: '3102' });
    const multiRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', inputPath],
      makeOverrides(wMulti, dir),
    );
    expect(multiRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(multiRes.stdout).reasonCode).toBe('report_target_ambiguous');

    // Mismatched identity key in --report-input
    const wMismatch = makeWorld();
    const badInputPath = writeReportInput(dir, { clg_name_out: 'Synthetic Academy Branch', report_seq: '6601' }, 'bad-seq.json');
    const badSeqRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', badInputPath],
      makeOverrides(wMismatch, dir),
    );
    expect(badSeqRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badSeqRes.stdout).reasonCode).toBe('daily_report_form_invalid');
  });

  test('refused studyreport plan with --clg-from-html or --clg-from-date never writes or mutates the branch cache', async () => {
    // 1. Refused on no_record_on_date with --clg-from-html -> no cache file written.
    const dirNoRow = makeTempDir();
    const html1 = writeExistingReportHtml(dirNoRow);
    const resNoRow = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', html1],
      makeOverrides(makeWorld({ rows: [] }), dirNoRow),
    );
    expect(resNoRow.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(resNoRow.stdout).reasonCode).toBe('no_record_on_date');
    expect(existsSync(studyReportBranchCachePath(dirNoRow))).toBe(false);

    // 2. Refused on study_report_already_created with --clg-from-html -> no cache file written.
    const dirCreated = makeTempDir();
    const html2 = writeExistingReportHtml(dirCreated);
    const wCreated = makeWorld();
    wCreated.rows[0]!.reportSeq = '6601';
    const resCreated = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', html2],
      makeOverrides(wCreated, dirCreated),
    );
    expect(resCreated.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(resCreated.stdout).reasonCode).toBe('study_report_already_created');
    expect(existsSync(studyReportBranchCachePath(dirCreated))).toBe(false);

    // 3. Refused on report_field_needs_teacher (omitted --total-eval) with --clg-from-html -> no cache file written.
    const dirNoEval = makeTempDir();
    const html3 = writeExistingReportHtml(dirNoEval);
    const resNoEval = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--clg-from-html', html3],
      makeOverrides(makeWorld(), dirNoEval),
    );
    expect(resNoEval.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(resNoEval.stdout).reasonCode).toBe('report_field_needs_teacher');
    expect(existsSync(studyReportBranchCachePath(dirNoEval))).toBe(false);

    // 4. Refused on unobserved homework_rate with --clg-from-date -> no cache file written.
    const dirLiveRefuse = makeTempDir();
    const wUnobserved = makeWorld();
    wUnobserved.rows[0]!.homeworkRate = '5';
    const resLiveRefuse = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-date', PRIOR_DATE],
      makeOverrides(wUnobserved, dirLiveRefuse),
    );
    expect(resLiveRefuse.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(resLiveRefuse.stdout).reasonCode).toBe('report_field_needs_teacher');
    expect(existsSync(studyReportBranchCachePath(dirLiveRefuse))).toBe(false);
  });

  test('branch cache rejects symlinks, non-regular files (dir and FIFO), corrupt JSON, wrong protocol, malformed entries, and foreign collegeKeys; preserves existing v1 host entries', async () => {
    // 1. Exact PR #311 v1 host cache format is read intact and surfaced with provenance.
    const dirV1 = makeTempDir();
    const v1ObservedAt = '2031-03-01T12:34:56.000Z';
    const v1Content = JSON.stringify(
      {
        protocol: STUDYREPORT_BRANCH_CACHE_PROTOCOL,
        branches: {
          '88001': {
            clgNameOut: 'Synthetic Host Branch V1',
            sourceReportSeq: '6543',
            observedAt: v1ObservedAt,
            sourceKind: 'daily_report_html',
          },
        },
      },
      null,
      2,
    ) + '\n';
    writeFileSync(studyReportBranchCachePath(dirV1), v1Content, { mode: 0o600 });
    const v1Res = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      makeOverrides(makeWorld(), dirV1),
    );
    expect(v1Res.exitCode).toBe(EXIT_OK);
    const v1Json = JSON.parse(v1Res.stdout);
    expect(v1Json.data.form.clg_name_out).toBe('Synthetic Host Branch V1');
    expect(v1Json.data.branchSource).toEqual({
      value: 'Synthetic Host Branch V1',
      sourceKind: 'cached_daily_report_window',
      collegeKey: '88001',
      sourceReportSeq: '6543',
      observedAt: v1ObservedAt,
      cachedFrom: 'daily_report_html',
    });
    expect(readFileSync(studyReportBranchCachePath(dirV1), 'utf8')).toBe(v1Content);

    // 2. Symlink on read AND write is refused without touching the symlink or its target.
    const dirSym = makeTempDir();
    const targetFile = join(dirSym, 'outside-target.json');
    writeFileSync(targetFile, v1Content, { mode: 0o600 });
    symlinkSync(targetFile, studyReportBranchCachePath(dirSym));
    expect(readCachedBranchClgNameOut(dirSym, '88001')).toBeNull();
    const symPlanRead = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      makeOverrides(makeWorld(), dirSym),
    );
    expect(symPlanRead.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(symPlanRead.stdout).reasonCode).toBe('report_field_needs_teacher');
    expect(JSON.parse(symPlanRead.stdout).checked).toContain('clg_name_out');

    expect(
      writeCachedBranchClgNameOut(dirSym, {
        collegeKey: '88001',
        clgNameOut: 'Attempted Overwrite',
        sourceReportSeq: '6600',
        observedAt: new Date(BASE_TIME).toISOString(),
        sourceKind: 'daily_report_html',
      }),
    ).toBe(false);
    expect(lstatSync(studyReportBranchCachePath(dirSym)).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetFile, 'utf8')).toBe(v1Content);

    const htmlInSym = writeExistingReportHtml(dirSym, { clgNameOut: 'Other Branch' });
    const symBranchSeed = await runCli(
      ['studyreport', 'branch', '--clg-from-html', htmlInSym],
      makeOverrides(makeWorld(), dirSym),
    );
    expect(symBranchSeed.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(symBranchSeed.stdout).reasonCode).toBe('studyreport_branch_cache_unsafe');
    expect(readFileSync(targetFile, 'utf8')).toBe(v1Content);

    // 3. Non-regular file (directory) on read AND write is refused without disturbing it.
    const dirNonReg = makeTempDir();
    mkdirSync(studyReportBranchCachePath(dirNonReg));
    expect(readCachedBranchClgNameOut(dirNonReg, '88001')).toBeNull();
    expect(
      writeCachedBranchClgNameOut(dirNonReg, {
        collegeKey: '88001',
        clgNameOut: 'Should Not Overwrite Dir',
        sourceReportSeq: '6600',
        observedAt: new Date(BASE_TIME).toISOString(),
        sourceKind: 'daily_report_html',
      }),
    ).toBe(false);
    expect(lstatSync(studyReportBranchCachePath(dirNonReg)).isDirectory()).toBe(true);
    const dirBranchInspect = await runCli(['studyreport', 'branch'], makeOverrides(makeWorld(), dirNonReg));
    expect(dirBranchInspect.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(dirBranchInspect.stdout).reasonCode).toBe('studyreport_branch_cache_unsafe');

    // 4. Non-regular file (FIFO) on read AND write is refused without blocking.
    const dirFifo = makeTempDir();
    const fifoPath = studyReportBranchCachePath(dirFifo);
    const mkfifo = spawnSync('mkfifo', [fifoPath]);
    if (mkfifo.status === 0) {
      expect(readCachedBranchClgNameOut(dirFifo, '88001')).toBeNull();
      expect(
        writeCachedBranchClgNameOut(dirFifo, {
          collegeKey: '88001',
          clgNameOut: 'Should Not Open FIFO',
          sourceReportSeq: '6600',
          observedAt: new Date(BASE_TIME).toISOString(),
          sourceKind: 'daily_report_html',
        }),
      ).toBe(false);
      expect(lstatSync(fifoPath).isFIFO()).toBe(true);
    }

    // 5. Corrupt JSON, wrong protocol, and malformed entries are refused on read.
    const dirCorrupt = makeTempDir();
    writeFileSync(studyReportBranchCachePath(dirCorrupt), '{not valid json', { mode: 0o600 });
    expect(readCachedBranchClgNameOut(dirCorrupt, '88001')).toBeNull();
    const corruptPlan = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A'],
      makeOverrides(makeWorld(), dirCorrupt),
    );
    expect(corruptPlan.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(corruptPlan.stdout).reasonCode).toBe('report_field_needs_teacher');

    const dirWrongProto = makeTempDir();
    writeFileSync(
      studyReportBranchCachePath(dirWrongProto),
      JSON.stringify({
        protocol: 'studyreport_branch_v999',
        branches: {
          '88001': {
            clgNameOut: 'Wrong Proto Branch',
            sourceReportSeq: '6600',
            observedAt: v1ObservedAt,
            sourceKind: 'daily_report_html',
          },
        },
      }),
      { mode: 0o600 },
    );
    expect(readCachedBranchClgNameOut(dirWrongProto, '88001')).toBeNull();

    const dirBadEntry = makeTempDir();
    for (const badEntry of [
      { clgNameOut: 'Branch', sourceReportSeq: '0', observedAt: v1ObservedAt, sourceKind: 'daily_report_html' },
      { clgNameOut: 'Branch', sourceReportSeq: '6600', observedAt: 'not-a-date', sourceKind: 'daily_report_html' },
      { clgNameOut: 'Branch', sourceReportSeq: '6600', observedAt: v1ObservedAt, sourceKind: 'bogus_kind' },
      { clgNameOut: 'Bad\u0007Ctrl', sourceReportSeq: '6600', observedAt: v1ObservedAt, sourceKind: 'daily_report_html' },
    ]) {
      writeFileSync(
        studyReportBranchCachePath(dirBadEntry),
        JSON.stringify({ protocol: STUDYREPORT_BRANCH_CACHE_PROTOCOL, branches: { '88001': badEntry } }),
        { mode: 0o600 },
      );
      expect(readCachedBranchClgNameOut(dirBadEntry, '88001')).toBeNull();
    }

    // 6. Another collegeKey entry is never returned for 88001, and writing 88001 preserves 88002.
    const dirMultiClg = makeTempDir();
    expect(
      writeCachedBranchClgNameOut(dirMultiClg, {
        collegeKey: '88002',
        clgNameOut: 'Foreign College Branch',
        sourceReportSeq: '7701',
        observedAt: v1ObservedAt,
        sourceKind: 'daily_report_html',
      }),
    ).toBe(true);
    expect(readCachedBranchClgNameOut(dirMultiClg, '88001')).toBeNull();
    expect(readCachedBranchClgNameOut(dirMultiClg, '88002')?.clgNameOut).toBe('Foreign College Branch');
    expect(
      writeCachedBranchClgNameOut(dirMultiClg, {
        collegeKey: '88001',
        clgNameOut: 'Own College Branch',
        sourceReportSeq: '6600',
        observedAt: new Date(BASE_TIME).toISOString(),
        sourceKind: 'daily_report_window_live',
      }),
    ).toBe(true);
    expect(readCachedBranchClgNameOut(dirMultiClg, '88001')?.clgNameOut).toBe('Own College Branch');
    expect(readCachedBranchClgNameOut(dirMultiClg, '88002')?.clgNameOut).toBe('Foreign College Branch');
  });

  test('studyreport branch inspects and seeds the 0600 cache independently of target-date rows (0 LMS writes)', async () => {
    const dir = makeTempDir();
    // 1. Inspect empty cache (0 LMS calls).
    const wInspect = makeWorld({ rows: [] });
    const emptyInspect = await runCli(['studyreport', 'branch'], makeOverrides(wInspect, dir));
    expect(emptyInspect.exitCode).toBe(EXIT_OK);
    const emptyJson = JSON.parse(emptyInspect.stdout);
    expect(emptyJson.data).toEqual({
      action: 'inspect',
      collegeKey: '88001',
      cached: false,
      branchSource: null,
      writesAttempted: 0,
    });
    expect(wInspect.lmsReads).toHaveLength(0);

    // 2. Seed from --clg-from-html even when target date has NO rows (0 LMS calls).
    const htmlPath = writeExistingReportHtml(dir, { reportSeq: '6600', clgNameOut: 'Seeded Branch HTML' });
    const wHtml = makeWorld({ rows: [] });
    const seededHtml = await runCli(
      ['studyreport', 'branch', '--clg-from-html', htmlPath],
      makeOverrides(wHtml, dir, BASE_TIME),
    );
    expect(seededHtml.exitCode).toBe(EXIT_OK);
    const seededHtmlJson = JSON.parse(seededHtml.stdout);
    expect(seededHtmlJson.data).toEqual({
      action: 'seeded',
      collegeKey: '88001',
      cached: true,
      branchSource: {
        value: 'Seeded Branch HTML',
        sourceKind: 'daily_report_html',
        collegeKey: '88001',
        sourceReportSeq: '6600',
        observedAt: new Date(BASE_TIME).toISOString(),
      },
      writesAttempted: 0,
    });
    expect(wHtml.lmsReads).toHaveLength(0);
    expect(statSync(studyReportBranchCachePath(dir)).mode & 0o777).toBe(0o600);

    // 3. Inspect populated cache (0 LMS calls).
    const warmInspect = await runCli(['studyreport', 'branch'], makeOverrides(wHtml, dir, BASE_TIME + 5000));
    expect(warmInspect.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(warmInspect.stdout).data).toEqual({
      action: 'inspect',
      collegeKey: '88001',
      cached: true,
      branchSource: {
        value: 'Seeded Branch HTML',
        sourceKind: 'cached_daily_report_window',
        collegeKey: '88001',
        sourceReportSeq: '6600',
        observedAt: new Date(BASE_TIME).toISOString(),
        cachedFrom: 'daily_report_html',
      },
      writesAttempted: 0,
    });

    // 4. Seed from --clg-from-date --student (guarded DailyReport GET on existing report_seq > 0, 0 writes).
    const wDate = makeWorld({ rows: [] });
    const seededDate = await runCli(
      ['studyreport', 'branch', '--clg-from-date', PRIOR_DATE, '--student', '77001'],
      makeOverrides(wDate, dir, BASE_TIME + 10_000),
    );
    expect(seededDate.exitCode).toBe(EXIT_OK);
    const seededDateJson = JSON.parse(seededDate.stdout);
    expect(seededDateJson.data.branchSource).toEqual({
      value: 'Synthetic Academy Branch',
      sourceKind: 'daily_report_window_live',
      collegeKey: '88001',
      sourceReportSeq: '6600',
      observedAt: new Date(BASE_TIME + 10_000).toISOString(),
    });
    expect(wDate.postForms).toHaveLength(0);
    expect(wDate.lmsReads.filter((r) => r.path === COURSE_COMMON_SERVLET_PATH)).toHaveLength(1);

    // 5. Missing --student with --clg-from-date refuses studyreport_branch_invalid with 0 LMS calls.
    const wBad = makeWorld();
    const missingStudent = await runCli(
      ['studyreport', 'branch', '--clg-from-date', PRIOR_DATE],
      makeOverrides(wBad, dir),
    );
    expect(missingStudent.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(missingStudent.stdout).reasonCode).toBe('studyreport_branch_invalid');
    expect(wBad.lmsReads).toHaveLength(0);
  });

  test('plan runs DailyRecord writing-rules validators as non-blocking warnings on verbatim row text and --report-input overrides with zero PII', async () => {
    const dir = makeTempDir();
    const clgOnlyPath = writeReportInput(dir, { clg_name_out: 'Synthetic Academy Branch' }, 'clg-only.json');

    // 1. Clean G3-compliant Korean text -> writingRules.ok === true, 0 errors, 0 warnings.
    const wClean = makeWorld();
    wClean.rows[0]!.progress = '- 단원 개념 학습 완료';
    wClean.rows[0]!.homework = '- 2031-03-05까지\n- 오답 노트 복습';
    wClean.rows[0]!.lessonMemo = '- 수업에 집중하여 잘 참여했습니다.';
    const cleanRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', clgOnlyPath],
      makeOverrides(wClean, dir),
    );
    expect(cleanRes.exitCode).toBe(EXIT_OK);
    const cleanJson = JSON.parse(cleanRes.stdout);
    expect(cleanJson.data.writingRules.ok).toBe(true);
    expect(cleanJson.data.writingRules.errors).toBe(0);
    expect(cleanJson.data.writingRules.warnings).toBe(0);
    expect(cleanJson.data.writingRules.violations).toEqual([]);
    expect(cleanJson.data.warnings).toEqual([]);

    // 2. Post-G3 hand-edited LMS row containing T4 banned_word, literal \n, and missing "- " prefix:
    //    warns clearly with PII-free rule codes/offsets while remaining non-blocking so the teacher can review & decide.
    const wEdited = makeWorld();
    wEdited.rows[0]!.progress = '교사 확인 필요\\n진도 완료';
    wEdited.rows[0]!.homework = '- Daily Test 오답 풀이 5문제 해오기';
    wEdited.rows[0]!.lessonMemo = '- 미완료 문항 정리';
    const editedOut = join(dir, 'edited-plan.json');
    const editedRes = await runCli(
      [
        'studyreport',
        'plan',
        '--date',
        DATE,
        '--student',
        '77001',
        '--total-eval',
        'B',
        '--report-input',
        clgOnlyPath,
        '--out',
        editedOut,
      ],
      makeOverrides(wEdited, dir),
    );
    expect(editedRes.exitCode).toBe(EXIT_OK);
    const editedJson = JSON.parse(editedRes.stdout);
    expect(editedJson.data.writingRules.ok).toBe(false);
    expect(editedJson.data.writingRules.errors).toBeGreaterThanOrEqual(4);
    const rulesFound = editedJson.data.writingRules.violations.map(
      (v: { field: string; rule: string }) => `${v.field}:${v.rule}`,
    );
    expect(rulesFound).toContain('progress_class:banned_word');
    expect(rulesFound).toContain('progress_class:literal_backslash_n');
    expect(rulesFound).toContain('progress_class:line_prefix_missing');
    expect(rulesFound).toContain('today_homework:vocabulary_form');
    expect(rulesFound).toContain('today_homework:count_unit');
    expect(rulesFound).toContain('word_delivere:banned_word');
    expect(editedJson.data.warnings.length).toBeGreaterThanOrEqual(4);
    expect(editedJson.data.warnings.some((s: string) => s.includes('progress_class: banned_word (T4, error'))).toBe(true);
    // Violations and warnings never copy student/parent text (PII-free).
    const violationsAndWarnings = JSON.stringify({
      violations: editedJson.data.writingRules.violations,
      warnings: editedJson.data.warnings,
    });
    expect(violationsAndWarnings).not.toContain('교사 확인');
    expect(violationsAndWarnings).not.toContain('미완료');
    expect(violationsAndWarnings).not.toContain('Daily Test');
    expect(violationsAndWarnings).not.toContain('Student Alpha');

    // 3. --report-input override text is also validated.
    const overridePath = writeReportInput(
      dir,
      { clg_name_out: 'Synthetic Academy Branch', word_delivere: '- 학원서버 프린트 확인했습니다.' },
      'override-t4.json',
    );
    const overrideRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--report-input', overridePath],
      makeOverrides(wClean, dir),
    );
    expect(overrideRes.exitCode).toBe(EXIT_OK);
    const overrideJson = JSON.parse(overrideRes.stdout);
    expect(overrideJson.data.writingRules.ok).toBe(false);
    expect(
      overrideJson.data.writingRules.violations.some(
        (v: { field: string; rule: string }) => v.field === 'word_delivere' && v.rule === 'banned_word',
      ),
    ).toBe(true);
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R13
describe('dailyrecord_alimtalk_r13_studyreport_save_approval_and_drift_gates', () => {
  test('save refuses missing approval, wrong approval, tampered form, tampered expiresAt, invalid total_eval, expired plan, and foreign teacher with 0 HTTP requests', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const htmlPath = writeExistingReportHtml(dir);
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', htmlPath, '--out', planPath],
      makeOverrides(w, dir, BASE_TIME),
    );
    expect(planned.exitCode).toBe(EXIT_OK);
    const planSha = JSON.parse(planned.stdout).data.planSha256 as string;
    const readsAfterPlan = w.lmsReads.length;

    // 1. Missing --approve -> user_approval_required, 0 HTTP
    const noApprove = await runCli(
      ['studyreport', 'save', '--plan', planPath],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 2. Wrong --approve -> approval_plan_mismatch, 0 HTTP
    const wrongApprove = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', '0'.repeat(64)],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(wrongApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(wrongApprove.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 3. Tampered form.total_eval -> approval_plan_mismatch, 0 HTTP
    const tamperedPath = join(dir, 'tampered.json');
    const rawPlan = JSON.parse(readFileSync(planPath, 'utf8'));
    rawPlan.form.total_eval = '1';
    writeFileSync(tamperedPath, JSON.stringify(rawPlan));
    const tampered = await runCli(
      ['studyreport', 'save', '--plan', tamperedPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(tampered.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(tampered.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 4. Plan tampered with total_eval = '0' -> studyreport_plan_invalid, 0 HTTP
    const zeroEvalPath = join(dir, 'zero-eval.json');
    const zeroEvalPlan = JSON.parse(readFileSync(planPath, 'utf8'));
    zeroEvalPlan.form.total_eval = '0';
    writeFileSync(zeroEvalPath, JSON.stringify(zeroEvalPlan));
    const zeroEval = await runCli(
      ['studyreport', 'save', '--plan', zeroEvalPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(zeroEval.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(zeroEval.stdout).reasonCode).toBe('studyreport_plan_invalid');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 5. Tampered expiresAt (extending an expired plan forward) -> approval_plan_mismatch, 0 HTTP!
    const extendedPath = join(dir, 'extended-expiry.json');
    const extendedPlan = JSON.parse(readFileSync(planPath, 'utf8'));
    extendedPlan.expiresAt = new Date(BASE_TIME + STUDYREPORT_PLAN_TTL_MS + 3_600_000).toISOString();
    writeFileSync(extendedPath, JSON.stringify(extendedPlan));
    const extended = await runCli(
      ['studyreport', 'save', '--plan', extendedPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + STUDYREPORT_PLAN_TTL_MS + 60_000),
    );
    expect(extended.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(extended.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 6. Expired plan (>15m) -> approval_expired, 0 HTTP
    const expired = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + STUDYREPORT_PLAN_TTL_MS + 1000),
    );
    expect(expired.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(expired.stdout).reasonCode).toBe('approval_expired');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 7. Foreign teacher executing valid approved unexpired plan -> prior_teacher_scope_forbidden, 0 HTTP!
    const foreignPrincipal: AcademyPrincipal = {
      teacherLabel: 'Foreign Teacher',
      teacherKey: '99002',
      collegeKey: '88001',
    };
    const foreign = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 1000, foreignPrincipal),
    );
    expect(foreign.exitCode).toBe(EXIT_REFUSED);
    const foreignJson = JSON.parse(foreign.stdout);
    expect(foreignJson.causeClass).toBe('permission_block');
    expect(foreignJson.reasonCode).toBe('prior_teacher_scope_forbidden');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);
  });

  test('save re-reads DailyRecord and refuses report_target_drift or study_report_already_created with 0 write POSTs', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const htmlPath = writeExistingReportHtml(dir);
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', htmlPath, '--out', planPath],
      makeOverrides(w, dir, BASE_TIME),
    );
    const planSha = JSON.parse(planned.stdout).data.planSha256 as string;

    // Row progress text edited between plan and save -> report_target_drift, 0 POSTs
    w.rows[0]!.progress = '- Edited after plan';
    const drifted = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(drifted.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(drifted.stdout).reasonCode).toBe('report_target_drift');
    expect(w.postForms).toHaveLength(0);
    expect(w.postJsons).toHaveLength(0);

    // StudyReport created externally between plan and save -> study_report_already_created, 0 POSTs
    w.rows[0]!.progress = '- Synthetic Book 1-1 completed';
    w.rows[0]!.reportSeq = '6699';
    const already = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 2000),
    );
    expect(already.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(already.stdout).reasonCode).toBe('study_report_already_created');
    expect(w.postForms).toHaveLength(0);
    expect(w.postJsons).toHaveLength(0);
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R14
describe('dailyrecord_alimtalk_r14_studyreport_save_one_post_readback_and_next_step', () => {
  test('approved save sends exactly one SetDailyReportData POST with prefilled fields and wire total_eval, confirms DailyReportView and live DailyRecord readback, sends 0 Alimtalks, prints next alimtalk plan command, and emits zero PII', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const htmlPath = writeExistingReportHtml(dir);
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', htmlPath, '--out', planPath],
      makeOverrides(w, dir, BASE_TIME),
    );
    expect(planned.exitCode).toBe(EXIT_OK);
    const planSha = JSON.parse(planned.stdout).data.planSha256 as string;

    const saved = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 5000),
    );
    expect(saved.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(saved.stdout);
    expect(json.ok).toBe(true);
    expect(json.command).toBe('studyreport save');
    expect(json.data.status).toBe('saved');
    expect(json.data.effectStatus).toBe('confirmed');
    expect(json.data.reportSeq).toBe('6601');
    expect(json.data.viewVerified).toBe(true);
    expect(json.data.dailyRecordReadback).toEqual({
      verified: true,
      reportState: 'created',
      reportSeq: '6601',
    });
    expect(json.data.writesAttempted).toBe(1);
    expect(json.data.alimtalkSent).toBe(false);
    expect(json.data.automaticRetryAllowed).toBe(false);
    expect(json.data.nextCommand).toBe(`edu-ops alimtalk plan --date ${DATE} --student 77001 --out <file>`);
    expect(json.data.next.gate).toBe('G4');
    expect(json.data.next.command).toBe(`edu-ops alimtalk plan --date ${DATE} --student 77001 --out <file>`);

    // Exactly ONE SetDailyReportData POST, fresh auth checked, DailyReportView GET checked, ZERO Alimtalk calls.
    expect(w.authChecks).toBe(1);
    expect(w.postForms).toHaveLength(1);
    expect(w.postJsons).toHaveLength(0);
    expect(w.postForms[0]!.path).toBe(COURSE_COMMON_SERVLET_PATH);
    expect(w.postForms[0]!.headers['Content-Type']).toBe('application/x-www-form-urlencoded; charset=UTF-8');
    const posted = new URLSearchParams(w.postForms[0]!.body);
    expect([...posted.keys()]).toEqual([...DAILY_REPORT_FORM_FIELDS]);
    expect(posted.get('reqCmd')).toBe('SetDailyReportData');
    expect(posted.get('report_seq')).toBe('0');
    expect(posted.get('stu_pri_no')).toBe('77001');
    expect(posted.get('record_seq')).toBe('5501');
    expect(posted.get('cm_seq')).toBe('3101');
    expect(posted.get('clg_name_out')).toBe('Synthetic Academy Branch');
    expect(posted.get('progress_class')).toBe('- Synthetic Book 1-1 completed');
    expect(posted.get('homework_rate')).toBe('A');
    expect(posted.get('daily_test')).toBe('미실시');
    expect(posted.get('today_homework')).toBe('- 2031-03-05까지\n- Synthetic Book 1-2 p.10-12');
    expect(posted.get('word_delivere')).toBe('- Steady focus today.');
    expect(posted.get('total_eval')).toBe('2');
    expect(w.gets).toHaveLength(1);
    expect(w.gets[0]).toContain('reqCmd=DailyReportView');
    expect(w.gets[0]).toContain('report_seq=6601');

    // Zero PII in output
    expect(saved.stdout).not.toContain('Student Alpha');
    expect(saved.stdout).not.toContain('000-0000-0000');
    expect(saved.stdout).not.toContain('syn-pw');
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R15
describe('dailyrecord_alimtalk_r15_studyreport_save_unverified_zero_retries', () => {
  async function planAndSaveWith(over: Partial<StudyReportWorld>) {
    const dir = makeTempDir();
    const w = makeWorld(over);
    const htmlPath = writeExistingReportHtml(dir);
    const planPath = join(dir, 'sr-plan.json');
    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--total-eval', 'A', '--clg-from-html', htmlPath, '--out', planPath],
      makeOverrides(w, dir, BASE_TIME),
    );
    const planSha = JSON.parse(planned.stdout).data.planSha256 as string;
    const saved = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 2000),
    );
    return { w, saved, json: JSON.parse(saved.stdout) };
  }

  test('transport error yields unverified with 1 POST, 0 retries, and read-first instruction', async () => {
    const { w, saved, json } = await planAndSaveWith({ postFormMode: 'throw' });
    expect(saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(json.ok).toBe(false);
    expect(json.status).toBe('unverified');
    expect(json.effectStatus).toBe('uncertain');
    expect(json.reasonCode).toBe('transport_uncertain');
    expect(json.automaticRetryAllowed).toBe(false);
    expect(json.nextAction).toContain(`edu-ops dailyrecord get 77001 --date ${DATE} --for-write`);
    expect(json.data.nextCommand).toBeUndefined();
    expect(w.postForms).toHaveLength(1);
    expect(w.postJsons).toHaveLength(0);
  });

  test('unreadable SetDailyReportData response yields unverified with 1 POST and 0 retries', async () => {
    const { w, saved, json } = await planAndSaveWith({ postFormMode: 'unreadable' });
    expect(saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(json.status).toBe('unverified');
    expect(json.reasonCode).toBe('daily_report_response_unreadable');
    expect(json.automaticRetryAllowed).toBe(false);
    expect(w.postForms).toHaveLength(1);
    expect(w.postJsons).toHaveLength(0);
  });

  test('non-OK SetDailyReportData JSON yields unverified with 1 POST and 0 retries', async () => {
    const { w, saved, json } = await planAndSaveWith({ postFormMode: 'fail_json' });
    expect(saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(json.status).toBe('unverified');
    expect(json.reasonCode).toBe('daily_report_save_failed');
    expect(json.automaticRetryAllowed).toBe(false);
    expect(w.postForms).toHaveLength(1);
  });

  test('failed DailyReportView preview yields unverified with 1 POST and 0 retries', async () => {
    const { w, saved, json } = await planAndSaveWith({ viewMode: 'http_500' });
    expect(saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(json.status).toBe('unverified');
    expect(json.reasonCode).toBe('daily_report_view_unverified');
    expect(json.data.reportSeq).toBe('6601');
    expect(json.data.viewVerified).toBe(false);
    expect(w.postForms).toHaveLength(1);
  });

  test('unconfirmed live DailyRecord readback (still not_created or mismatched reportSeq) yields unverified with 0 retries', async () => {
    const stillZero = await planAndSaveWith({ updateDayRecordOnSave: false });
    expect(stillZero.saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(stillZero.json.status).toBe('unverified');
    expect(stillZero.json.reasonCode).toBe('studyreport_readback_unconfirmed');
    expect(stillZero.json.data.dailyRecordReadback.verified).toBe(false);
    expect(stillZero.json.data.nextCommand).toBeUndefined();
    expect(stillZero.w.postForms).toHaveLength(1);

    const mismatched = await planAndSaveWith({ readbackReportSeqOverride: '9999' });
    expect(mismatched.saved.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(mismatched.json.status).toBe('unverified');
    expect(mismatched.json.reasonCode).toBe('studyreport_readback_unconfirmed');
    expect(mismatched.json.data.dailyRecordReadback).toEqual({
      verified: false,
      reportState: 'created',
      reportSeq: '9999',
    });
    expect(mismatched.w.postForms).toHaveLength(1);
  });
});

describe('studyreport CLI help and uid 10000 worker delegation', () => {
  test('help text documents studyreport plan prefill flags and save without _review boilerplate', async () => {
    const general = await runCli(['--help']);
    expect(general.exitCode).toBe(EXIT_OK);
    expect(general.stdout).toContain('studyreport plan');
    expect(general.stdout).toContain('--total-eval');
    expect(general.stdout).toContain('studyreport save');
    expect(general.stdout).toContain('study_report_already_created');
    expect(general.stdout).toContain('report_field_needs_teacher');

    const planHelp = await runCli(['studyreport', 'plan', '--help']);
    expect(planHelp.exitCode).toBe(EXIT_OK);
    expect(planHelp.stdout).toContain('--total-eval');
    expect(planHelp.stdout).toContain('--report-input');
    expect(planHelp.stdout).toContain('--clg-from-html');
    expect(planHelp.stdout).toContain('--clg-from-date');
    expect(planHelp.stdout).toContain('--clg-from-student');
    expect(planHelp.stdout).toContain('--out');

    const saveHelp = await runCli(['studyreport', 'save', '--help']);
    expect(saveHelp.exitCode).toBe(EXIT_OK);
    expect(saveHelp.stdout).toContain('--plan');
    expect(saveHelp.stdout).toContain('--approve');

    const branchHelp = await runCli(['studyreport', 'branch', '--help']);
    expect(branchHelp.exitCode).toBe(EXIT_OK);
    expect(branchHelp.stdout).toContain('--clg-from-html');
    expect(branchHelp.stdout).toContain('--clg-from-date');
    expect(branchHelp.stdout).toContain('--student');
  });

  test('root delegates studyreport plan/save/branch to uid 10000 worker and resolves path flags including --clg-from-html', () => {
    expect(shouldDelegateToWorker(['studyreport', 'plan', '--date', DATE, '--student', '77001'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', 'save', '--plan', '/var/lib/academy-read/edu-ops/files/p.json'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', 'branch'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', 'branch', '--clg-from-html', '/var/lib/academy-read/edu-ops/files/e.html'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', '--help'], 0)).toBe(false);

    expect(
      prepareWorkerArgs(
        [
          'studyreport',
          'plan',
          '--date',
          DATE,
          '--student',
          '77001',
          '--total-eval',
          'A',
          '--report-input',
          'in.json',
          '--clg-from-html',
          'existing.html',
          '--out',
          'out.json',
        ],
        '/var/lib/academy-read/edu-ops/files',
      ),
    ).toEqual([
      'studyreport',
      'plan',
      '--date',
      DATE,
      '--student',
      '77001',
      '--total-eval',
      'A',
      '--report-input',
      '/var/lib/academy-read/edu-ops/files/in.json',
      '--clg-from-html',
      '/var/lib/academy-read/edu-ops/files/existing.html',
      '--out',
      '/var/lib/academy-read/edu-ops/files/out.json',
    ]);

    expect(() =>
      prepareWorkerArgs(['studyreport', 'plan', '--clg-from-html', '/root/sr.html'], '/tmp'),
    ).toThrow('worker_path_inaccessible');

    expect(() =>
      prepareWorkerArgs(['studyreport', 'save', '--plan', '/root/sr.json', '--approve', 'a'.repeat(64)], '/tmp'),
    ).toThrow('worker_path_inaccessible');
  });
});
