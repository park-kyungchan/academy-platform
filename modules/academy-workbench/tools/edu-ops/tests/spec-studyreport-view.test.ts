import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { requestEffect } from '../../../../../apps/academy/dc-gang-a/src/lms/readModeGuard.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { prepareWorkerArgs, shouldDelegateToWorker } from '../src/delegate.ts';
import {
  DAY_RECORD_VIEW_FUNCTIONS,
  STUDYREPORT_VIEW_ROW_PROTOCOL,
  extractDayRecordViewFunctions,
  summarizeStudyReportHtml,
  validateStudyReportViewGet,
} from '../src/studyreport-view.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

// Strictly invented synthetic test identities (zero real student PII, zero real credentials).
const DATE = '2031-03-03';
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

const SAMPLE_INLINE_SCRIPTS = `
<script src="/js/external-ignored.js"></script>
<script type="text/javascript">
function unlistedHelper(x) { return x + 1; }
function onAttn(idx, course_seq, stu_pri_no, record_seq, cm_seq) {
  var req = "/servlet/controller.cct.dayrecord.DayRecordServlet?reqCmd=udtAttn&cm_seq=" + cm_seq;
  return req;
}
function onFoPrg(idx, course_seq, stu_pri_no, record_seq, cm_seq) {
  return "prg:" + record_seq;
}
function onFoHw(idx, course_seq, stu_pri_no, record_seq, cm_seq) {
  return "hw:" + record_seq;
}
function onFoMm(idx, course_seq, stu_pri_no, record_seq, cm_seq) {
  return "mm:" + record_seq;
}
function onFoStuMemo(idx, course_seq, stu_pri_no, record_seq, cm_seq) {
  return "memo:" + stu_pri_no;
}
function onOpenDaysMain(stu_pri_no) {
  return stu_pri_no;
}
function onDailyReport(report_seq, stu_pri_no, record_seq, cm_seq) {
  // comment with } brace
  /* block comment with { brace */
  var left = (screen.width - 700) / 2;
  var re = /\\d{2}\\/[a-z]+/g;
  var url = "/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=" + report_seq + "&stu_pri_no=" + stu_pri_no + "&record_seq=" + record_seq + "&cm_seq=" + cm_seq;
  window.open(url, "dailyReportWin", "width=700,height=800,left=" + left);
}
function setDailyTest(record_seq, cm_seq, cnt) {
  return record_seq + ":" + cm_seq + ":" + cnt;
}
function openHomeWorkRate(record_seq, cm_seq, cnt) {
  return record_seq + ":" + cm_seq + ":" + cnt;
}
</script>`;

const SAMPLE_VIEW_HTML = `<!doctype html>
<html>
<head><title>Synthetic StudyReport View</title></head>
<body>
  <form id="dailyForm" name="dailyForm" action="/servlet/controller.cct.common.CourseCommonServlet;jsessionid=SECRET_SID" method="post">
    <input type="hidden" name="reqCmd" value="SetDailyReportData" />
    <input type="hidden" name="report_seq" value="6601" />
    <input type="hidden" name="stu_pri_no" value="77001" />
    <input type="text" name="clg_name_out" value="Synthetic Academy Branch Secret" />
    <textarea name="progress_class">Secret Progress Unit 1-1 Completed</textarea>
    <select name="homework_rate">
      <option value="4">A</option>
      <option value="5" selected>A+</option>
    </select>
    <input type="text" name="daily_test" value="90점 Secret" style="display:none" />
    <textarea name="total_eval" hidden>Secret Total Evaluation Body</textarea>
  </form>
</body>
</html>`;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studyreport-view-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface ViewWorld {
  rows: Array<{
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
    reportSeq: string | null;
  }>;
  requests: Array<{ method: string; pathname: string; search: string }>;
  viewStatus: number;
  viewContentType: string;
  viewBody: string;
  viewThrow: boolean;
}

