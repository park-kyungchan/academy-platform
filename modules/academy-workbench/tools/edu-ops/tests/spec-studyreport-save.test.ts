import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  PROVEN_DAILY_REPORT_FIELDS,
  STUDYREPORT_PLAN_TTL_MS,
  UNVERIFIED_DAILY_REPORT_FIELDS,
} from '../src/studyreport.ts';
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

interface StudyReportWorld {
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
    /** null => omit onDailyReport control; '0' => not_created; positive => created */
    reportSeq: string | null;
    /** optional override for the student arg of onDailyReport to simulate control drift */
    reportControlStudentKey?: string;
  }>;
  lmsReads: Array<{ method: string; path: string }>;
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
        dailyTest: '9',
        homeworkRate: '5',
        reportSeq: '0',
      },
    ],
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

function renderDayRecordHtml(w: StudyReportWorld, iso: string, teacherKey: string): string {
  const trs = w.rows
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
    w.lmsReads.push({ method, path: parsed.pathname });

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
      return new Response(renderDayRecordHtml(w, iso, tk), {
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

function makeOverrides(w: StudyReportWorld, storeDir: string, nowMs = BASE_TIME): CliRuntimeOverrides {
  return {
    storeDir,
    principal: PRINCIPAL,
    credential: SYNTHETIC_CREDENTIAL,
    transport: createLmsTransport(w),
    alimtalkTransport: createAlimtalkTransport(w),
    now: () => nowMs,
  };
}

function unverifiedReportFields(): Record<string, string> {
  return {
    clg_name_out: 'Synthetic Academy Branch',
    progress_class: '- Synthetic Book 1-1 completed',
    homework_rate: 'A+',
    daily_test: '90',
    today_homework: '- 2031-03-05까지\n- Synthetic Book 1-2 p.10-12',
    word_delivere: '- Steady focus today.',
    total_eval: 'Solid lesson mastery.',
  };
}

function writeReportInput(dir: string, obj: Record<string, unknown>, name = 'report-input.json'): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(obj, null, 2));
  return path;
}

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R12
describe('dailyrecord_alimtalk_r12_studyreport_plan_zero_writes_deterministic_and_refusals', () => {
  test('plan performs 0 write requests, emits deterministic planSha256 across timestamps, writes 0600 file, and shows all 14 fields with report_seq 0', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const inputPath = writeReportInput(dir, unverifiedReportFields());
    const outPath = join(dir, 'sr-plan.json');

    const res1 = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath, '--out', outPath],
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
    expect(json1.data.fieldSources.proven).toEqual([...PROVEN_DAILY_REPORT_FIELDS]);
    expect(json1.data.fieldSources.teacherSupplied).toEqual([...UNVERIFIED_DAILY_REPORT_FIELDS]);
    expect(Date.parse(json1.data.expiresAt) - BASE_TIME).toBe(STUDYREPORT_PLAN_TTL_MS);
    expect(w.postForms).toHaveLength(0);
    expect(w.postJsons).toHaveLength(0);
    expect(existsSync(outPath)).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    // Determinism: running plan again at a later timestamp produces the exact same planSha256.
    const res2 = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', 'Student Alpha', '--report-input', inputPath],
      makeOverrides(w, dir, BASE_TIME + 60_000),
    );
    expect(res2.exitCode).toBe(EXIT_OK);
    const json2 = JSON.parse(res2.stdout);
    expect(json2.data.planSha256).toBe(json1.data.planSha256);
    expect(w.postForms).toHaveLength(0);
    expect(w.postJsons).toHaveLength(0);

    // Zero PII in CLI output or saved plan file (no student name, parent phone, or cookie/password).
    const planFileText = readFileSync(outPath, 'utf8');
    for (const text of [res1.stdout, res2.stdout, planFileText]) {
      expect(text).not.toContain('Student Alpha');
      expect(text).not.toContain('000-0000-0000');
      expect(text).not.toContain('syn-pw');
      expect(text).not.toContain('syn-cookie-val');
    }
  });

  test('plan refuses report_field_needs_teacher when unverified fields are not supplied via --report-input', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const outPath = join(dir, 'should-not-exist.json');

    const noInput = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--out', outPath],
      makeOverrides(w, dir),
    );
    expect(noInput.exitCode).toBe(EXIT_REFUSED);
    const noInputJson = JSON.parse(noInput.stdout);
    expect(noInputJson.causeClass).toBe('invalid_input');
    expect(noInputJson.reasonCode).toBe('report_field_needs_teacher');
    for (const f of UNVERIFIED_DAILY_REPORT_FIELDS) {
      expect(noInputJson.checked).toContain(f);
    }
    expect(existsSync(outPath)).toBe(false);
    expect(w.postForms).toHaveLength(0);

    // Partial --report-input missing only total_eval still refuses report_field_needs_teacher naming total_eval.
    const partial = { ...unverifiedReportFields() };
    delete (partial as Record<string, unknown>).total_eval;
    const partialPath = writeReportInput(dir, partial, 'partial.json');
    const partialRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', partialPath],
      makeOverrides(w, dir),
    );
    expect(partialRes.exitCode).toBe(EXIT_REFUSED);
    const partialJson = JSON.parse(partialRes.stdout);
    expect(partialJson.reasonCode).toBe('report_field_needs_teacher');
    expect(partialJson.checked).toContain('total_eval');
    expect(partialJson.checked).not.toContain('clg_name_out');
  });

  test('plan refuses study_report_already_created, no_record_on_date, dailyrecord_not_saved, report_control_missing, report_target_drift, and report_target_ambiguous', async () => {
    const dir = makeTempDir();
    const inputPath = writeReportInput(dir, unverifiedReportFields());

    // Already created
    const wCreated = makeWorld();
    wCreated.rows[0]!.reportSeq = '6601';
    const createdRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
      makeOverrides(wCreated, dir),
    );
    expect(createdRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(createdRes.stdout).reasonCode).toBe('study_report_already_created');
    expect(wCreated.postForms).toHaveLength(0);

    // No record on date
    const wEmpty = makeWorld({ rows: [] });
    const emptyRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
      makeOverrides(wEmpty, dir),
    );
    expect(emptyRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(emptyRes.stdout).reasonCode).toBe('no_record_on_date');

    // Blank/unsaved DailyRecord (progress blank, attendance blank)
    const wBlank = makeWorld();
    wBlank.rows[0]!.attendance = '';
    wBlank.rows[0]!.progress = '   ';
    const blankRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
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
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
      makeOverrides(wNoCtrl, dir),
    );
    expect(noCtrlRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(noCtrlRes.stdout).reasonCode).toBe('report_control_missing');

    // Drifted report control (names another student)
    const wDrift = makeWorld();
    wDrift.rows[0]!.reportControlStudentKey = '77009';
    const driftRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
      makeOverrides(wDrift, dir),
    );
    expect(driftRes.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(driftRes.stdout).reasonCode).toBe('report_target_drift');

    // Ambiguous multiple rows for same student on same date
    const wMulti = makeWorld();
    wMulti.rows.push({ ...wMulti.rows[0]!, recordKey: '5502', membershipKey: '3102' });
    const multiRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath],
      makeOverrides(wMulti, dir),
    );
    expect(multiRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(multiRes.stdout).reasonCode).toBe('report_target_ambiguous');

    // Mismatched identity key in --report-input
    const wMismatch = makeWorld();
    const badInputPath = writeReportInput(dir, { ...unverifiedReportFields(), report_seq: '6601' }, 'bad-seq.json');
    const badSeqRes = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', badInputPath],
      makeOverrides(wMismatch, dir),
    );
    expect(badSeqRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badSeqRes.stdout).reasonCode).toBe('daily_report_form_invalid');
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R13
describe('dailyrecord_alimtalk_r13_studyreport_save_approval_and_drift_gates', () => {
  test('save refuses missing approval, wrong approval, tampered plan, and expired plan with 0 HTTP requests', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const inputPath = writeReportInput(dir, unverifiedReportFields());
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath, '--out', planPath],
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

    // 3. Tampered plan payload -> approval_plan_mismatch, 0 HTTP
    const tamperedPath = join(dir, 'tampered.json');
    const rawPlan = JSON.parse(readFileSync(planPath, 'utf8'));
    rawPlan.form.total_eval = 'Tampered after approval';
    writeFileSync(tamperedPath, JSON.stringify(rawPlan));
    const tampered = await runCli(
      ['studyreport', 'save', '--plan', tamperedPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + 1000),
    );
    expect(tampered.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(tampered.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);

    // 4. Expired plan (>15m) -> approval_expired, 0 HTTP
    const expired = await runCli(
      ['studyreport', 'save', '--plan', planPath, '--approve', planSha],
      makeOverrides(w, dir, BASE_TIME + STUDYREPORT_PLAN_TTL_MS + 1000),
    );
    expect(expired.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(expired.stdout).reasonCode).toBe('approval_expired');
    expect(w.lmsReads.length).toBe(readsAfterPlan);
    expect(w.postForms).toHaveLength(0);
  });

  test('save re-reads DailyRecord and refuses report_target_drift or study_report_already_created with 0 write POSTs', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const inputPath = writeReportInput(dir, unverifiedReportFields());
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath, '--out', planPath],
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
  test('approved save sends exactly one SetDailyReportData POST, confirms DailyReportView and live DailyRecord readback, sends 0 Alimtalks, prints next alimtalk plan command, and emits zero PII', async () => {
    const dir = makeTempDir();
    const w = makeWorld();
    const inputPath = writeReportInput(dir, unverifiedReportFields());
    const planPath = join(dir, 'sr-plan.json');

    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath, '--out', planPath],
      makeOverrides(w, dir, BASE_TIME),
    );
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
    const inputPath = writeReportInput(dir, unverifiedReportFields());
    const planPath = join(dir, 'sr-plan.json');
    const planned = await runCli(
      ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', inputPath, '--out', planPath],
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
  test('help text documents studyreport plan and save without _review boilerplate', async () => {
    const general = await runCli(['--help']);
    expect(general.exitCode).toBe(EXIT_OK);
    expect(general.stdout).toContain('studyreport plan');
    expect(general.stdout).toContain('studyreport save');
    expect(general.stdout).toContain('study_report_already_created');
    expect(general.stdout).toContain('report_field_needs_teacher');

    const planHelp = await runCli(['studyreport', 'plan', '--help']);
    expect(planHelp.exitCode).toBe(EXIT_OK);
    expect(planHelp.stdout).toContain('--report-input');
    expect(planHelp.stdout).toContain('--out');

    const saveHelp = await runCli(['studyreport', 'save', '--help']);
    expect(saveHelp.exitCode).toBe(EXIT_OK);
    expect(saveHelp.stdout).toContain('--plan');
    expect(saveHelp.stdout).toContain('--approve');
  });

  test('root delegates studyreport plan/save to uid 10000 worker and resolves path flags', () => {
    expect(shouldDelegateToWorker(['studyreport', 'plan', '--date', DATE, '--student', '77001'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', 'save', '--plan', '/var/lib/academy-read/edu-ops/files/p.json'], 0)).toBe(true);
    expect(shouldDelegateToWorker(['studyreport', '--help'], 0)).toBe(false);

    expect(
      prepareWorkerArgs(
        ['studyreport', 'plan', '--date', DATE, '--student', '77001', '--report-input', 'in.json', '--out', 'out.json'],
        '/var/lib/academy-read/edu-ops/files',
      ),
    ).toEqual([
      'studyreport',
      'plan',
      '--date',
      DATE,
      '--student',
      '77001',
      '--report-input',
      '/var/lib/academy-read/edu-ops/files/in.json',
      '--out',
      '/var/lib/academy-read/edu-ops/files/out.json',
    ]);

    expect(() =>
      prepareWorkerArgs(['studyreport', 'save', '--plan', '/root/sr.json', '--approve', 'a'.repeat(64)], '/tmp'),
    ).toThrow('worker_path_inaccessible');
  });
});
