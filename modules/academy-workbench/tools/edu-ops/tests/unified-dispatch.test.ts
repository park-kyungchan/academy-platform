import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DailyReportAlimtalkTransport,
  HttpResponseLike,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import {
  FA_FORM_MEMBERS,
  examPageSha256,
} from '../../../../../apps/academy/dc-gang-a/src/lms/examPaperWrite.ts';
import type {
  CandidateExamItem,
  MonthlyExamAssignTransport,
  MonthlyExamSaveTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/monthlyExamCuration.ts';
import { PdfRouterError, type PdfRouter } from '../../edu-ops-pdf/src/index.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { loadPrincipalFromEnv } from '../src/runner.ts';
import { EDU_OPS_VERSION, EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

const BASE_TIME = Date.UTC(2031, 2, 10, 10, 0, 0);
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-wave4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Synthetic Alimtalk HTML fixtures (zero real PII) -------------------------------------------

function makeAlimtalkPageHtml(params: {
  reportDate: string;
  entries: Array<{
    report_seq: string;
    stu_pri_no: string;
    student_name: string;
    sent_alim_key: number;
    sent_is_reserve: string;
    sent_datetime: string;
  }>;
}): string {
  return `<!doctype html><html><body><script>
    var schoolKey = "88001";
    var sendUserKey = "99001";
    var reportDate = "${params.reportDate}";
    var allList = ${JSON.stringify(params.entries)};
  </script></body></html>`;
}

function makeAlimtalkListHtml(
  rows: Array<{
    alimKey: number;
    reportSeq: string;
    studentKey: string;
    studentName: string;
    reportDate: string;
    status: string;
  }>,
): string {
  const trs = rows
    .map(
      (r) =>
        `<tr data-alim-key="${r.alimKey}" data-report-seq="${r.reportSeq}" data-stu-pri-no="${r.studentKey}" data-report-date="${r.reportDate}">` +
        `<td>${r.reportDate} 18:00</td><td>${r.studentName}</td><td>StudyReport</td><td>${r.status}</td><td>Teacher</td></tr>`,
    )
    .join('\n');
  return `<!doctype html><html><body><table><thead><tr><th>Date</th><th>Student</th><th>Title</th><th>Status</th><th>Sender</th></tr></thead><tbody>${trs || '<tr><td colspan="5">조회된 데이터가 없습니다</td></tr>'}</tbody></table></body></html>`;
}

// ---- Synthetic Monthly Exam HTML fixtures (zero real PII) ---------------------------------------

function makeCreationHtml(paperNo: string): string {
  const inputs = FA_FORM_MEMBERS.filter((n) => n !== 'testgubun' && n !== 'makecollege')
    .map((n) => {
      if (n === 'p_original_testno') return `<input name="p_original_testno" value="${paperNo}" />`;
      if (n === 'objectviews') return `<input name="objectviews" value="1" />`;
      return `<input name="${n}" value="" />`;
    })
    .join('\n');
  return `<!doctype html><html><body>
    <form name="form1">
      ${inputs}
      <select name="testgubun">
        <option value="1161">월말평가</option>
        <option value="1260">월말평가(선행)</option>
        <option value="1180">단원평가</option>
      </select>
      <select name="makecollege">
        <option value="301" selected>Branch Alpha</option>
      </select>
    </form>
    <script>
      function validationTestInfo() { return true; }
      function requestSave() { return true; }
      function onSaveButtonClick() { return true; }
    </script>
  </body></html>`;
}

const SYNTHETIC_ASSIGNMENT_HTML = `<!doctype html><html><body>
  <script>
    function validate() { return true; }
    function onSave() { return true; }
    function showSaveResult() { return true; }
  </script>
</body></html>`;

const SYNTHETIC_WIRE_HASHES = {
  fa: {
    creation: examPageSha256('creation', makeCreationHtml('881234'))!,
    assignment: examPageSha256('assignment', SYNTHETIC_ASSIGNMENT_HTML)!,
  },
};

function makeCandidates(count: number, startKey = 200001): CandidateExamItem[] {
  const units = ['Unit 1 Numbers', 'Unit 2 Equations', 'Unit 3 Functions', 'Unit 4 Geometry'];
  const diffs = ['1', '2', '3', '4'];
  const out: CandidateExamItem[] = [];
  for (let i = 0; i < count; i++) {
    const type = i < Math.floor(count * 0.6) ? 'obj' : i < Math.floor(count * 0.85) ? 'sbj' : 'des';
    out.push({
      key: String(startKey + i),
      type,
      unitName: units[i % units.length]!,
      patNo: String(500 + (i % 5)),
      difficulty: diffs[i % diffs.length]!,
      sourceFields: { [`${type}_option`]: 'Y' },
    });
  }
  return out;
}

describe('edu-ops v4.0.0 Unified CLI Dispatch (Waves 1 + 2 + 3 + 4)', () => {
  test('version is 4.0.0 and --help documents alimtalk, exam, and pdf without split *_review boilerplate', async () => {
    const ver = await runCli(['--version']);
    expect(ver.exitCode).toBe(EXIT_OK);
    const verJson = JSON.parse(ver.stdout);
    expect(verJson.ok).toBe(true);
    expect(verJson.data.version).toBe('4.0.0');
    expect(EDU_OPS_VERSION).toBe('4.0.0');

    const help = await runCli(['--help']);
    expect(help.exitCode).toBe(EXIT_OK);
    expect(help.stdout).toContain('edu-ops v4.0.0');
    expect(help.stdout).toContain('alimtalk plan');
    expect(help.stdout).toContain('alimtalk send');
    expect(help.stdout).toContain('alimtalk cancel');
    expect(help.stdout).toContain('exam draft');
    expect(help.stdout).toContain('exam curate');
    expect(help.stdout).toContain('exam save');
    expect(help.stdout).toContain('exam assign');
    expect(help.stdout).toContain('pdf status');
    expect(help.stdout).toContain('pdf report');
    expect(help.stdout).toContain('pdf paper');
    expect(help.stdout).toContain('pdf vm-start | vm-stop');
    expect(help.stdout).toContain('--teacher <teacherKey>');
    expect(help.stdout).toContain('1161=현행 월말평가');
    expect(help.stdout).toContain('1260=선행 월말평가');
    expect(help.stdout).toContain('--target-count <n>');
    expect(help.stdout).toContain('--target <auto|pc|gcp>');
    expect(help.stdout).toContain('--allow-resend');
    expect(help.stdout).toContain('alimtalk_already_sent');
    expect(help.stdout).toContain('alimtalk_not_cancellable');
    expect(help.stdout).toContain('class_target_deferred');
    expect(help.stdout).toContain('pc_unreachable');
    // Zero split *_review boilerplate in unified v4 CLI help
    expect(help.stdout).not.toContain('_review');
  });

  test('alimtalk plan -> single-gate send (immediate/scheduled/batch + StudyReport) -> cancel with dedup & fail-closed validation', async () => {
    const dir = makeTempDir();
    const reportDate = '2031-03-10';
    let postFormCalls = 0;
    let postJsonCalls = 0;
    let getCalls = 0;
    let sentState = false;
    let cancelledState = false;
    let reserveMode = false;
    let deliveredMode = false;

    const fakeAlimtalkTransport: DailyReportAlimtalkTransport = {
      async requireFreshAuth() {},
      async get(path: string): Promise<HttpResponseLike> {
        getCalls++;
        if (path.includes('reqCmd=DailyReportView')) {
          return { status: 200, body: '<html><body>DailyReportView OK</body></html>' };
        }
        if (path.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) {
          return {
            status: 200,
            body: makeAlimtalkPageHtml({
              reportDate,
              entries: [
                {
                  report_seq: '501',
                  stu_pri_no: '77001',
                  student_name: 'Student One',
                  sent_alim_key: sentState ? 9001 : 0,
                  sent_is_reserve: reserveMode ? 'Y' : 'N',
                  sent_datetime: sentState ? '2031-03-10 21:00' : '',
                },
                {
                  report_seq: '502',
                  stu_pri_no: '77002',
                  student_name: 'Student Two',
                  sent_alim_key: sentState ? 9002 : 0,
                  sent_is_reserve: reserveMode ? 'Y' : 'N',
                  sent_datetime: sentState ? '2031-03-10 21:00' : '',
                },
              ],
            }),
          };
        }
        if (path.includes('p_process=AlimtalkList')) {
          const rows = sentState
            ? [
                {
                  alimKey: 9001,
                  reportSeq: '501',
                  studentKey: '77001',
                  studentName: 'Student One',
                  reportDate,
                  status: cancelledState ? '예약취소' : deliveredMode ? '발송완료' : reserveMode ? '예약발송' : '발송완료',
                },
                {
                  alimKey: 9002,
                  reportSeq: '502',
                  studentKey: '77002',
                  studentName: 'Student Two',
                  reportDate,
                  status: cancelledState ? '예약취소' : deliveredMode ? '발송완료' : reserveMode ? '예약발송' : '발송완료',
                },
              ]
            : [];
          return { status: 200, body: makeAlimtalkListHtml(rows) };
        }
        return { status: 404, body: 'not found' };
      },
      async postForm(_path: string, _body: string): Promise<HttpResponseLike> {
        postFormCalls++;
        return { status: 200, body: JSON.stringify({ result: 'OK', report_seq: '501' }) };
      },
      async postJson(path: string, body: string): Promise<HttpResponseLike> {
        postJsonCalls++;
        if (path.includes('p_process=sendMultiStudyReport')) {
          const parsed = JSON.parse(body) as { reserveDateTime: string };
          sentState = true;
          reserveMode = parsed.reserveDateTime !== '';
          return { status: 200, body: JSON.stringify({ result: 'OK' }) };
        }
        if (path.includes('p_process=cancelAlimtalk')) {
          cancelledState = true;
          return { status: 200, body: JSON.stringify({ result: 'OK' }) };
        }
        return { status: 400, body: JSON.stringify({ result: 'FAIL' }) };
      },
    };

    const overrides: CliRuntimeOverrides = {
      alimtalkLedgerFence: { beginDispatch: async () => {} },
      alimtalkTransport: fakeAlimtalkTransport,
      now: () => BASE_TIME,
    };

    // 1. Dry-run plan for scheduled batch (2 targets) + StudyReport form validation -> 0 writes!
    const reportFormPath = join(dir, 'report-form.json');
    writeFileSync(
      reportFormPath,
      JSON.stringify({
        tutor_pri_no: '99001',
        the_date: reportDate,
        report_seq: '501',
        stu_pri_no: '77001',
        record_seq: '3001',
        cm_seq: '4001',
        clg_name_out: 'Synthetic Academy',
        progress_class: '- Textbook A Unit 1 completed',
        homework_rate: 'A+',
        daily_test: '90',
        today_homework: '- Textbook A Unit 2 p.10-12',
        word_delivere: 'Keep up the good work.',
        total_eval: 'Solid session.',
      }),
    );
    const planPath = join(dir, 'alimtalk-plan.json');
    const planRes = await runCli(
      [
        'alimtalk',
        'plan',
        '--date',
        reportDate,
        '--targets',
        '501,502',
        '--reserve',
        '2031-03-10 21:00',
        '--report-input',
        reportFormPath,
        '--out',
        planPath,
      ],
      overrides,
    );
    expect(planRes.exitCode).toBe(EXIT_OK);
    const planJson = JSON.parse(planRes.stdout);
    expect(planJson.ok).toBe(true);
    expect(planJson.command).toBe('alimtalk plan');
    expect(planJson.data.mode).toBe('scheduled');
    expect(planJson.data.targetCount).toBe(2);
    expect(planJson.data.writesAttempted).toBe(0);
    expect(planJson.data.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(planJson.data.studyReportValidated.reportSeq).toBe('501');
    expect(postFormCalls).toBe(0);
    expect(postJsonCalls).toBe(0);
    expect(existsSync(planPath)).toBe(true);

    const planSha256 = planJson.data.planSha256 as string;

    // 2. Fail-closed: `alimtalk send` WITHOUT --approve refuses user_approval_required with 0 HTTP calls!
    const getsBefore = getCalls;
    const noApprove = await runCli(['alimtalk', 'send', '--plan', planPath], overrides);
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    const noApproveJson = JSON.parse(noApprove.stdout);
    expect(noApproveJson.reasonCode).toBe('user_approval_required');
    expect(noApproveJson.causeClass).toBe('permission_block');
    expect(getCalls).toBe(getsBefore);
    expect(postJsonCalls).toBe(0);

    // 3. Fail-closed: mismatched --approve refuses approval_plan_mismatch with 0 HTTP calls!
    const badApprove = await runCli(
      ['alimtalk', 'send', '--plan', planPath, '--approve', '0'.repeat(64)],
      overrides,
    );
    expect(badApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badApprove.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(getCalls).toBe(getsBefore);
    expect(postJsonCalls).toBe(0);

    // 4. Single-gate approved send: saves StudyReport (SetDailyReportData + DailyReportView) + sends scheduled batch!
    const sendRes = await runCli(
      [
        'alimtalk',
        'send',
        '--plan',
        planPath,
        '--report-input',
        reportFormPath,
        '--approve',
        planSha256,
      ],
      overrides,
    );
    expect(sendRes.exitCode).toBe(EXIT_OK);
    const sendJson = JSON.parse(sendRes.stdout);
    expect(sendJson.ok).toBe(true);
    expect(sendJson.data.studyReport.status).toBe('saved');
    expect(sendJson.data.studyReport.viewVerified).toBe(true);
    expect(sendJson.data.dispatch.status).toBe('scheduled_confirmed');
    expect(sendJson.data.dispatch.sentAlimKeys).toEqual([9001, 9002]);
    expect(sendJson.data.dispatch.automaticRetryAllowed).toBe(false);
    expect(postFormCalls).toBe(1);
    expect(postJsonCalls).toBe(1);

    // 5. Duplicate protection: re-planning same targets refuses alimtalk_already_sent with 0 writes!
    const dupPlan = await runCli(
      ['alimtalk', 'plan', '--date', reportDate, '--targets', '501,502'],
      overrides,
    );
    expect(dupPlan.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(dupPlan.stdout).reasonCode).toBe('alimtalk_already_sent');
    expect(postJsonCalls).toBe(1);

    // 6. Cancel scheduled Alimtalk: dry-run -> single-gate --approve -> cancelled_confirmed!
    const cancelDry = await runCli(
      ['alimtalk', 'cancel', '--alim-key', '9001', '--dry-run'],
      overrides,
    );
    expect(cancelDry.exitCode).toBe(EXIT_OK);
    const cancelPlanSha = JSON.parse(cancelDry.stdout).data.planSha256 as string;
    expect(cancelPlanSha).toMatch(/^[a-f0-9]{64}$/);

    const cancelLive = await runCli(
      ['alimtalk', 'cancel', '--alim-key', '9001', '--approve', cancelPlanSha],
      overrides,
    );
    expect(cancelLive.exitCode).toBe(EXIT_OK);
    const cancelJson = JSON.parse(cancelLive.stdout);
    expect(cancelJson.data.cancel.status).toBe('cancelled_confirmed');
    expect(cancelJson.data.cancel.readbackVerified).toBe(true);
    expect(postJsonCalls).toBe(2);

    // 7. Delivered Alimtalk is NOT cancellable -> refuses alimtalk_not_cancellable with 0 POSTs!
    cancelledState = false;
    deliveredMode = true;
    const cancelDelivered = await runCli(
      ['alimtalk', 'cancel', '--alim-key', '9001', '--approve', cancelPlanSha],
      overrides,
    );
    expect(cancelDelivered.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(cancelDelivered.stdout).reasonCode).toBe('alimtalk_not_cancellable');
    expect(postJsonCalls).toBe(2);
  });

  test('exam draft -> curate -> decoupled save (Steps A+B only) -> decoupled assign (Step C only)', async () => {
    const dir = makeTempDir();
    const candidatesPath = join(dir, 'candidates.json');
    const draftPath = join(dir, 'monthly-draft.json');
    const savePlanPath = join(dir, 'save-plan.json');
    const targetsPath = join(dir, 'targets.json');
    const assignPlanPath = join(dir, 'assign-plan.json');

    const candidates = makeCandidates(8, 300001);
    writeFileSync(
      candidatesPath,
      JSON.stringify({
        candidates,
        wrongHistory: [{ itemKey: '300008', wrongCount: 3, lastWrongDate: '2031-03-01', tags: ['repeat_wrong'] }],
      }),
    );

    // 1. Fail-closed invalid testgubun & public scope
    const badGubun = await runCli([
      'exam',
      'draft',
      '--test-name',
      'March Monthly Exam',
      '--test-gubun',
      '9999',
      '--candidates',
      candidatesPath,
    ]);
    expect(badGubun.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badGubun.stdout).reasonCode).toBe('invalid_test_gubun');

    const publicScope = await runCli([
      'exam',
      'draft',
      '--test-name',
      'March Monthly Exam',
      '--test-gubun',
      '1161',
      '--private-chk',
      '0',
      '--candidates',
      candidatesPath,
    ]);
    expect(publicScope.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(publicScope.stdout).reasonCode).toBe('public_scope_forbidden');

    // 2. Draft blueprint (fa testgubun=1161, 0 writes, preview URLs attached)
    const draftRes = await runCli([
      'exam',
      'draft',
      '--test-name',
      'March Monthly Exam',
      '--test-gubun',
      '1161',
      '--target-count',
      '5',
      '--candidates',
      candidatesPath,
      '--out',
      draftPath,
    ]);
    expect(draftRes.exitCode).toBe(EXIT_OK);
    const draftJson = JSON.parse(draftRes.stdout);
    expect(draftJson.data.blueprint.family).toBe('fa');
    expect(draftJson.data.blueprint.testgubunNo).toBe(1161);
    expect(draftJson.data.blueprint.items).toHaveLength(5);
    expect(draftJson.data.blueprint.items[0].previewUrls[0].url).toContain('storage.studyq.net');
    expect(draftJson.data.blueprint.balance.pointsEqual100).toBe(true);
    expect(existsSync(draftPath)).toBe(true);

    // 3. Curate blueprint: remove one item, rebalance points to 100 across remaining 4 items (in-place, 0 writes)
    const savedBp = JSON.parse(readFileSync(draftPath, 'utf8'));
    const removedKey = savedBp.items[4].key as string;
    const remainingKeys = savedBp.items.slice(0, 4).map((i: { key: string }) => i.key) as string[];
    const curateRes = await runCli([
      'exam',
      'curate',
      '--draft',
      draftPath,
      '--remove',
      removedKey,
      '--set-points',
      `${remainingKeys[0]}=25`,
      '--set-points',
      `${remainingKeys[1]}=25`,
      '--set-points',
      `${remainingKeys[2]}=25`,
      '--set-points',
      `${remainingKeys[3]}=25`,
      '--reorder-omr',
      '--in-place',
    ]);
    expect(curateRes.exitCode).toBe(EXIT_OK);
    const curateJson = JSON.parse(curateRes.stdout);
    expect(curateJson.data.blueprint.items).toHaveLength(4);
    expect(curateJson.data.blueprint.balance.totalPoints).toBe(100);
    expect(curateJson.data.blueprint.balance.omrOrderValid).toBe(true);

    // 4. Decoupled Save (Steps A+B ONLY)
    let saveCalls: string[] = [];
    const fakeSaveTransport: MonthlyExamSaveTransport = {
      async requireFreshAuth() {},
      async readRoute(path: string) {
        saveCalls.push(`READ:${path}`);
        if (path.includes('CheckMunhang')) return '<root><count>4</count></root>';
        if (path.includes('AutoModify')) {
          return '<form name="form1"><input name="p_original_testno" value="881234" /><input name="testname" value="March Monthly Exam" /></form>';
        }
        return '';
      },
      async readPaperExamList() {
        return remainingKeys.map((k) => ({ outerLectureKey: Number(k), selType: 'obj' }));
      },
      async writeGet(path: string) {
        saveCalls.push(`WGET:${path}`);
        if (path.includes('p_process=Auto')) return makeCreationHtml('881234');
        if (path.includes('reqCmd=SaveMunhang')) {
          return '<root><result>result_ok</result><start_bunit_no>1</start_bunit_no><start_munit_no>1</start_munit_no><end_bunit_no>2</end_bunit_no><end_munit_no>2</end_munit_no><total_cnt>4</total_cnt><total_object>3</total_object><total_subject>1</total_subject><total_descript>0</total_descript><book_no>701</book_no><subject_no>2</subject_no><grade_no>8</grade_no></root>';
        }
        return '';
      },
      async writeMultipart(path: string) {
        saveCalls.push(`WPOST:${path}`);
        return '<script>alert("UPLOAD_OK");</script>';
      },
    };

    const examOverrides: CliRuntimeOverrides = {
      examSaveTransport: fakeSaveTransport,
      expectedExamWireHashes: SYNTHETIC_WIRE_HASHES,
      now: () => BASE_TIME,
    };

    // Dry-run save -> 0 HTTP calls!
    const saveDry = await runCli(
      ['exam', 'save', '--draft', draftPath, '--dry-run', '--plan-out', savePlanPath],
      examOverrides,
    );
    expect(saveDry.exitCode).toBe(EXIT_OK);
    const savePlanSha = JSON.parse(saveDry.stdout).data.planSha256 as string;
    expect(savePlanSha).toMatch(/^[a-f0-9]{64}$/);
    expect(saveCalls).toHaveLength(0);

    // Live save WITHOUT --approve -> refuses user_approval_required with 0 HTTP calls!
    const saveNoApprove = await runCli(['exam', 'save', '--draft', draftPath], examOverrides);
    expect(saveNoApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(saveNoApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(saveCalls).toHaveLength(0);

    // Live save WITH --approve -> Steps A+B ONLY, returns paperNo, 0 TestHangServlet calls!
    const saveLive = await runCli(
      ['exam', 'save', '--draft', draftPath, '--plan', savePlanPath, '--approve', savePlanSha],
      examOverrides,
    );
    expect(saveLive.exitCode).toBe(EXIT_OK);
    const saveLiveJson = JSON.parse(saveLive.stdout);
    expect(saveLiveJson.data.result.status).toBe('saved_unassigned');
    expect(saveLiveJson.data.result.paperNo).toBe('881234');
    expect(saveLiveJson.data.result.assigned).toBe(false);
    expect(saveLiveJson.data.result.testHangCalls).toBe(0);
    expect(saveCalls.some((c) => c.includes('TestHangServlet'))).toBe(false);

    // 5. Decoupled Assign (Step C ONLY) — refuses class/public targets with 0 HTTP calls!
    const badClassTarget = await runCli(
      [
        'exam',
        'assign',
        '--paper-no',
        '881234',
        '--draft',
        draftPath,
        '--target-json',
        JSON.stringify({ studentName: 'Class A', studentKey: '77001', gradeNo: '8', clsNo: '1', iden: 2 }),
        '--start',
        '2031-03-10T15:00',
        '--end',
        '2031-03-11T23:00',
        '--minutes',
        '50',
        '--dry-run',
      ],
      examOverrides,
    );
    expect(badClassTarget.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badClassTarget.stdout).reasonCode).toBe('class_target_deferred');

    const badPublicTarget = await runCli(
      [
        'exam',
        'assign',
        '--paper-no',
        '881234',
        '--draft',
        draftPath,
        '--target-json',
        JSON.stringify({ studentName: 'Grade Wide', studentKey: '77001', gradeNo: '8', clsNo: '1', iden: 3 }),
        '--start',
        '2031-03-10T15:00',
        '--end',
        '2031-03-11T23:00',
        '--minutes',
        '50',
        '--dry-run',
      ],
      examOverrides,
    );
    expect(badPublicTarget.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badPublicTarget.stdout).reasonCode).toBe('public_scope_forbidden');

    // Valid student-only target (iden=1)
    writeFileSync(
      targetsPath,
      JSON.stringify([{ studentName: 'Synthetic Learner', studentKey: '77001', gradeNo: '8', clsNo: '1', iden: 1 }]),
    );
    let assignCalls: string[] = [];
    let assignedFlag = false;
    const fakeAssignTransport: MonthlyExamAssignTransport = {
      async requireFreshAuth() {},
      async readHangRoute(path: string) {
        assignCalls.push(`READ:${path}`);
        if (path.includes('p_process=Main')) return SYNTHETIC_ASSIGNMENT_HTML;
        if (path.includes('reqCmd=Validate')) {
          return assignedFlag
            ? '<root><result>Synthetic Learner</result></root>'
            : '<root><result>success</result></root>';
        }
        return '';
      },
      async writeHangGet(path: string) {
        assignCalls.push(`WRITE:${path}`);
        assignedFlag = true;
        return '<root><result>success</result></root>';
      },
    };

    const assignOverrides: CliRuntimeOverrides = {
      ...examOverrides,
      examAssignTransport: fakeAssignTransport,
    };

    const assignDry = await runCli(
      [
        'exam',
        'assign',
        '--paper-no',
        '881234',
        '--draft',
        draftPath,
        '--targets',
        targetsPath,
        '--start',
        '2031-03-10T15:00',
        '--end',
        '2031-03-11T23:00',
        '--minutes',
        '50',
        '--dry-run',
        '--plan-out',
        assignPlanPath,
      ],
      assignOverrides,
    );
    expect(assignDry.exitCode).toBe(EXIT_OK);
    const assignPlanSha = JSON.parse(assignDry.stdout).data.planSha256 as string;
    expect(assignCalls).toHaveLength(0);

    const assignLive = await runCli(
      ['exam', 'assign', '--plan', assignPlanPath, '--approve', assignPlanSha],
      assignOverrides,
    );
    expect(assignLive.exitCode).toBe(EXIT_OK);
    const assignLiveJson = JSON.parse(assignLive.stdout);
    expect(assignLiveJson.data.result.status).toBe('assigned_confirmed');
    expect(assignLiveJson.data.result.paperNo).toBe('881234');
    expect(assignLiveJson.data.result.assignedStudentKeys).toEqual(['77001']);
    expect(assignLiveJson.data.result.testPageRegCalls).toBe(0);
    expect(assignCalls.some((c) => c.includes('TestPageRegServlet'))).toBe(false);
  });

  test('pdf status|report|paper|vm-start|vm-stop delegates cleanly to 2-tier router and fails closed on errors', async () => {
    const dir = makeTempDir();
    const reportInput = join(dir, 'report.json');
    const paperInput = join(dir, 'paper.json');
    writeFileSync(reportInput, JSON.stringify({ block1: { title: 'Synthetic Report' } }));
    writeFileSync(paperInput, JSON.stringify({ paperNo: '881234', rows: [] }));

    const routerCalls: string[] = [];
    const fakeRouter: PdfRouter = {
      async status(opts) {
        routerCalls.push(`status:${Boolean(opts?.checkGcp)}`);
        return {
          status: 'ok',
          preferredTier: 'pc_local',
          idleShutdownMinutes: 15,
          pc: {
            configured: true,
            target: 'packr@100.95.252.75',
            probe: { status: 'reachable', latencyMs: 12 },
          },
          gcp: {
            configured: true,
            project: 'synthetic-project',
            zone: 'asia-northeast3-a',
            instance: 'studyq-pdf-win',
            vm: {
              name: 'studyq-pdf-win',
              project: 'synthetic-project',
              zone: 'asia-northeast3-a',
              status: 'TERMINATED',
              hasPublicIp: false,
            },
          },
        };
      },
      async vmStart() {
        routerCalls.push('vm-start');
        return {
          status: 'running',
          project: 'synthetic-project',
          zone: 'asia-northeast3-a',
          instance: 'studyq-pdf-win',
          vmStatus: 'RUNNING',
          startedVm: true,
          hasPublicIp: false,
          startupMs: 34000,
        };
      },
      async vmStop() {
        routerCalls.push('vm-stop');
        return {
          status: 'terminated',
          project: 'synthetic-project',
          zone: 'asia-northeast3-a',
          instance: 'studyq-pdf-win',
          vmStatus: 'TERMINATED',
        };
      },
      async renderReport(req) {
        routerCalls.push(`report:${req.reportType}:${req.target}`);
        return {
          status: 'rendered',
          kind: 'report',
          executor: req.target === 'gcp' ? 'gcp_windows_vm' : 'pc_local',
          targetRequested: req.target ?? 'auto',
          outputPath: req.outputPath,
          sha256: 'a'.repeat(64),
          bytes: 12345,
          pages: 2,
          producer: 'Haru Free PDF Library 2.3.0',
          pcCleanup: 'done',
          escapedCharacters: 0,
          sshCallCount: 1,
          startupMs: 0,
          renderMs: 420,
          gcpVmStarted: req.target === 'gcp',
          lmsFlockSeconds: 0,
        };
      },
      async renderPaper(req) {
        routerCalls.push(`paper:${req.principal.schoolKey}:${req.principal.teacherKey}:${req.target}`);
        if (req.noFallbackOnBusy) {
          throw new PdfRouterError('pc_busy', { executor: 'pc_local' });
        }
        return {
          status: 'rendered',
          kind: 'paper',
          executor: 'gcp_windows_vm',
          targetRequested: req.target ?? 'auto',
          outputPath: req.outputPath,
          sha256: 'b'.repeat(64),
          bytes: 23456,
          pages: 4,
          producer: 'Haru Free PDF Library 2.3.0',
          pcCleanup: 'done',
          escapedCharacters: 0,
          sshCallCount: 1,
          startupMs: 35000,
          renderMs: 800,
          gcpVmStarted: true,
          idleShutdownMinutes: 15,
          lmsFlockSeconds: 0,
        };
      },
    };

    // Note: intentionally pass a non-existent unwritable-like path as storeDir to prove `pdf` NEVER opens SQLite!
    const pdfOverrides: CliRuntimeOverrides = {
      storeDir: '/nonexistent-store-dir-must-not-be-touched',
      pdfDeps: { router: fakeRouter },
    };

    const st = await runCli(['pdf', 'status', '--check-gcp'], pdfOverrides);
    expect(st.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(st.stdout).data.pc.probe.status).toBe('reachable');

    const rep = await runCli(
      [
        'pdf',
        'report',
        '--report-type',
        'course_book',
        '--input',
        reportInput,
        '--output',
        join(dir, 'out-report.pdf'),
        '--backend',
        'auto',
      ],
      pdfOverrides,
    );
    expect(rep.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rep.stdout).data.executor).toBe('pc_local');

    const pap = await runCli(
      [
        'pdf',
        'paper',
        '--input',
        paperInput,
        '--output',
        join(dir, 'out-paper.pdf'),
        '--school-key',
        '88001',
        '--teacher-key',
        '99001',
        '--backend',
        'gcp',
      ],
      pdfOverrides,
    );
    expect(pap.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(pap.stdout).data.executor).toBe('gcp_windows_vm');
    expect(JSON.parse(pap.stdout).data.gcpVmStarted).toBe(true);

    const busy = await runCli(
      [
        'pdf',
        'paper',
        '--input',
        paperInput,
        '--output',
        join(dir, 'out-busy.pdf'),
        '--school-key',
        '88001',
        '--teacher-key',
        '99001',
        '--no-fallback-on-busy',
      ],
      pdfOverrides,
    );
    expect(busy.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(busy.stdout).reasonCode).toBe('pc_busy');

    const startRes = await runCli(['pdf', 'vm-start'], pdfOverrides);
    expect(startRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(startRes.stdout).data.vmStatus).toBe('RUNNING');

    const stopRes = await runCli(['pdf', 'vm-stop'], pdfOverrides);
    expect(stopRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(stopRes.stdout).data.vmStatus).toBe('TERMINATED');

    expect(routerCalls).toEqual([
      'status:true',
      'report:course_book:auto',
      'paper:88001:99001:gcp',
      'paper:88001:99001:auto',
      'vm-start',
      'vm-stop',
    ]);
  });

  test('pdf report failures keep the router detail: executor, pcCleanup, pcDiagnostic and evidenceLocator (TASK-3)', async () => {
    const dir = makeTempDir();
    const reportInput = join(dir, 'report.json');
    writeFileSync(reportInput, JSON.stringify({ block1: [{ '1': 'Synthetic Report' }] }));
    const failing = (err: PdfRouterError): PdfRouter =>
      ({ async status() { throw Error('not_called'); }, async renderReport() { throw err; }, async renderPaper() { throw Error('not_called'); },
        async vmStart() { throw Error('not_called'); }, async vmStop() { throw Error('not_called'); } }) as unknown as PdfRouter;
    const diag = { detailCode: 'pc_result_not_ok' as const, resultStatus: 'absent', pdfListCount: null, pdfTypes: [] as string[] };
    const run = (err: PdfRouterError, out: string) =>
      runCli(['pdf', 'report', '--report-type', 'course_book', '--input', reportInput, '--output', join(dir, out)],
        { storeDir: '/nonexistent-store-dir-must-not-be-touched', pdfDeps: { router: failing(err) } });
    const res = await run(new PdfRouterError('pc_executor_failed', { executor: 'pc_local', pcCleanup: 'done', pcDiagnostic: diag }), 'a.pdf');
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, reasonCode: 'pc_executor_failed', executor: 'pc_local', pcCleanup: 'done',
      pcDiagnostic: diag, evidenceLocator: 'edu-ops-pdf/src/transport.ts:render' });
    const drift = await run(new PdfRouterError('pc_output_invalid', { executor: 'pc_local', pcCleanup: 'done',
      pcDiagnostic: { detailCode: 'pc_pdf_header_or_producer_invalid' }, evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes' }), 'b.pdf');
    expect(JSON.parse(drift.stdout)).toMatchObject({ causeClass: 'parser_drift', pcDiagnostic: { detailCode: 'pc_pdf_header_or_producer_invalid' },
      evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes' });
    // Only the known members, each a fixed word or a count, pass (review 270 R1 finding 1).
    const leaky = await run(new PdfRouterError('pc_executor_failed', { executor: 'pc_local', pcCleanup: 'done',
      pcDiagnostic: { detailCode: 'pc_result_not_ok', resultStatus: 'Invented free text', pdfListCount: 2, pdfTypes: ['report', 'Invented Learner 77001'], extra: 'Invented' } as unknown as typeof diag }), 'd.pdf');
    expect(JSON.parse(leaky.stdout).pcDiagnostic).toEqual({ detailCode: 'pc_result_not_ok', resultStatus: 'string', pdfListCount: 2, pdfTypes: ['report', 'string'] });
    expect(leaky.stdout).not.toContain('Invented');
    const fa = await run(new PdfRouterError('formative_source_incomplete', { evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:formativeInputGaps' }), 'c.pdf');
    expect(fa.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(fa.stdout)).toMatchObject({ causeClass: 'invalid_input', reasonCode: 'formative_source_incomplete', evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:formativeInputGaps' });
  });

  test('fail-closed validation on unknown subcommands and unknown flags across alimtalk, exam, and pdf', async () => {
    for (const argv of [
      ['alimtalk', 'bogus'],
      ['exam', 'bogus'],
      ['pdf', 'bogus'],
      ['alimtalk', 'plan', '--unknown-flag'],
      ['exam', 'draft', '--unknown-flag'],
      ['pdf', 'status', '--unknown-flag'],
    ]) {
      const res = await runCli(argv);
      expect(res.exitCode).toBe(EXIT_REFUSED);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(false);
      expect(['unknown_subcommand', 'unknown_flag']).toContain(parsed.reasonCode);
    }
  });

  test('loadPrincipalFromEnv reads EDU_OPS_OWNER_CONFIG and keeps custom {} env isolated from host defaults', () => {
    const dir = makeTempDir();
    const ownerFile = join(dir, 'owner.json');
    writeFileSync(
      ownerFile,
      JSON.stringify({
        teacherSourceKey: '99123',
        collegeSourceKey: '88456',
        teacherLabel: 'synthetic-teacher',
      }),
      'utf8',
    );
    expect(loadPrincipalFromEnv({ EDU_OPS_OWNER_CONFIG: ownerFile })).toEqual({
      teacherKey: '99123',
      collegeKey: '88456',
      teacherLabel: 'synthetic-teacher',
    });
    // Empty custom env object stays isolated in unit tests
    expect(loadPrincipalFromEnv({})).toBeNull();
    // Explicit empty EDU_OPS_OWNER_CONFIG disables default fallback
    expect(loadPrincipalFromEnv({ EDU_OPS_OWNER_CONFIG: '' })).toBeNull();
  });

  test('P10: per-command and per-subcommand --help prints command-specific flags instead of global dump', async () => {
    const alimHelp = await runCli(['alimtalk', '--help']);
    expect(alimHelp.exitCode).toBe(EXIT_OK);
    expect(alimHelp.stdout).toContain('edu-ops alimtalk — help');
    expect(alimHelp.stdout).toContain('list [<student>]');
    expect(alimHelp.stdout).not.toContain('Core & Cache Commands:');

    const alimPlanHelp = await runCli(['alimtalk', 'plan', '--help']);
    expect(alimPlanHelp.exitCode).toBe(EXIT_OK);
    expect(alimPlanHelp.stdout).toContain('edu-ops alimtalk plan — help');
    expect(alimPlanHelp.stdout).toContain('--student <name|key>');
    expect(alimPlanHelp.stdout).toContain('--reserve');
    expect(alimPlanHelp.stdout).toContain('--allow-resend');
    expect(alimPlanHelp.stdout).not.toContain('exam draft');

    const examAssignHelp = await runCli(['exam', 'assign', '--help']);
    expect(examAssignHelp.exitCode).toBe(EXIT_OK);
    expect(examAssignHelp.stdout).toContain('edu-ops exam assign — help');
    expect(examAssignHelp.stdout).toContain('--paper-no / --test-no');
    expect(examAssignHelp.stdout).toContain('--target-json');
    expect(examAssignHelp.stdout).not.toContain('alimtalk cancel');

    const pdfPaperHelp = await runCli(['help', 'pdf', 'paper']);
    expect(pdfPaperHelp.exitCode).toBe(EXIT_OK);
    expect(pdfPaperHelp.stdout).toContain('edu-ops pdf paper — help');
    expect(pdfPaperHelp.stdout).toContain('--school-key');
    expect(pdfPaperHelp.stdout).toContain('--teacher-key');
  });

  test('alimtalk plan detects stale session (302 / 500 NPE / errform) and re-authenticates once in read mode', async () => {
    const dir = makeTempDir();
    const sessionPath = join(dir, 'lms-session.json');
    const reportDate = '2031-03-10';
    let loginCount = 0;
    let alimtalkHits = 0;

    // Seed an active cached session that the server has already expired.
    const nowIso = new Date(BASE_TIME).toISOString();
    const { createHash } = await import('node:crypto');
    const { OwnerSessionCache } = await import('../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts');
    const { runAlimtalkPlan } = await import('../src/alimtalk.ts');
    const principalHash = createHash('sha256').update('99001:88001', 'utf8').digest('hex');
    writeFileSync(
      sessionPath,
      JSON.stringify({
        schemaVersion: 'academy.owner-session/1',
        origin: 'https://dc.gang-a.kr',
        principalHash,
        jsessionId: 'EXPIRED_COOKIE_1',
        issuedAt: nowIso,
        lastUsedAt: nowIso,
        ttlMs: 20 * 60 * 1000,
      }) + '\n',
      { mode: 0o600 },
    );

    const loginHtml =
      '<form id="loginForm" name="loginForm" method="post">' +
      '<input name="p_process"><input name="p_prino"><input name="p_groupno">' +
      '<input name="userpwd"><input name="userid"><input name="cf_pc"><input name="cf_user">' +
      '<input name="autoLoginCheck"><input name="autoLoginKey"></form>' +
      '<script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
    const principalHtml =
      '<a href="/logout">Synthetic Teacher- [로그아웃]</a>' +
      '<form name="userForm"><input name="pri_no" value="99001"></form>' +
      '<form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';

    const out = await runAlimtalkPlan(
      {
        principal: { teacherKey: '99001', collegeKey: '88001', teacherLabel: 'Synthetic Teacher' },
        credential: () => ({ username: 'syn-user', password: ['syn', 'pw'].join('-') }),
        sessionCache: new OwnerSessionCache({ sessionPath, now: () => BASE_TIME + 5000 }),
        now: () => BASE_TIME + 5000,
        transport: async (url, init) => {
          const parsed = new URL(url);
          const headers = new Headers(init.headers);
          const cookie = headers.get('Cookie') ?? '';
          if (parsed.pathname === '/c_login.jsp' || parsed.pathname === '/') {
            return new Response(loginHtml, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'JSESSIONID=FRESH_COOKIE_2; Path=/' },
            });
          }
          if (parsed.pathname === '/servlet/controller.login.LoginServlet') {
            loginCount++;
            return new Response(principalHtml, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'JSESSIONID=FRESH_COOKIE_2; Path=/' },
            });
          }
          if (
            parsed.pathname === '/common/main.jsp' ||
            parsed.pathname.includes('MainFrame') ||
            parsed.pathname === '/servlet/controller.coursemanage.CourseManageServlet'
          ) {
            return new Response(principalHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
          }
          if (parsed.pathname.startsWith('/alimtalk/send_studyreport_alimtalk.jsp') || parsed.pathname.includes('AlimtalkServlet')) {
            alimtalkHits++;
            if (cookie.includes('EXPIRED_COOKIE_1')) {
              return new Response(
                "<body onload='javascript:document.errform.submit()'><form name=errform action='/error/error.jsp' method=post></form></body>",
                { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
              );
            }
            if (parsed.pathname.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) {
              return new Response(
                makeAlimtalkPageHtml({
                  reportDate,
                  entries: [{ report_seq: '501', stu_pri_no: '77001', student_name: 'Student One', sent_alim_key: 0, sent_is_reserve: 'N', sent_datetime: '' }],
                }),
                { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
              );
            }
            return new Response(makeAlimtalkListHtml([]), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
          }
          return new Response('not found', { status: 404 });
        },
      },
      { reportDate, targetReportSeqs: ['501'] },
    );
    expect(loginCount).toBe(1);
    expect(alimtalkHits).toBeGreaterThanOrEqual(3);
    expect(out.planSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('uncertain alimtalk send and exam save exit non-zero (EXIT_UNAVAILABLE) with ok:false and preserved data', async () => {
    const dir = makeTempDir();
    const reportDate = '2031-03-10';
    const planPath = join(dir, 'uncertain-plan.json');
    const baseTransport: DailyReportAlimtalkTransport = {
      async requireFreshAuth() {},
      async get(path: string): Promise<HttpResponseLike> {
        if (path.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) {
          return {
            status: 200,
            body: makeAlimtalkPageHtml({
              reportDate,
              entries: [{ report_seq: '501', stu_pri_no: '77001', student_name: 'Student One', sent_alim_key: 0, sent_is_reserve: 'N', sent_datetime: '' }],
            }),
          };
        }
        return { status: 200, body: makeAlimtalkListHtml([]) };
      },
      async postForm(): Promise<HttpResponseLike> {
        throw new Error('network_timeout');
      },
      async postJson(): Promise<HttpResponseLike> {
        throw new Error('network_timeout');
      },
    };
    const planned = await runCli(
      ['alimtalk', 'plan', '--date', reportDate, '--target', '501', '--out', planPath],
      { alimtalkTransport: baseTransport, now: () => BASE_TIME },
    );
    const sha = JSON.parse(planned.stdout).data.planSha256 as string;
    const sendUncertain = await runCli(
      ['alimtalk', 'send', '--plan', planPath, '--approve', sha],
      { alimtalkTransport: baseTransport, alimtalkLedgerFence: { beginDispatch: async () => {} }, now: () => BASE_TIME },
    );
    expect(sendUncertain.exitCode).toBe(EXIT_UNAVAILABLE);
    const sendJson = JSON.parse(sendUncertain.stdout);
    expect(sendJson.ok).toBe(false);
    expect(sendJson.status).toBe('unverified');
    expect(sendJson.effectStatus).toBe('uncertain');
    expect(sendJson.reasonCode).toBe('transport_uncertain');
    expect(sendJson.automaticRetryAllowed).toBe(false);
    expect(sendJson.data.dispatch.status).toBe('uncertain');
  });
});