function makeWorld(over: Partial<ViewWorld> = {}): ViewWorld {
  return {
    rows: [
      {
        studentKey: '77001',
        studentName: 'Student Alpha',
        courseKey: '3001',
        recordKey: '5501',
        membershipKey: '3101',
        attendance: 'Y',
        progress: '- Synthetic Book Alpha 1-1 Secret Progress',
        homework: '- 2031-03-05까지\n- Synthetic Book Alpha 1-2 Secret HW',
        lessonMemo: '- Alpha Secret Lesson Memo.',
        dailyTest: '9',
        homeworkRate: '5',
        reportSeq: '6601',
      },
      {
        studentKey: '77002',
        studentName: 'Student Beta',
        courseKey: '3002',
        recordKey: '5502',
        membershipKey: '3102',
        attendance: 'L',
        progress: '- Other Student Beta Private Progress',
        homework: '- Other Student Beta Private HW',
        lessonMemo: '- Other Student Beta Private Memo.',
        dailyTest: '7',
        homeworkRate: '3',
        reportSeq: '6602',
      },
    ],
    requests: [],
    viewStatus: 200,
    viewContentType: 'text/html; charset=utf-8',
    viewBody: SAMPLE_VIEW_HTML,
    viewThrow: false,
    ...over,
  };
}

function renderDayRecordHtml(w: ViewWorld, iso: string, teacherKey: string): string {
  const trs = w.rows
    .map((r) => {
      const reportCell =
        r.reportSeq === null
          ? '<td></td>'
          : `<td><img onclick="javascript:onDailyReport(${r.reportSeq},${r.studentKey},${r.recordKey},${r.membershipKey});" /></td>`;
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
  return `<!doctype html><html><body><input name="std_date" value="${iso}"><input name="teacher_pri_no" value="${teacherKey}"><table>${trs}</table>${SAMPLE_INLINE_SCRIPTS}</body></html>`;
}

function createTransport(w: ViewWorld): SourceTransport {
  const syntheticCookie = ['JSESSIONID', 'syn-cookie-val'].join('=') + '; Path=/';
  return async (url, init) => {
    const parsed = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : '';
    w.requests.push({ method, pathname: parsed.pathname, search: parsed.search });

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
        student_list: w.rows.map((r) => ({
          user_key: r.studentKey,
          user_name: r.studentName,
          grade_name: 'M1',
          user_jumin: '000000-0000000',
        })),
      });
    }
    if (parsed.pathname === '/servlet/controller.cct.tutor.DayRecordServlet') {
      const ymd = form.get('std_ymd') ?? DATE.replaceAll('-', '');
      const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
      const tk = form.get('teacher_pri_no') ?? PRINCIPAL.teacherKey;
      return new Response(renderDayRecordHtml(w, iso, tk), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (parsed.pathname === '/servlet/controller.cct.common.CourseCommonServlet') {
      if (w.viewThrow) throw new Error('ECONNRESET');
      return new Response(w.viewBody, {
        status: w.viewStatus,
        headers: { 'Content-Type': w.viewContentType },
      });
    }
    return new Response('not found', { status: 404 });
  };
}

function makeOverrides(w: ViewWorld, storeDir: string): CliRuntimeOverrides {
  return {
    storeDir,
    principal: PRINCIPAL,
    credential: SYNTHETIC_CREDENTIAL,
    transport: createTransport(w),
    now: () => BASE_TIME,
  };
}

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R16
describe('dailyrecord_alimtalk_r16_studyreport_view_row_and_scripts', () => {
  test('mode 1 writes 0600 JSON with row keys, 6 fields, and allowlisted inline script function sources; excludes HTML and other students; stdout has no field text or function bodies', async () => {
    const dir = makeTempDir();
    const storeDir = join(dir, 'store');
    const outPath = join(dir, 'row-view.json');
    const w = makeWorld();

    const res = await runCli(
      ['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', outPath],
      makeOverrides(w, storeDir),
    );
    expect(res.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.command).toBe('studyreport view');
    expect(json.data.mode).toBe('row');
    expect(json.data.out).toBe(outPath);
    expect(json.data.writesAttempted).toBe(0);
    expect(json.data.automaticRetryAllowed).toBe(false);
    expect(json.data.row).toEqual({
      report_seq: '6601',
      stu_pri_no: '77001',
      record_seq: '5501',
      cm_seq: '3101',
      reportState: 'created',
    });
    expect(json.data.functionsFound).toEqual([...DAY_RECORD_VIEW_FUNCTIONS]);

    // File written with mode 0600 and matching bytes + sha256
    expect(existsSync(outPath)).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    const fileText = readFileSync(outPath, 'utf8');
    expect(json.data.bytes).toBe(Buffer.byteLength(fileText, 'utf8'));
    expect(json.data.sha256).toBe(createHash('sha256').update(fileText).digest('hex'));

    // File contents: target row + 6 fields + 9 allowlisted inline functions; NO whole HTML, NO other student, NO unlisted/external scripts
    const parsedFile = JSON.parse(fileText);
    expect(parsedFile.protocol).toBe(STUDYREPORT_VIEW_ROW_PROTOCOL);
    expect(parsedFile.row).toEqual({
      report_seq: '6601',
      stu_pri_no: '77001',
      record_seq: '5501',
      cm_seq: '3101',
      course_seq: '3001',
      reportState: 'created',
    });
    expect(parsedFile.fields).toEqual({
      attendance: 'Y',
      progress: '- Synthetic Book Alpha 1-1 Secret Progress',
      homework: '- 2031-03-05까지\n- Synthetic Book Alpha 1-2 Secret HW',
      lessonMemo: '- Alpha Secret Lesson Memo.',
      dailyTestAssessment: '9',
      previousHomeworkAssessment: '5',
    });
    expect(Object.keys(parsedFile.scriptFunctions)).toEqual([...DAY_RECORD_VIEW_FUNCTIONS]);
    expect(parsedFile.scriptFunctions.onDailyReport).toContain('window.open(url');
    expect(parsedFile.scriptFunctions.onDailyReport).toContain('(screen.width - 700) / 2');
    expect(parsedFile.scriptFunctions.onDailyReport).toContain('DailyReportView');
    expect(parsedFile.scriptFunctions.unlistedHelper).toBeUndefined();
    expect(parsedFile.functionsMissing).toEqual([]);

    // No whole HTML page and no other student's row in file
    expect(fileText).not.toContain('<!doctype html>');
    expect(fileText).not.toContain('<table>');
    expect(fileText).not.toContain('77002');
    expect(fileText).not.toContain('Student Beta');
    expect(fileText).not.toContain('Other Student Beta Private');
    expect(fileText).not.toContain('Student Alpha');

    // Stdout receipt has NO field text, NO function bodies, NO student names, NO credentials
    expect(res.stdout).not.toContain('Secret Progress');
    expect(res.stdout).not.toContain('Secret HW');
    expect(res.stdout).not.toContain('Secret Lesson Memo');
    expect(res.stdout).not.toContain('window.open');
    expect(res.stdout).not.toContain('DailyReportView');
    expect(res.stdout).not.toContain('Student Alpha');
    expect(res.stdout).not.toContain('Student Beta');
    expect(res.stdout).not.toContain('syn-pw');
    expect(res.stdout).not.toContain('syn-cookie-val');

    // No cache directory or SQLite files created
    expect(existsSync(storeDir)).toBe(false);
  });

  test('mode 1 reports report_seq "0" for not_created rows, refuses existing --out with 0 HTTP calls, and refuses --cache-only', async () => {
    const dir = makeTempDir();
    const storeDir = join(dir, 'store');
    const existingOut = join(dir, 'already-there.json');
    writeFileSync(existingOut, '{"keep":true}\n');
    const w = makeWorld();
    w.rows[0]!.reportSeq = '0';

    // Existing --out refused BEFORE any HTTP call
    const existsRes = await runCli(
      ['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', existingOut],
      makeOverrides(w, storeDir),
    );
    expect(existsRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(existsRes.stdout).reasonCode).toBe('output_exists');
    expect(w.requests).toHaveLength(0);
    expect(readFileSync(existingOut, 'utf8')).toBe('{"keep":true}\n');

    // --cache-only refused with 0 HTTP calls
    const cacheOnlyRes = await runCli(
      ['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', join(dir, 'c.json'), '--cache-only'],
      makeOverrides(w, storeDir),
    );
    expect(cacheOnlyRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(cacheOnlyRes.stdout).reasonCode).toBe('studyreport_view_invalid');
    expect(w.requests).toHaveLength(0);

    // Works with student name and reportState: not_created
    const freshOut = join(dir, 'not-created.json');
    const okRes = await runCli(
      ['studyreport', 'view', '--date', DATE, '--student', 'Student Alpha', '--out', freshOut],
      makeOverrides(w, storeDir),
    );
    expect(okRes.exitCode).toBe(EXIT_OK);
    const okJson = JSON.parse(okRes.stdout);
    expect(okJson.data.row.report_seq).toBe('0');
    expect(okJson.data.row.reportState).toBe('not_created');
    expect(JSON.parse(readFileSync(freshOut, 'utf8')).row.report_seq).toBe('0');
  });

  test('extractDayRecordViewFunctions ignores comments/strings/regexes and external script tags', () => {
    const html = `<html><body>
      <script src="/js/app.js">function onDailyReport(){/* ignored */}</script>
      <script>
        // function onAttn() { return "fake"; }
        var s = "function onFoPrg() {}";
        function onDailyReport(a, b, c, d) {
          var half = a / 2;
          var rx = /[}]/g;
          return half;
        }
      </script>
    </body></html>`;
    const extracted = extractDayRecordViewFunctions(html);
    expect(extracted.functionsFound).toEqual(['onDailyReport']);
    expect(extracted.scriptFunctions.onDailyReport).toContain('var rx = /[}]/g;');
    expect(extracted.scriptFunctions.onAttn).toBeUndefined();
    expect(extracted.scriptFunctions.onFoPrg).toBeUndefined();
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R17
describe('dailyrecord_alimtalk_r17_studyreport_view_guarded_get_and_summary', () => {
  test('mode 2 sends exactly one guarded GET, writes raw body 0600, emits form summary without any input values, and writes no cache', async () => {
    const dir = makeTempDir();
    const storeDir = join(dir, 'store');
    const outPath = join(dir, 'view-page.html');
    const w = makeWorld();
    const allowedPath = '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain&report_seq=6601';

    const res = await runCli(
      ['studyreport', 'view', '--report-seq', '6601', '--get', allowedPath, '--out', outPath],
      makeOverrides(w, storeDir),
    );
    expect(res.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.command).toBe('studyreport view');
    expect(json.data.mode).toBe('get');
    expect(json.data.reportSeq).toBe('6601');
    expect(json.data.pathname).toBe('/servlet/controller.cct.common.CourseCommonServlet');
    expect(json.data.out).toBe(outPath);
    expect(json.data.httpStatus).toBe(200);
    expect(json.data.contentType).toBe('text/html; charset=utf-8');
    expect(json.data.bytes).toBe(Buffer.byteLength(SAMPLE_VIEW_HTML, 'utf8'));
    expect(json.data.sha256).toBe(createHash('sha256').update(SAMPLE_VIEW_HTML).digest('hex'));
    expect(json.data.writesAttempted).toBe(0);
    expect(json.data.automaticRetryAllowed).toBe(false);

    // Exactly ONE GET to CourseCommonServlet
    const targetGets = w.requests.filter((r) => r.pathname === '/servlet/controller.cct.common.CourseCommonServlet');
    expect(targetGets).toHaveLength(1);
    expect(targetGets[0]!.method).toBe('GET');

    // Raw HTML written to --out (0600)
    expect(existsSync(outPath)).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(outPath, 'utf8')).toBe(SAMPLE_VIEW_HTML);

    // Structural form summary in stdout (id/name/action/method; field name/type/valueLength/hidden; NEVER values)
    expect(json.data.htmlSummary.formCount).toBe(1);
    expect(json.data.htmlSummary.forms[0]).toEqual({
      id: 'dailyForm',
      name: 'dailyForm',
      action: '/servlet/controller.cct.common.CourseCommonServlet',
      method: 'post',
      fields: [
        { name: 'reqCmd', type: 'hidden', valueLength: 'SetDailyReportData'.length, hidden: true },
        { name: 'report_seq', type: 'hidden', valueLength: 4, hidden: true },
        { name: 'stu_pri_no', type: 'hidden', valueLength: 5, hidden: true },
        { name: 'clg_name_out', type: 'text', valueLength: 'Synthetic Academy Branch Secret'.length, hidden: false },
        { name: 'progress_class', type: 'textarea', valueLength: 'Secret Progress Unit 1-1 Completed'.length, hidden: false },
        { name: 'homework_rate', type: 'select', valueLength: 1, hidden: false },
        { name: 'daily_test', type: 'text', valueLength: '90점 Secret'.length, hidden: true },
        { name: 'total_eval', type: 'textarea', valueLength: 'Secret Total Evaluation Body'.length, hidden: true },
      ],
    });

    // Zero form field values, zero jsessionid, zero credentials in stdout
    for (const secret of [
      'Synthetic Academy Branch Secret',
      'Secret Progress Unit 1-1 Completed',
      '90점 Secret',
      'Secret Total Evaluation Body',
      'SetDailyReportData',
      'SECRET_SID',
      'syn-pw',
      'syn-cookie-val',
    ]) {
      expect(res.stdout).not.toContain(secret);
    }

    // No cache directory created
    expect(existsSync(storeDir)).toBe(false);
    expect(readdirSync(dir)).toEqual(['view-page.html']);
  });

  test('mode 2 refuses (0 requests) full URL, another host, /servlet/controller.appui., traversal, SetDailyReportData, Delete/send/cancel/udt/Insert/Update/Save, non-GET, existing --out, and guard-classified writes (including DailyReportView)', async () => {
    const dir = makeTempDir();
    const storeDir = join(dir, 'store');

    const badCases: Array<{ label: string; get: string; expectedCode: string }> = [
      {
        label: 'full URL same host',
        get: 'https://dc.gang-a.kr/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain',
        expectedCode: 'studyreport_view_path_forbidden',
      },
      {
        label: 'full URL another host',
        get: 'https://evil.example/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain',
        expectedCode: 'studyreport_view_path_forbidden',
      },
      {
        label: 'protocol-relative another host',
        get: '//evil.example/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain',
        expectedCode: 'studyreport_view_path_forbidden',
      },
      {
        label: '/servlet/controller.appui. path (even if guard-read)',
        get: '/servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList',
        expectedCode: 'studyreport_view_path_forbidden',
      },
      {
        label: 'path traversal out of controller.cct.',
        get: '/servlet/controller.cct.common.CourseCommonServlet/../../servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList',
        expectedCode: 'studyreport_view_path_forbidden',
      },
      {
        label: 'reqCmd=SetDailyReportData',
        get: '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=SetDailyReportData&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'p_process=DeleteReport',
        get: '/servlet/controller.cct.common.CourseCommonServlet?p_process=DeleteReport&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'p_process=sendStudyReport',
        get: '/servlet/controller.cct.common.CourseCommonServlet?p_process=sendStudyReport&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'p_process=cancelReport',
        get: '/servlet/controller.cct.common.CourseCommonServlet?p_process=cancelReport&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'reqCmd=udtPrg',
        get: '/servlet/controller.cct.dayrecord.DayRecordServlet?reqCmd=udtPrg&record_seq=5501',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'reqCmd=InsertRow / UpdateRow / SaveRow',
        get: '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=SaveReport&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'guard-classified write: DailyReportView (not in readModeGuard allowlist)',
        get: '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=6601&clg_name_out=Synthetic',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'guard-classified write: unlisted reqCmd',
        get: '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=GetDailyReportPopup&report_seq=6601',
        expectedCode: 'write_forbidden',
      },
      {
        label: 'mixed read reqCmd + mutating p_process',
        get: '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain&p_process=cancelReport',
        expectedCode: 'write_forbidden',
      },
    ];

    // Verify requestEffect directly classifies DailyReportView GET as 'write' (fail-closed)
    expect(
      requestEffect(
        'GET',
        new URL('https://dc.gang-a.kr/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=6601&clg_name_out=Synthetic'),
      ),
    ).toBe('write');

    for (const [idx, tc] of badCases.entries()) {
      const w = makeWorld();
      const outPath = join(dir, `refused-${idx}.html`);
      const res = await runCli(
        ['studyreport', 'view', '--report-seq', '6601', '--get', tc.get, '--out', outPath],
        makeOverrides(w, storeDir),
      );
      expect(res.exitCode, tc.label).toBe(EXIT_REFUSED);
      expect(JSON.parse(res.stdout).reasonCode, tc.label).toBe(tc.expectedCode);
      expect(w.requests, tc.label).toHaveLength(0);
      expect(existsSync(outPath), tc.label).toBe(false);
    }

    // Non-GET method refused by validator directly
    await expect(
      validateStudyReportViewGet('/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain', 'POST'),
    ).rejects.toThrow('write_forbidden');

    // Existing --out refused with 0 HTTP requests
    const existing = join(dir, 'existing-get.html');
    writeFileSync(existing, 'existing');
    const wExist = makeWorld();
    const existRes = await runCli(
      [
        'studyreport',
        'view',
        '--report-seq',
        '6601',
        '--get',
        '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain',
        '--out',
        existing,
      ],
      makeOverrides(wExist, storeDir),
    );
    expect(existRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(existRes.stdout).reasonCode).toBe('output_exists');
    expect(wExist.requests).toHaveLength(0);
  });

  test('mode 2 performs 0 automatic retries on transport failure', async () => {
    const dir = makeTempDir();
    const outPath = join(dir, 'failed.html');
    const w = makeWorld({ viewThrow: true });
    const res = await runCli(
      [
        'studyreport',
        'view',
        '--report-seq',
        '6601',
        '--get',
        '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain&report_seq=6601',
        '--out',
        outPath,
      ],
      makeOverrides(w, join(dir, 'store')),
    );
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const targetGets = w.requests.filter((r) => r.pathname === '/servlet/controller.cct.common.CourseCommonServlet');
    expect(targetGets).toHaveLength(1);
    expect(existsSync(outPath)).toBe(false);
  });

  test('summarizeStudyReportHtml returns empty summary for non-HTML payloads', () => {
    expect(summarizeStudyReportHtml('{"result":"OK"}', 'application/json')).toEqual({ formCount: 0, forms: [] });
  });

  test('mode 2 end-to-end reads the guarded reqCmd=DailyReport window for an existing report_seq and refuses report_seq=0, missing, or mismatched report_seq with 0 requests', async () => {
    const dir = makeTempDir();
    const storeDir = join(dir, 'store');
    const outPath = join(dir, 'daily-report-window.html');
    const windowHtml = `<!doctype html>
<html>
<body>
  <form id="dailyForm" name="dailyForm" method="post" action="/servlet/controller.cct.common.CourseCommonServlet">
    <input type="hidden" name="reqCmd" value="SetDailyReportData" />
    <input type="hidden" name="tutor_pri_no" value="99001" />
    <input type="hidden" name="the_date" value="${DATE}" />
    <input type="hidden" name="report_seq" value="6601" />
    <input type="hidden" name="stu_pri_no" value="77001" />
    <input type="hidden" name="record_seq" value="5501" />
    <input type="hidden" name="cm_seq" value="3101" />
    <input type="hidden" name="clg_name_out" value="Synthetic Private Branch Name" />
    <textarea name="progress_class">Secret Progress Body</textarea>
    <input type="text" name="homework_rate" value="A" />
    <input type="text" name="daily_test" value="미실시" />
    <textarea name="today_homework">Secret Homework Body</textarea>
    <textarea name="word_delivere">Secret Memo Body</textarea>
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

    const w = makeWorld({ viewBody: windowHtml });
    const dailyReportUrl =
      `/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReport` +
      `&tutor_pri_no=99001&the_date=${DATE}&report_seq=6601&stu_pri_no=77001&record_seq=5501&cm_seq=3101`;

    const res = await runCli(
      ['studyreport', 'view', '--report-seq', '6601', '--get', dailyReportUrl, '--out', outPath],
      makeOverrides(w, storeDir),
    );
    expect(res.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.data.mode).toBe('get');
    expect(json.data.reportSeq).toBe('6601');
    expect(json.data.httpStatus).toBe(200);
    expect(json.data.writesAttempted).toBe(0);
    expect(json.data.htmlSummary.formCount).toBe(1);
    expect(json.data.htmlSummary.forms[0].id).toBe('dailyForm');
    expect(json.data.htmlSummary.forms[0].fields).toContainEqual({
      name: 'clg_name_out',
      type: 'hidden',
      valueLength: 'Synthetic Private Branch Name'.length,
      hidden: true,
    });
    expect(json.data.htmlSummary.forms[0].fields).toContainEqual({
      name: 'total_eval',
      type: 'select',
      valueLength: 1,
      hidden: false,
    });

    // Zero form field values leaked to stdout; raw HTML saved 0600; 0 cache dirs created.
    for (const secret of [
      'Synthetic Private Branch Name',
      'Secret Progress Body',
      'Secret Homework Body',
      'Secret Memo Body',
      '미실시',
    ]) {
      expect(res.stdout).not.toContain(secret);
    }
    expect(readFileSync(outPath, 'utf8')).toBe(windowHtml);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(existsSync(storeDir)).toBe(false);

    // Exactly ONE GET to CourseCommonServlet
    const targetGets = w.requests.filter((r) => r.pathname === '/servlet/controller.cct.common.CourseCommonServlet');
    expect(targetGets).toHaveLength(1);
    expect(targetGets[0]!.method).toBe('GET');

    // Refuses report_seq=0, missing report_seq, repeated report_seq, and mismatched report_seq with 0 HTTP calls
    const badDailyReportCases = [
      `/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReport&tutor_pri_no=99001&the_date=${DATE}&report_seq=0&stu_pri_no=77001&record_seq=5501&cm_seq=3101`,
      `/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReport&tutor_pri_no=99001&the_date=${DATE}&stu_pri_no=77001&record_seq=5501&cm_seq=3101`,
      `/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReport&report_seq=6601&report_seq=0`,
      `/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReport&report_seq=6602`,
    ];
    for (const [idx, badPath] of badDailyReportCases.entries()) {
      const wBad = makeWorld({ viewBody: windowHtml });
      const badOut = join(dir, `bad-dr-${idx}.html`);
      const badRes = await runCli(
        ['studyreport', 'view', '--report-seq', '6601', '--get', badPath, '--out', badOut],
        makeOverrides(wBad, storeDir),
      );
      expect(badRes.exitCode, badPath).toBe(EXIT_REFUSED);
      expect(JSON.parse(badRes.stdout).reasonCode, badPath).toBe('studyreport_view_path_forbidden');
      expect(wBad.requests, badPath).toHaveLength(0);
      expect(existsSync(badOut), badPath).toBe(false);
    }

    // POST on DailyReport still refused write_forbidden
    await expect(validateStudyReportViewGet(dailyReportUrl, 'POST', '6601')).rejects.toThrow('write_forbidden');
  });
});

describe('studyreport view help text and uid 10000 worker delegation', () => {
  test('help text and top-level help document studyreport view and both modes', async () => {
    const top = await runCli(['--help']);
    expect(top.exitCode).toBe(EXIT_OK);
    expect(top.stdout).toContain('studyreport view');

    const group = await runCli(['studyreport', '--help']);
    expect(group.exitCode).toBe(EXIT_OK);
    expect(group.stdout).toContain('plan|save|view');
    expect(group.stdout).toContain('view');

    const viewHelp = await runCli(['studyreport', 'view', '--help']);
    expect(viewHelp.exitCode).toBe(EXIT_OK);
    expect(viewHelp.stdout).toContain('--date');
    expect(viewHelp.stdout).toContain('--student');
    expect(viewHelp.stdout).toContain('--report-seq');
    expect(viewHelp.stdout).toContain('--get');
    expect(viewHelp.stdout).toContain('--out');
    expect(viewHelp.stdout).toContain('/servlet/controller.cct.');
  });

  test('root delegates studyreport view to uid 10000 worker and handles --out path flag', () => {
    expect(
      shouldDelegateToWorker(['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', 'row.json'], 0),
    ).toBe(true);
    expect(
      shouldDelegateToWorker(
        [
          'studyreport',
          'view',
          '--report-seq',
          '6601',
          '--get',
          '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain',
          '--out',
          'view.html',
        ],
        0,
      ),
    ).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', 'view', '--help'], 0)).toBe(false);

    expect(
      prepareWorkerArgs(
        ['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', 'row.json'],
        '/var/lib/academy-read/edu-ops/files',
      ),
    ).toEqual([
      'studyreport',
      'view',
      '--date',
      DATE,
      '--student',
      '77001',
      '--out',
      '/var/lib/academy-read/edu-ops/files/row.json',
    ]);

    expect(() =>
      prepareWorkerArgs(['studyreport', 'view', '--date', DATE, '--student', '77001', '--out', '/root/row.json'], '/tmp'),
    ).toThrow('worker_path_inaccessible');
  });
});
