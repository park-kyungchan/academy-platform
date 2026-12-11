import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CISM_NARRATIVES,
  cismWeek,
} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol.ts';
import {
  AcademyReadCache,
  TIER2_FRESH_FOR_S,
  writeSpoolPartitionAtomic,
} from '../src/cache.ts';
import type {
  DailyReportAlimtalkTransport,
  HttpResponseLike,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { computeItemCardPreviews, computeItemCardUrl } from '../src/item-bank.ts';
import {
  CANONICAL_LOCK_PATH,
  LOCK_CONFLICT_EXIT_CODE,
  OWNER_UID,
  buildIsolatedLaunchPlan,
  consumeCredentialFromEnv,
  runIsolatedWorker,
} from '../src/runner.ts';
import {
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  assertNoDriveOperationalRead,
  assertNoTestpageCreateFlags,
  guardReadOnlyRequest,
} from '../src/types.ts';

// Strictly invented synthetic test identities (zero real student PII, zero real credentials).
const PRINCIPAL: AcademyPrincipal = {
  teacherLabel: 'Synthetic Teacher',
  teacherKey: '99001',
  collegeKey: '88001',
};

function syntheticCredential(): AcademyCredential {
  return {
    username: 'synthetic-teacher',
    password: ['syn', 'pw'].join('-'),
  };
}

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

const TEST_POOL_SELECTOR_HTML =
  '<html><body>' +
  '<input name="category_iden" value="1">' +
  '<input name="make_school_key" value="88001">' +
  '<input name="test_type" value="0">' +
  '<script>' +
  'var make_school_key = "88001"; var category_iden = "1"; var categ_type = "1";' +
  '$("#dbExamListGrid").jqGrid({rowNum:50,jsonReader:{root:"rows"}});' +
  'var g_examtype_filter="all"; var searchConditionDifficulty=0; var searchConditionBehAreaNo=0;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetTypeTotal&category_iden="+c+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&make_school_key="+s;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetExamList&category_iden="+c+"&make_school_key="+s+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&exam_type="+e+"&difficulty="+f+"&pat_no="+p+"&beh_no="+h;' +
  '</script></body></html>';

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  body: string;
}

function createFakeLmsTransport(options?: {
  onAssessmentQuery?: (params: URLSearchParams) => Array<Record<string, unknown>>;
  colleagueDayRecordDenied?: boolean;
  /** report_seq of the row's onDailyReport control; '0' = StudyReport not created yet. */
  dayRecordReportSeq?: string;
}) {
  const requests: RecordedRequest[] = [];
  const syntheticCookie = ['JSESSIONID', 'syn-session-cookie'].join('=') + '; Path=/';

  const transport: SourceTransport = async (url, init) => {
    const parsed = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : '';
    requests.push({ method, path: parsed.pathname, search: parsed.search, body });

    // Login handshake
    if (parsed.pathname === '/c_login.jsp' || parsed.pathname === '/') {
      return new Response(LOGIN_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': syntheticCookie },
      });
    }
    if (parsed.pathname === '/servlet/controller.login.LoginServlet') {
      return new Response(PRINCIPAL_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': syntheticCookie },
      });
    }
    if (parsed.pathname === '/common/main.jsp' || parsed.pathname.includes('MainFrame')) {
      return new Response(PRINCIPAL_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    // Test-pool / item-bank routes
    if (parsed.pathname === '/common/testpage/testpage_select_hwp.jsp') {
      return new Response(TEST_POOL_SELECTOR_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (parsed.pathname === '/servlet/controller.common.TestPageShowServlet') {
      if (parsed.searchParams.get('p_process') === 'CategoryList') {
        const cl1 = Number(parsed.searchParams.get('cl1') ?? '0');
        return Response.json([
          { key: '101', title: 'Synthetic Unit 1', cl1, cl2: 10, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
          { key: '102', title: 'Synthetic Unit 2', cl1, cl2: 11, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
        ]);
      }
    }
    if (parsed.pathname === '/servlet/controller.common.TestPageShowExServlet') {
      const proc = parsed.searchParams.get('p_process');
      if (proc === 'GetTypeTotal') {
        const framed =
          '<html><body>##START_DATA##' +
          JSON.stringify({
            result: 'OK',
            pat_list: [
              { pat_no: 23, pat_name: 'Pattern Alpha', cnt: 12 },
              { pat_no: 24, pat_name: 'Pattern Beta', cnt: 8 },
            ],
          }) +
          '##END_DATA##</body></html>';
        return new Response(framed, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (proc === 'GetExamList') {
        return Response.json({
          page: Number(parsed.searchParams.get('page') ?? '1'),
          total: 1,
          records: 2,
          rows: [
            {
              lecture_key: 1234567,
              outer_lecture_key: 'OUT-1',
              pat_no: 23,
              pat_name: 'Pattern Alpha',
              unit_name: 'Synthetic Unit 1',
              difficulty: '3',
              answer: '4',
              use_cnt: 5,
              obj_option: 'Y',
              sbj_option: 'N',
              des_option: 'D',
            },
            {
              lecture_key: 1234568,
              outer_lecture_key: 'OUT-2',
              pat_no: 23,
              pat_name: 'Pattern Alpha',
              unit_name: 'Synthetic Unit 1',
              difficulty: '5',
              answer: '2',
              use_cnt: 2,
              obj_option: 'Y',
              sbj_option: 'N',
              des_option: 'N',
            },
          ],
        });
      }
      if (proc === 'GetLectureList') {
        return Response.json({
          result: 'OK',
          rows: [
            {
              id: 1234567,
              lecture_key: 1234567,
              outer_lecture_key: 9234567,
              answer: '4',
              unit_name: 'Synthetic Unit 1',
              pat_name: 'Pattern Alpha',
              difficulty: 3,
              play_seconds: 120,
              obj_option: 'Y',
              des_option: 'D',
            },
          ],
        });
      }
    }

    // Direct JSON servlets
    const form = new URLSearchParams(body);
    const reqCmd = form.get('reqCmd') ?? parsed.searchParams.get('reqCmd');
    const pProcess = form.get('p_process') ?? parsed.searchParams.get('p_process');

    if (parsed.pathname === '/servlet/controller.first.RegAppCommandServlet') {
      if (reqCmd === 'getStudentList') {
        return Response.json({
          result: 'OK',
          student_list: [
            {
              user_key: '77001',
              user_name: 'Student Alpha',
              grade_name: 'M1',
              user_jumin: '000000-0000000',
            },
          ],
        });
      }
      if (reqCmd === 'getUserWorkBookList') {
        return Response.json({
          result: 'OK',
          workbook_list: [{ book_code: '501', book_name: 'Synthetic Math 1' }],
        });
      }
      if (reqCmd === 'getStudentExamResult') {
        const defaultRows = [
          {
            ass_no: '1001',
            test_gubun: '1161',
            p_no: '4001',
            testing_no: '6001',
            testing_name: 'Synthetic Monthly Exam 1',
            apply_date: '2026-10-10',
            score: 85,
            o_questions: 17,
            questions: 20,
            wrong_ordinals: '3, 12, 19',
          },
        ];
        const rows = options?.onAssessmentQuery ? options.onAssessmentQuery(form) : defaultRows;
        return Response.json({ result: 'OK', exam_result_list: rows });
      }
      if (reqCmd === 'appTestingList') {
        return Response.json({
          result: 'OK',
          data: {
            testing_list: [
              {
                ass_no: '1005',
                ass_name: 'DailyTest',
                p_no: '4002',
                testing_no: '6002',
                testing_name: '4-5 Daily Test',
                date: '2026-10-12',
                score: 90,
                o_questions: 9,
                questions: 10,
              },
            ],
          },
        });
      }
      if (reqCmd === 'appTestingAnswerInfo') {
        return Response.json({ result: 'OK', answers: [{ ordinal: 1, scoring: 'O' }] });
      }
      if (reqCmd === 'actExamofScoreList') {
        return Response.json({ result: 'OK', score_list: [{ ordinal: 1, point: 5 }] });
      }
    }

    if (parsed.pathname === '/servlet/controller.coursemanage.CourseDManageServlet') {
      if (reqCmd === 'GetTodayClassStudentList') {
        return Response.json({
          result: 'OK',
          total_today_student_list: [
            {
              group_name: 'Group A',
              today_class_student_list: [{ student_pri_no: '77001', user_name: 'Student Alpha' }],
            },
          ],
        });
      }
      if (reqCmd === 'GetMyCourseList') {
        return Response.json({
          result: 'OK',
          data: {
            teacher_list: [{ teacher_pri_no: '99001', teacher_name: 'Synthetic Teacher' }],
            course_list: [
              {
                course_key: '3001',
                user_course_key: '3101',
                course_name: 'Synthetic Math 1',
                book_no: '501',
                teacher_pri_no: '99001',
              },
            ],
          },
        });
      }
      if (reqCmd === 'GetStudentClassStatusList') {
        return Response.json({ result: 'OK', student_class_status_list: [{ status: 'active' }] });
      }
      if (reqCmd === 'GetMyPreStudyList') {
        return Response.json({
          result: 'OK',
          data: {
            prestudy_list: [
              {
                prestudy_key: '81001',
                analysis_key: '91001',
                status: 'completed',
                encoding_result: 'EXPIRED',
                score: 88,
                reg_date: '2026-10-15',
                file_path: '/internal/video/secret.mp4',
              },
            ],
          },
        });
      }
      if (reqCmd === 'GetUnPreStudyListInfo') {
        return Response.json({ result: 'OK', data: { unprestudy_list_info: [] } });
      }
      if (reqCmd === 'GetCtPreStudyListInfo') {
        return Response.json({
          result: 'OK',
          data: {
            ctprestudy_list_info: [{ prestudy_key: '81001', name: 'Student Alpha', score: 88 }],
          },
        });
      }
      if (reqCmd === 'GetPreStudyInfo') {
        return Response.json({
          result: 'OK',
          data: {
            prestudy_key: '81001',
            analysis_key: '91001',
            encoding_result: 'EXPIRED',
            use_prestudy_ai_report: 'Y',
            score: 88,
          },
        });
      }
    }

    if (parsed.pathname === '/app-ui/solution_common/prestudy/prestudy_ai_report.jsp') {
      return new Response(
        '<html><body><div class="max-w-5xl rounded-2xl"><h1>Concept Summary</h1><h2>Unit 1</h2><p>Synthetic AI analysis</p></div><script>const scores = [88, 92];</script></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    }

    if (parsed.pathname === '/servlet/controller.coursemanage.CourseManageServlet') {
      if (reqCmd === 'StudyCourse') {
        return new Response(PRINCIPAL_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (reqCmd === 'TeacherPrestudySummary') {
        return new Response(
          '<html><body><table><tr><th>학생</th><th>단원명</th><th>날짜</th><th>Ai총점</th><th>별점</th></tr>' +
            '<tr><td>Student Alpha</td><td>Unit 1</td><td>2026-10-15</td><td>88</td><td>4</td></tr></table></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
      if (reqCmd === 'GaStudyAnswer') {
        return new Response(
          '<html><body><div class="tab tab-on">중등부</div><table>' +
            '<tr><td>Synthetic Math 1 Sample</td><td><button onclick="fullUrlDownloadFile(\'https://storage.studyq.net/data/answer/mi/book/math1_sample_v1.pdf\')">Sample</button></td></tr>' +
            '<tr><td>Synthetic Math 1 Answer</td><td><button onclick="fullUrlDownloadFile(\'https://storage.studyq.net/data/answer/mi/book/math1_answer_v1.pdf\')">Answer</button></td></tr>' +
            '</table></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
    }

    if (parsed.pathname === '/servlet/controller.common.ReportViewServlet' && pProcess === 'GaReportView') {
      return new Response('<body>SERVER_RET = OK<BR>' + JSON.stringify({ block1: [{ '1': 'Synthetic unit summary', '2': '2031.01.01', '3': 'Student Alpha' }], block2: [{ '1': '1' }] }) + '<END_DATA></body>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (parsed.pathname === '/servlet/controller.common.TestpageSelectExServlet') {
      if (pProcess === 'getStudyResultSingleTestingSingleUser' && JSON.parse(form.get('condition') ?? '{}').report?.create === 1) {
        // The vendor's report request: one item of keys (synthetic class key 4401).
        return Response.json({ result: 'OK', print_list: [{ cls_no: 4401, report_type: 16, testing_no: '6101', paper_type: 'report', pri_no: '77001' }] });
      }
      if (pProcess === 'getWrongAnswerNoteResult') {
        // The live contract: `answerNoteResult` with string-key lists answers `ok`; a `condition`
        // object or number lists answer `fail` (docs/designs/academy-mcp-v3-optimize.md P1-1).
        let note: Record<string, unknown> | null = null;
        try {
          note = JSON.parse(form.get('answerNoteResult') ?? 'null');
        } catch {
          note = null;
        }
        const lists = note ? [note.courseKeyList, note.bookNoList, note.userKeyList] : [];
        const stringLists =
          lists.length === 3 &&
          lists.every((l) => Array.isArray(l) && l.length === 1 && typeof l[0] === 'string');
        if (!stringLists) return Response.json({ result: 'fail' });
        return Response.json({
          result: 'ok',
          noteResultList: [
            {
              pri_no: 77001,
              cls_no: 0,
              p_no: 4001,
              testing_no: 6101,
              testing_name: '[필수예제] 4-5 Synthetic Section',
              apply_date: '2026-10-12',
            },
          ],
        });
      }
      if (pProcess === 'getStudyResultSingleTestingSingleUser') {
        let cond: Record<string, unknown> = {};
        try {
          cond = JSON.parse(form.get('condition') ?? '{}');
        } catch {
          cond = {};
        }
        const scoreView =
          typeof cond.testing_no === 'number' &&
          typeof cond.pri_no === 'number' &&
          (cond.score as Record<string, unknown> | undefined)?.create === 1;
        if (!scoreView) return Response.json({ result: 'fail' });
        return Response.json({
          result: 'ok',
          print_list: [
            {
              sub_title: '[필수예제] 4-5 Synthetic Section',
              exam_list: [
                { exam_no: 1, scoring_result: 'O' },
                { exam_no: 2, scoring_result: 'X' },
                { exam_no: 3, scoring_result: 'O' },
              ],
            },
          ],
        });
      }
      if (pProcess === 'getTestExamList') {
        return Response.json({
          result: 'OK',
          examset_title: 'Synthetic Monthly Paper',
          exam_list: [
            { exam_no: 1, lecture_key: '1234567', sel_type: 'obj' },
            { exam_no: 2, lecture_key: '1234568', sel_type: 'sbj' },
          ],
        });
      }
    }

    if (parsed.pathname === '/servlet/controller.cct.tutor.DayRecordServlet') {
      const ymd = form.get('std_ymd') ?? '20261015';
      const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
      const reqTeacher = form.get('teacher_pri_no') ?? '99001';
      if (options?.colleagueDayRecordDenied && reqTeacher !== '99001') {
        return new Response(
          `<html><body><input name="std_date" value="${iso}"><input name="teacher_pri_no" value="99001">권한이 없습니다</body></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response(
        `<html><body>
          <input name="std_date" value="${iso}">
          <input name="teacher_pri_no" value="${reqTeacher}">
          <table>
            <tr id="tr_77001_3101">
              <td><a onclick="onOpenDaysMain('77001')">Student Alpha</a></td>
              <td><select name="attn_cd" onchange="onAttn(0,'3001','77001','5501','3101')"><option value="1" selected>출석</option></select></td>
              <td><textarea onfocusout="onFoPrg(0,'3001','77001','5501','3101')">Unit 4-5 completed</textarea></td>
              <td><textarea onfocusout="onFoHw(0,'3001','77001','5501','3101')">Workbook p.12-15</textarea></td>
              <td><textarea onfocusout="onFoMm(0,'3001','77001','5501','3101')">Good pace</textarea></td>
              <td><button onclick="setDailyTest('5501','3101',1)">상</button></td>
              <td><table><tr><td><a onclick="openHomeWorkRate('5500','3101',1)">90%</a></td></tr></table></td>
              <td><img src="/image/cct/sr-sr-full.png" onclick="javascript:onDailyReport(${options?.dayRecordReportSeq ?? '6601'},77001,5501,3101);" /></td>
            </tr>
          </table>
        </body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    }

    if (parsed.pathname === '/servlet/controller.cct.common.CourseCommonServlet') {
      if (reqCmd === 'CismChartMain') {
        const d = parsed.searchParams.get('the_date') ?? '2026-10-15';
        const tk = parsed.searchParams.get('tutor_pri_no') ?? '99001';
        const period = cismWeek(d);
        const a = new Date(period.periodStart + 'T00:00:00Z');
        const b = new Date(period.periodEnd + 'T00:00:00Z');
        const cismHandlers = readFileSync(
          resolve(import.meta.dir, '../../../../../apps/academy/dc-gang-a/tests/lms/fixtures/cism-handlers.js.txt'),
          'utf8',
        );
        const html =
          `<h1>주간 교무회의 CISM 작성</h1>` +
          `<form id="theDateForm"><input name="reqCmd" value="CismChartMain"><input id="the_date" value="${d}">` +
          `<input id="tutor_pri_no" value="${tk}"><input id="teacher_name" value="Synthetic Colleague">` +
          `<label>2026-42 주차 (${a.getUTCMonth() + 1}월${a.getUTCDate()}일~${b.getUTCMonth() + 1}월${b.getUTCDate()}일)</label></form>` +
          `<label id="grp_name_0">Synthetic Group</label>` +
          `<select id="class_mode_0" onchange="setCismData('class_mode',0,77001,3101,10);"><option value="0">-선택-</option><option value="3">상</option><option value="2">중</option><option value="1">하</option></select>` +
          `<table><tr><td>Student Alpha</td><td><input id="think_note_0" onfocusout="setCismData('think_note',0,77001,3101,10);" value=""></td><td><input id="week_test_0" onfocusout="setCismData('week_test',0,77001,3101,10);" value=""></td></tr></table>` +
          CISM_NARRATIVES.map(
            (n) =>
              `<label>${n}</label><textarea name="${n}" id="${n}" onfocusout="javascript:onTextareaFocusOut(this,'${n}');">${n === 'i_1' ? 'Synthetic narrative' : ''}</textarea>`,
          ).join('') +
          `<script>${cismHandlers}</script>`;
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    }

    if (parsed.pathname === '/servlet/controller.cct.tutor.AttendanceServlet') {
      return new Response(
        '<html><body>' +
          '<form id="form1"><input name="tutor_pri_no" value="99001"><input name="ym" value="202610">' +
          '<select name="grp_seq"><option value="10" selected>Group A</option></select>' +
          '<select name="stu_obj"><option value="77001">Student Alpha</option></select></form>' +
          '<table class="content-table thin"><tr><th>수업일</th><th>과정명</th><th>수업형태</th><th>출결사항</th><th>메모</th></tr>' +
          '<tr><td>2026-10-15</td><td>Synthetic Math 1</td><td>정규</td><td>출석</td><td>OK</td></tr></table>' +
          '</body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    }

    if (parsed.pathname === '/servlet/controller.appui.alimtalk.AlimtalkServlet') {
      return new Response(
        '<html><body><table>' +
          '<tr><th>No</th><th>Student</th><th>Template</th><th>Status</th><th>Sender</th></tr>' +
          '<tr data-alim-key="500001"><td>2026-10-15 18:00</td><td>Student Alpha</td><td>StudyReport</td><td>발송완료</td><td>Synthetic Teacher</td></tr>' +
          '</table></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    }

    return new Response(`Unhandled fake LMS route: ${method} ${parsed.pathname}${parsed.search}`, {
      status: 404,
    });
  };

  return { transport, requests };
}

const tempDirs: string[] = [];
function makeTempStore(): string {
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('edu-ops Wave 1 CLI & 3-Tier academy_read@3 Cache', () => {
  test('edu_ops_r1_cli_contract_and_exit_codes: --help, --version, doctor, fail-closed unknown flags/commands', async () => {
    const storeDir = makeTempStore();
    const lockPath = join(storeDir, 'account.lock');
    writeFileSync(lockPath, '');

    // --help
    const helpRes = await runCli(['--help']);
    expect(helpRes.exitCode).toBe(EXIT_OK);
    expect(helpRes.stdout).toContain('edu-ops v');
    expect(helpRes.stdout).toContain('item-bank');

    // --version
    const verRes = await runCli(['--version']);
    expect(verRes.exitCode).toBe(EXIT_OK);
    const verJson = JSON.parse(verRes.stdout);
    expect(verJson.ok).toBe(true);
    expect(verJson.data.academyReadSchemaVersion).toBe(3);

    // doctor
    const docRes = await runCli(['doctor', '--store-dir', storeDir], { lockPath });
    expect(docRes.exitCode).toBe(EXIT_OK);
    const docJson = JSON.parse(docRes.stdout);
    expect(docJson.ok).toBe(true);
    expect(docJson.cache.lmsCalls).toBe(0);
    expect(docJson.data.isolation.ownerUid).toBe(OWNER_UID);
    expect(docJson.data.isolation.lockExists).toBe(true);
    expect(docJson.data.store.sqliteExists).toBe(true);
    expect(Array.isArray(docJson.data.sqlCacheTierHealth)).toBe(true);
    // doctor names the installed release it runs; a test run is no release.
    expect(docJson.data.release).toMatchObject({ release: null, sourceCommit: null });

    // Strict fail-closed on unknown flag -> exit 2
    const badFlag = await runCli(['doctor', '--totally-unknown-flag', '--store-dir', storeDir]);
    expect(badFlag.exitCode).toBe(EXIT_REFUSED);
    const badFlagJson = JSON.parse(badFlag.stdout);
    expect(badFlagJson.ok).toBe(false);
    expect(badFlagJson.reasonCode).toBe('unknown_flag');

    // Strict fail-closed on unknown command -> exit 2
    const badCmd = await runCli(['nonexistent-cmd', '--store-dir', storeDir]);
    expect(badCmd.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(badCmd.stdout).reasonCode).toBe('unknown_command');

    // Strict fail-closed on unexpected positional args -> exit 2
    const extraPos = await runCli(['doctor', 'extra-arg', '--store-dir', storeDir]);
    expect(extraPos.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(extraPos.stdout).reasonCode).toBe('unexpected_positional_arguments');

    // Subprocess bin/edu-ops invocation from unrelated cwd (/tmp)
    const binPath = resolve(import.meta.dir, '../bin/edu-ops');
    const sub = spawnSync(binPath, ['--version'], { cwd: tmpdir(), encoding: 'utf8' });
    expect(sub.status).toBe(EXIT_OK);
    expect(JSON.parse(sub.stdout).ok).toBe(true);
  });

  test('edu_ops_r2_uid_10000_isolation_and_lock_timeout: flock + setpriv plan, exit 75 -> owner_account_busy, secret scrub', () => {
    // Root drops to uid 10000 with flock + setpriv
    const rootPlan = buildIsolatedLaunchPlan({
      entryPath: '/opt/edu-ops/src/cli.ts',
      args: ['brief', '77001'],
      euid: 0,
    });
    expect(rootPlan.command).toBe('/usr/bin/flock');
    expect(rootPlan.usesSetpriv).toBe(true);
    expect(rootPlan.args.slice(0, 5)).toEqual([
      '--wait',
      '45',
      '--conflict-exit-code',
      '75',
      CANONICAL_LOCK_PATH,
    ]);
    expect(rootPlan.args).toContain('/usr/bin/setpriv');
    expect(rootPlan.args).toContain('--reuid=10000');
    expect(rootPlan.args).toContain('--regid=10000');
    expect(rootPlan.args).toContain('--clear-groups');
    expect(rootPlan.args).toContain('--no-env-file');

    // uid 10000 skips setpriv but keeps flock
    const ownerPlan = buildIsolatedLaunchPlan({
      entryPath: '/opt/edu-ops/src/cli.ts',
      args: ['brief', '77001'],
      euid: OWNER_UID,
    });
    expect(ownerPlan.usesSetpriv).toBe(false);
    expect(ownerPlan.args).not.toContain('/usr/bin/setpriv');

    // Unauthorized uid refused
    expect(() =>
      buildIsolatedLaunchPlan({
        entryPath: '/opt/edu-ops/src/cli.ts',
        args: ['brief', '77001'],
        euid: 1000,
      }),
    ).toThrow('uid_isolation_refused');

    // Secret-named extra env refused
    expect(() =>
      buildIsolatedLaunchPlan({
        entryPath: '/opt/edu-ops/src/cli.ts',
        args: ['brief', '77001'],
        euid: OWNER_UID,
        extraNonSecretEnv: { DC_ACADEMY_HTTP_PASSWORD: 'nope' },
      }),
    ).toThrow('secret_env_passthrough_forbidden');

    // flock conflict exit 75 -> owner_account_busy (exit 3)
    expect(() =>
      runIsolatedWorker(
        { entryPath: '/opt/edu-ops/src/cli.ts', args: ['brief', '77001'], euid: OWNER_UID },
        () => ({ status: LOCK_CONFLICT_EXIT_CODE, stdout: '', stderr: '', error: undefined }),
      ),
    ).toThrow('owner_account_busy');

    // consumeCredentialFromEnv scrubs DC_ACADEMY_HTTP_PASSWORD immediately
    const envCopy: Record<string, string | undefined> = {
      DC_ACADEMY_HTTP_USERNAME: 'synthetic-teacher',
      DC_ACADEMY_HTTP_PASSWORD: ['syn', 'pw'].join('-'),
    };
    const cred = consumeCredentialFromEnv(envCopy);
    expect(cred?.username).toBe('synthetic-teacher');
    expect(envCopy.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
  });

  test('edu_ops_r4_item_bank_reads_and_card_urls & edu_ops_r5_tier0_catalog_local_hit_zero_http', async () => {
    const storeDir = makeTempStore();
    const { transport } = createFakeLmsTransport();
    const overrides: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
    };

    // Direct storage.studyq.net PNG preview URL formula
    expect(computeItemCardUrl('1234567', 'obj')).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );
    expect(
      computeItemCardPreviews('12345678', { obj_option: 'Y', sbj_option: 'N', des_option: 'D' }).map(
        (p) => p.url,
      ),
    ).toEqual([
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-obj.png',
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-des.png',
    ]);

    // 1st item-bank categories -> LMS live
    const cat1 = await runCli(['item-bank', 'categories', '--cl1', '3', '--store-dir', storeDir], overrides);
    expect(cat1.exitCode).toBe(EXIT_OK);
    const cat1Json = JSON.parse(cat1.stdout);
    expect(cat1Json.data.categories).toHaveLength(2);
    expect(cat1Json.cache.hit).toBe(false);
    expect(cat1Json.cache.lmsCalls).toBeGreaterThan(0);

    // 2nd item-bank categories -> Tier 0 local hit, 0 LMS calls, <10ms
    const cat2 = await runCli(['item-bank', 'categories', '--cl1', '3', '--store-dir', storeDir], overrides);
    expect(cat2.exitCode).toBe(EXIT_OK);
    const cat2Json = JSON.parse(cat2.stdout);
    expect(cat2Json.cache.tier).toBe('tier0_immutable');
    expect(cat2Json.cache.hit).toBe(true);
    expect(cat2Json.cache.lmsCalls).toBe(0);
    expect(cat2Json.cache.latencyMs).toBeLessThan(10);

    // item-bank types (and totals alias)
    const types1 = await runCli(
      ['item-bank', 'types', '--cl1', '3', '--cl2', '10', '--cl3', '101', '--store-dir', storeDir],
      overrides,
    );
    expect(types1.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(types1.stdout).data.types).toHaveLength(2);

    const totals2 = await runCli(
      ['item-bank', 'totals', '--cl1', '3', '--cl2', '10', '--cl3', '101', '--store-dir', storeDir],
      overrides,
    );
    expect(totals2.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(totals2.stdout).cache.lmsCalls).toBe(0);

    // 1st item-bank list (GetExamList 50/page + difficulty filter + card URLs)
    const list1 = await runCli(
      [
        'item-bank',
        'list',
        '--cl1',
        '3',
        '--cl2',
        '10',
        '--cl3',
        '101',
        '--pat-no',
        '23',
        '--difficulty',
        '3',
        '--store-dir',
        storeDir,
      ],
      overrides,
    );
    expect(list1.exitCode).toBe(EXIT_OK);
    const list1Json = JSON.parse(list1.stdout);
    expect(list1Json.data.items).toHaveLength(1);
    expect(list1Json.data.items[0].examNo).toBe('1234567');
    expect(list1Json.data.items[0].cardUrl).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );
    expect(list1Json.data.items[0].previewUrls).toHaveLength(2);

    // 2nd item-bank list -> Tier 0 hit, 0 LMS calls, <10ms!
    const list2 = await runCli(
      [
        'item-bank',
        'list',
        '--cl1',
        '3',
        '--cl2',
        '10',
        '--cl3',
        '101',
        '--pat-no',
        '23',
        '--store-dir',
        storeDir,
      ],
      overrides,
    );
    expect(list2.exitCode).toBe(EXIT_OK);
    const list2Json = JSON.parse(list2.stdout);
    expect(list2Json.data.items).toHaveLength(2);
    expect(list2Json.cache.tier).toBe('tier0_immutable');
    expect(list2Json.cache.hit).toBe(true);
    expect(list2Json.cache.lmsCalls).toBe(0);
    expect(list2Json.cache.latencyMs).toBeLessThan(10);

    // Cached slice lookup without --pat-no using --cache-only -> 0 LMS calls
    const localSlice = await runCli(
      ['item-bank', 'list', '--cl1', '3', '--cl2', '10', '--cache-only', '--store-dir', storeDir],
      overrides,
    );
    expect(localSlice.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(localSlice.stdout).data.items).toHaveLength(2);
    expect(JSON.parse(localSlice.stdout).cache.lmsCalls).toBe(0);

    // Catalog Tier 0 cache hit on 2nd call -> 0 LMS calls, <10ms
    const catalog1 = await runCli(['catalog', '--school-level', 'middle', '--store-dir', storeDir], overrides);
    expect(catalog1.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(catalog1.stdout).data.entries).toHaveLength(2);

    const catalog2 = await runCli(
      ['catalog', '--school-level', 'middle', '--query', 'Answer', '--store-dir', storeDir],
      overrides,
    );
    expect(catalog2.exitCode).toBe(EXIT_OK);
    const catalog2Json = JSON.parse(catalog2.stdout);
    expect(catalog2Json.data.entries).toHaveLength(1);
    expect(catalog2Json.cache.hit).toBe(true);
    expect(catalog2Json.cache.lmsCalls).toBe(0);
    expect(catalog2Json.cache.latencyMs).toBeLessThan(10);
  });

  test('edu_ops_r6_tier1_watermark_incremental_sync: 2nd call 0 LMS calls, extended range queries ONLY delta, --fresh refreshes', async () => {
    const storeDir = makeTempStore();
    const seenWindows: Array<{ start: string; end: string }> = [];

    const { transport } = createFakeLmsTransport({
      onAssessmentQuery(params) {
        const start = params.get('start_date') ?? '';
        const end = params.get('end_date') ?? '';
        seenWindows.push({ start, end });
        if (start >= '2026-10-16') {
          return [
            {
              ass_no: '1001',
              test_gubun: '1161',
              p_no: '4003',
              testing_no: '6003',
              testing_name: 'Synthetic Monthly Exam Delta',
              apply_date: '2026-10-18',
              score: 92,
              o_questions: 18,
              questions: 20,
              wrong_ordinals: '5, 14',
            },
          ];
        }
        return [
          {
            ass_no: '1001',
            test_gubun: '1161',
            p_no: '4001',
            testing_no: '6001',
            testing_name: 'Synthetic Monthly Exam Base',
            apply_date: '2026-10-10',
            score: 85,
            o_questions: 17,
            questions: 20,
            wrong_ordinals: '3, 12, 19',
          },
        ];
      },
    });

    const overrides: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => Date.parse('2026-10-20T03:00:00Z'),
    };

    // Call 1: cold miss -> queries full 2026-10-01..2026-10-15
    const r1 = await runCli(
      ['assessments', '77001', '--start-date', '2026-10-01', '--end-date', '2026-10-15', '--store-dir', storeDir],
      overrides,
    );
    expect(r1.exitCode).toBe(EXIT_OK);
    expect(seenWindows).toEqual([{ start: '2026-10-01', end: '2026-10-15' }]);
    // o_questions (objective item count) is never reported as the correct count.
    for (const row of JSON.parse(r1.stdout).data.results as Array<{ correct_count: number | null }>) {
      expect(row.correct_count).toBeNull();
    }

    // Call 2: within watermark (endDate <= 2026-10-15) -> 0 LMS calls, <10ms!
    const r2 = await runCli(
      ['assessments', '77001', '--start-date', '2026-10-01', '--end-date', '2026-10-15', '--store-dir', storeDir],
      overrides,
    );
    expect(r2.exitCode).toBe(EXIT_OK);
    const r2Json = JSON.parse(r2.stdout);
    expect(r2Json.cache.tier).toBe('tier1_watermark');
    expect(r2Json.cache.hit).toBe(true);
    expect(r2Json.cache.lmsCalls).toBe(0);
    // Rows cached before the o_questions fix carry a number there; a cache hit never reports it.
    {
      const db = new Database(join(storeDir, 'edu-ops-cache.sqlite'));
      db.run('UPDATE object_assessment_result SET correct_count = 17');
      db.close();
    }
    const r2b = await runCli(
      ['assessments', '77001', '--start-date', '2026-10-01', '--end-date', '2026-10-15', '--store-dir', storeDir],
      overrides,
    );
    const r2bJson = JSON.parse(r2b.stdout);
    expect(r2bJson.cache.tier).toBe('tier1_watermark');
    expect(r2bJson.data.results.length).toBeGreaterThan(0);
    for (const row of r2bJson.data.results as Array<{ correct_count: number | null }>) {
      expect(row.correct_count).toBeNull();
    }
    expect(r2Json.cache.latencyMs).toBeLessThan(10);
    expect(seenWindows).toHaveLength(1);

    // Call 3: extends window to 2026-10-20 -> queries LMS ONLY for delta 2026-10-16..2026-10-20!
    const r3 = await runCli(
      ['assessments', '77001', '--start-date', '2026-10-01', '--end-date', '2026-10-20', '--store-dir', storeDir],
      overrides,
    );
    expect(r3.exitCode).toBe(EXIT_OK);
    const r3Json = JSON.parse(r3.stdout);
    expect(r3Json.cache.source).toBe('hybrid_incremental');
    expect(r3Json.data.incrementalDelta).toBe(true);
    expect(r3Json.data.queriedLmsWindow).toEqual({ startDate: '2026-10-16', endDate: '2026-10-20' });
    expect(seenWindows[1]).toEqual({ start: '2026-10-16', end: '2026-10-20' });
    // Merged result holds BOTH base (6001, 6002) and delta (6003)
    const testingNos = (r3Json.data.results as Array<{ testing_no: string }>).map((x) => x.testing_no);
    expect(testingNos).toContain('6001');
    expect(testingNos).toContain('6003');

    // Call 4: --fresh forces full window refresh
    const r4 = await runCli(
      [
        'assessments',
        '77001',
        '--start-date',
        '2026-10-01',
        '--end-date',
        '2026-10-20',
        '--fresh',
        '--store-dir',
        storeDir,
      ],
      overrides,
    );
    expect(r4.exitCode).toBe(EXIT_OK);
    expect(seenWindows[2]).toEqual({ start: '2026-10-01', end: '2026-10-20' });
  });

  test('edu_ops_r7_tier2_ttl_and_fresh_override: prestudy & today dailyrecord expire after 10m TTL or --fresh / --for-write', async () => {
    const storeDir = makeTempStore();
    const { transport } = createFakeLmsTransport();
    let fakeNow = Date.parse('2026-10-15T01:00:00Z'); // 10:00 KST

    const overrides: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => fakeNow,
    };

    // 1st prestudy -> LMS live
    const p1 = await runCli(['prestudy', '77001', '--store-dir', storeDir], overrides);
    expect(p1.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(p1.stdout).cache.hit).toBe(false);
    expect(JSON.parse(p1.stdout).cache.lmsCalls).toBeGreaterThan(0);

    // 2nd prestudy at +5 min (within 10m TTL) -> 0 LMS calls, <10ms
    fakeNow += 5 * 60 * 1000;
    const p2 = await runCli(['prestudy', '77001', '--store-dir', storeDir], overrides);
    expect(p2.exitCode).toBe(EXIT_OK);
    const p2Json = JSON.parse(p2.stdout);
    expect(p2Json.cache.tier).toBe('tier2_live');
    expect(p2Json.cache.hit).toBe(true);
    expect(p2Json.cache.lmsCalls).toBe(0);
    expect(p2Json.cache.latencyMs).toBeLessThan(10);

    // 3rd prestudy at +11 min (past 600s TTL) -> automatically refreshes from LMS
    fakeNow += (TIER2_FRESH_FOR_S + 60) * 1000;
    const p3 = await runCli(['prestudy', '77001', '--store-dir', storeDir], overrides);
    expect(p3.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(p3.stdout).cache.hit).toBe(false);
    expect(JSON.parse(p3.stdout).cache.lmsCalls).toBeGreaterThan(0);

    // 4th prestudy at +12 min with --fresh -> forces live refresh even inside TTL
    fakeNow += 60 * 1000;
    const p4 = await runCli(['prestudy', '77001', '--fresh', '--store-dir', storeDir], overrides);
    expect(p4.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(p4.stdout).cache.hit).toBe(false);
    expect(JSON.parse(p4.stdout).cache.lmsCalls).toBeGreaterThan(0);

    // Today's dailyrecord with --for-write ALWAYS bypasses cache
    const dr1 = await runCli(['dailyrecord', 'get', '77001', '--date', 'today', '--store-dir', storeDir], overrides);
    expect(dr1.exitCode).toBe(EXIT_OK);
    const dr2 = await runCli(['dailyrecord', 'get', '77001', '--date', 'today', '--store-dir', storeDir], overrides);
    expect(JSON.parse(dr2.stdout).cache.lmsCalls).toBe(0);
    const drWrite = await runCli(
      ['dailyrecord', 'get', '77001', '--date', 'today', '--for-write', '--store-dir', storeDir],
      overrides,
    );
    expect(drWrite.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(drWrite.stdout).cache.hit).toBe(false);
    expect(JSON.parse(drWrite.stdout).cache.lmsCalls).toBeGreaterThan(0);
  });

  test('edu_ops_r3_read_parity_across_twelve_domains & edu_ops_r8_native_sql_functions_fast_path', async () => {
    const storeDir = makeTempStore();
    const { transport } = createFakeLmsTransport({ colleagueDayRecordDenied: true });
    const overrides: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    };

    // student list & show (strips user_jumin)
    const stuList = await runCli(['student', 'list', '--store-dir', storeDir], overrides);
    expect(stuList.exitCode).toBe(EXIT_OK);
    const stuListJson = JSON.parse(stuList.stdout);
    expect(stuListJson.data.students[0].user_jumin).toBeUndefined();

    // textbook-results (and alias textbook results)
    const tb = await runCli(['textbook-results', '77001', '--store-dir', storeDir], overrides);
    expect(tb.exitCode).toBe(EXIT_OK);
    const tbJson = JSON.parse(tb.stdout);
    expect(tbJson.data.sections[0].correctCount).toBe(2);
    expect(tbJson.data.sections[0].wrongOrdinals).toEqual(['2']);

    // paper show & #code decoding
    const paper = await runCli(['paper', 'show', '--paper-no', '4001', '--store-dir', storeDir], overrides);
    expect(paper.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(paper.stdout).data.examList).toHaveLength(2);
    // a printed code with or without '#', any case, names the same paper (positional or --paper-code)
    for (const args of [['#5X3'], ['5X3'], ['5x3'], ['--paper-code', '5X3']]) {
      const byCode = await runCli(['paper', 'show', ...args, '--store-dir', storeDir], overrides);
      expect({ args, exit: byCode.exitCode }).toEqual({ args, exit: EXIT_OK });
      expect(JSON.parse(byCode.stdout).data.examList).toHaveLength(2);
      expect(JSON.parse(byCode.stdout).data.paperCode).toBe('#5X3');
    }
    // digits stay a paperNo even with spaces around them (never decoded as a code), and --paper-no never takes a code
    for (const args of [[' 3456 '], ['--paper-no', '#5X3']]) {
      const refused = await runCli(['paper', 'show', ...args, '--store-dir', storeDir], overrides);
      expect({ args, ok: refused.exitCode === EXIT_OK }).toEqual({ args, ok: false });
    }

    // items (item info)
    const items = await runCli(['items', '1234567', '--store-dir', storeDir], overrides);
    expect(items.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(items.stdout).data.answers[0].cardUrl).toContain('1234567-examcard-obj.png');

    // prestudy expired video + AI report preserved
    const psDetail = await runCli(['prestudy', '--prestudy-key', '81001', '--store-dir', storeDir], overrides);
    expect(psDetail.exitCode).toBe(EXIT_OK);
    const psDetailJson = JSON.parse(psDetail.stdout);
    expect(psDetailJson.data.videoExpired).toBe(true);
    expect(psDetailJson.data.aiReport).not.toBeNull();

    // dailyrecord get: openHomeWorkRate ancestor-row parsing + colleague permission_block on LMS denial
    const dr = await runCli(['dailyrecord', 'get', '77001', '--date', '2026-10-14', '--store-dir', storeDir], overrides);
    expect(dr.exitCode).toBe(EXIT_OK);
    const drFields = JSON.parse(dr.stdout).data.records[0].fields as Array<{ field: string; value: string | null }>;
    expect(drFields.find((f) => f.field === 'progress')?.value).toBe('Unit 4-5 completed');
    expect(drFields.find((f) => f.field === 'previousHomeworkAssessment')?.value).toBe('90%');

    const drColleague = await runCli(
      ['dailyrecord', 'get', '77001', '--date', '2026-10-14', '--teacher', '99002', '--store-dir', storeDir],
      overrides,
    );
    expect(drColleague.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(drColleague.stdout).data.records[0].causeClass).toBe('permission_block');

    // cism get (colleague --teacher allowed)
    const cism = await runCli(['cism', 'get', '--date', '2026-10-15', '--teacher', '99002', '--store-dir', storeDir], overrides);
    expect(cism.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cism.stdout).data.teacherKey).toBe('99002');

    // attendance
    const att = await runCli(['attendance', '--date', '2026-10-15', '--store-dir', storeDir], overrides);
    expect(att.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(att.stdout).data.rows).toHaveLength(1);

    // alimtalk list (and --format table)
    const alim = await runCli(['alimtalk', 'list', '77001', '--format', 'table', '--store-dir', storeDir], overrides);
    expect(alim.exitCode).toBe(EXIT_OK);
    expect(alim.stdout).toContain('# edu-ops alimtalk list');

    // brief fast path uses native sql_student_cache_brief with 0 LMS calls in <10ms!
    const brief = await runCli(['brief', '77001', '--store-dir', storeDir], overrides);
    expect(brief.exitCode).toBe(EXIT_OK);
    const briefJson = JSON.parse(brief.stdout);
    expect(briefJson.cache.hit).toBe(true);
    expect(briefJson.cache.lmsCalls).toBe(0);
    expect(briefJson.cache.latencyMs).toBeLessThan(10);
    expect(briefJson.data.cacheBrief.student_id).toBe('77001');
    expect(briefJson.data.cacheBrief.books_count).toBeGreaterThanOrEqual(1);
    expect(briefJson.data.cacheBrief.lesson_records_count).toBeGreaterThanOrEqual(1);
    expect(briefJson.data.cacheBrief.alimtalk_count).toBeGreaterThanOrEqual(1);

    // Native SQL functions direct check (sql_alimtalk_dedup_check & sql_cache_tier_health)
    const cache = new AcademyReadCache({ storeDir });
    try {
      const dedup = cache.sqlAlimtalkDedupCheck('77001', '2026-10-15');
      expect(dedup).toHaveLength(1);
      expect(dedup[0]!.alim_key).toBe('500001');
      const health = cache.sqlCacheTierHealth();
      expect(health.length).toBeGreaterThan(0);
    } finally {
      cache.close();
    }
  });

  test('edu_ops_r9_sync_atomic_spool_and_watermark_commit: 0600 atomic spool & failed ont index preserves prior watermark', () => {
    const storeDir = makeTempStore();
    const spoolDir = join(storeDir, 'spool');

    // Atomic 0600 spool write with no leftover .tmp files
    const written = writeSpoolPartitionAtomic(
      spoolDir,
      'item_bank_entry',
      'cl1_3_cl2_10',
      [{ exam_no: '1234567', cl1: '3', cl2: '10' }],
      '2026-10-15T01:00:00Z',
    );
    const st = lstatSync(written.path);
    expect(st.mode & 0o777).toBe(0o600);
    const files = readdirSync(join(spoolDir, 'item_bank_entry'));
    expect(files).toEqual(['cl1_3_cl2_10.jsonl']);

    // Watermark advances on exit 0, stays UNCHANGED when ont index fails!
    let shouldFail = false;
    const cache = new AcademyReadCache({
      storeDir,
      ontRunner: {
        indexSource: () => (shouldFail ? { exitCode: 1, stderr: 'simulated failure' } : { exitCode: 0, stderr: '' }),
      },
    });
    try {
      cache.commitSpoolAndWatermark({
        source: 'assessment_result',
        scopeKey: '77001|all',
        partitionName: 'assess_77001',
        watermarkValue: '2026-10-10',
        records: [{ student_id: '77001', ass_no: '1001', testing_no: '6001', taken_date: '2026-10-10' }],
      });
      expect(cache.getWatermark('tier1_watermark', 'assessment_result', '77001|all')?.watermark_value).toBe(
        '2026-10-10',
      );

      // Now simulate ont index failure -> throws index_failed (exit 3) and preserves 2026-10-10!
      shouldFail = true;
      let caughtCode = '';
      let caughtExit = 0;
      try {
        cache.commitSpoolAndWatermark({
          source: 'assessment_result',
          scopeKey: '77001|all',
          partitionName: 'assess_77001',
          watermarkValue: '2026-10-20',
          records: [{ student_id: '77001', ass_no: '1001', testing_no: '6003', taken_date: '2026-10-20' }],
        });
      } catch (err) {
        caughtCode = err instanceof Error ? err.message : '';
        caughtExit = (err as { exitCode?: number }).exitCode ?? 0;
      }
      expect(caughtCode).toBe('index_failed');
      expect(caughtExit).toBe(EXIT_UNAVAILABLE);
      expect(cache.getWatermark('tier1_watermark', 'assessment_result', '77001|all')?.watermark_value).toBe(
        '2026-10-10',
      );
    } finally {
      cache.close();
    }
  });

  test('edu_ops_r10_read_commands_forbid_write_routes & edu_ops_r11_drive_excluded_from_operational_reads', () => {
    // Write-classed LMS servlet routes are refused fail-closed
    expect(() =>
      guardReadOnlyRequest('https://dc.gang-a.kr/servlet/controller.cct.tutor.DayRecordServlet', {
        method: 'POST',
        body: 'reqCmd=udtPrg&prg_txt=test',
      }),
    ).toThrow('write_forbidden');

    expect(() =>
      guardReadOnlyRequest(
        'https://dc.gang-a.kr/servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=sendMultiStudyReport',
        { method: 'POST', body: '{}' },
      ),
    ).toThrow('write_forbidden');

    // TestpageSelectExServlet create=1 flags are refused fail-closed
    expect(() =>
      assertNoTestpageCreateFlags(
        JSON.stringify({ incorrect: { create: 1 }, similar: { create: 0 }, advance: { create: 0 }, report: { create: 0 } }),
      ),
    ).toThrow('write_forbidden');

    expect(() =>
      guardReadOnlyRequest('https://dc.gang-a.kr/servlet/controller.common.TestpageSelectExServlet', {
        method: 'POST',
        body: new URLSearchParams({
          p_process: 'getWrongAnswerNoteResult',
          condition: JSON.stringify({ incorrect: { create: 0 }, report: { create: 1 } }),
        }).toString(),
      }),
    ).toThrow('write_forbidden');

    // The vendor's report request exactly as probed passes the guard; any bypass is refused (review 271 R1 findings 1-2).
    const SELECT_EX = 'https://dc.gang-a.kr/servlet/controller.common.TestpageSelectExServlet';
    const vendorCondition = (over: Record<string, unknown> = {}) =>
      JSON.stringify({ testing_no: 6101, pri_no: 77001, student_name: 'Student Alpha', score: { create: 0 }, incorrect: { create: 0 }, similar: { create: 0 }, advance: { create: 0 }, report: { create: 1 }, ...over });
    expect(() =>
      guardReadOnlyRequest(SELECT_EX, { method: 'POST', body: new URLSearchParams({ p_process: 'getStudyResultSingleTestingSingleUser', condition: vendorCondition() }).toString() }),
    ).not.toThrow();
    for (const body of [
      new URLSearchParams({ p_process: 'getStudyResultSingleTestingSingleUser', condition: vendorCondition({ similar: { create: 1 } }) }),
      new URLSearchParams({ p_process: 'getStudyResultMultiTestingMultiUser', condition: vendorCondition() }),
      new URLSearchParams({ p_process: 'getStudyResultSingleTestingSingleUser', condition: vendorCondition({ score: { create: 1 } }) }),
      new URLSearchParams([['p_process', 'getStudyResultSingleTestingSingleUser'], ['condition', vendorCondition()], ['condition', vendorCondition({ similar: { create: 1 } })]]),
    ]) {
      expect(() => guardReadOnlyRequest(SELECT_EX, { method: 'POST', body: body.toString() })).toThrow('write_forbidden');
    }

    // Google Drive URLs are forbidden on operational read paths (R11)
    expect(() => assertNoDriveOperationalRead('https://www.googleapis.com/drive/v3/files')).toThrow(
      'drive_read_forbidden',
    );
    expect(() => guardReadOnlyRequest('https://drive.google.com/file/d/12345', { method: 'GET' })).toThrow(
      'drive_read_forbidden',
    );
  });
});

// ---- alimtalk plan --student: report_seq from the DailyRecord row (2026-12-09 fix) ----------------
// Page shape follows the live send_studyreport_alimtalk.jsp (unquoted numeric keys, single-quoted date,
// numeric student_key/report_seq, a commented-out sample block); every value here is synthetic.
function makeLiveShapedAlimtalkPage(reportDate: string, sentAlimKey: number, studentKey: number | null = 77001): string {
  const entry = {
    student_name: 'Student Alpha',
    ...(studentKey === null ? {} : { student_key: studentKey }),
    sent_is_reserve: 0,
    sent_alim_key: sentAlimKey,
    report_seq: 6601,
    parent_phone: '000-0000-0000',
    sent_datetime: sentAlimKey > 0 ? reportDate + ' 17:33:26' : '',
  };
  return `<!DOCTYPE html><html><head><title>STUDY REPORT</title></head><body><script>
    var allList = ${JSON.stringify([entry])};
    /*
    var allList = [
      {student_key:1, student_name:'sample', report_seq:1, sent_alim_key:0},
    ];
    */
    var targetList = [6601];
    var currentReportSeq = null;
    var reportWindow = null;
    var reportDate = '${reportDate}';
    var schoolKey = 88001;
    var sendUserKey = 99001;
  </script></body></html>`;
}

function makePlanAlimtalkTransport(reportDate: string, sentAlimKey: number, studentKey: number | null = 77001) {
  const paths: string[] = [];
  const transport: DailyReportAlimtalkTransport = {
    async requireFreshAuth() {},
    async get(path: string): Promise<HttpResponseLike> {
      paths.push(path);
      if (path.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) {
        return { status: 200, body: makeLiveShapedAlimtalkPage(reportDate, sentAlimKey, studentKey) };
      }
      if (path.includes('p_process=AlimtalkList')) {
        return { status: 200, body: '<html><body><table><tr><th>No</th></tr></table></body></html>' };
      }
      return { status: 404, body: 'not found' };
    },
    async postForm(): Promise<HttpResponseLike> {
      throw new Error('plan must not post');
    },
    async postJson(): Promise<HttpResponseLike> {
      throw new Error('plan must not post');
    },
  };
  return { transport, paths };
}

describe('alimtalk plan --student resolves report_seq from the DailyRecord row', () => {
  const date = '2026-10-14';
  const base = (storeDir: string, reportSeq?: string, sentAlimKey = 0, pageStudentKey: number | null = 77001) => {
    const { transport } = createFakeLmsTransport({ dayRecordReportSeq: reportSeq });
    const alim = makePlanAlimtalkTransport(date, sentAlimKey, pageStudentKey);
    const overrides: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      alimtalkTransport: alim.transport,
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    };
    return { overrides, alim };
  };

  test('dailyrecord get exposes reportSeq and plan --student targets it', async () => {
    const storeDir = makeTempStore();
    const { overrides, alim } = base(storeDir);
    const dr = await runCli(['dailyrecord', 'get', '77001', '--date', date, '--store-dir', storeDir], overrides);
    expect(dr.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(dr.stdout).data.records[0].reportSeq).toBe('6601');
    expect(JSON.parse(dr.stdout).data.records[0].reportState).toBe('created');
    // Code labels come from the read (the page's radio table), as the skills require.
    const drData = JSON.parse(dr.stdout).data;
    expect(drData.assessmentCodeLabels.previousHomeworkAssessment['1']).toBe('숙제 수행도 C');
    expect(Object.values(drData.assessmentCodeLabels.previousHomeworkAssessment)).not.toContain('숙제 수행도 C⁺');
    expect(drData.assessmentCodeLabels.dailyTestAssessment['0']).toBe('미실시');
    for (const f of drData.records[0].fields as Array<{ field: string; value: string; label?: string }>) {
      const table = drData.assessmentCodeLabels[f.field] as Record<string, string> | undefined;
      if (table && Object.hasOwn(table, f.value)) expect(f.label).toBe(table[f.value]);
    }
    expect(
      (drData.records[0].fields as Array<{ field: string }>).some(
        (f) => f.field === 'previousHomeworkAssessment' || f.field === 'dailyTestAssessment',
      ),
    ).toBe(true);

    const plan = await runCli(['alimtalk', 'plan', '--date', date, '--student', '77001', '--store-dir', storeDir], overrides);
    expect(plan.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(plan.stdout);
    expect(json.data.targetSource).toEqual({ from: 'dailyrecord get', studentKey: '77001', recordKeys: ['5501'], reportSeq: '6601' });
    expect(json.data.plan.targetReportSeqList).toEqual(['6601']);
    expect(json.data.plan.targetSummary[0].studentKey).toBe('77001');
    expect(json.data.writesAttempted).toBe(0);
    expect(alim.paths.some((p) => p.includes('target_report_seq_list=6601'))).toBe(true);
    // The parent's phone stays out of CLI output; only the 0600 --out plan file keeps the raw target for send.
    expect(plan.stdout).not.toContain('parent_phone');
    const outPath = join(storeDir, 'plan.json');
    const saved = await runCli(
      ['alimtalk', 'plan', '--date', date, '--student', '77001', '--out', outPath, '--store-dir', storeDir],
      overrides,
    );
    expect(saved.stdout).not.toContain('000-0000-0000');
    expect(JSON.parse(readFileSync(outPath, 'utf8')).sendPayload.targetData[0].parent_phone).toBe('000-0000-0000');
  });

  test('a student or record key as --target refuses alimtalk_target_not_found (invalid_input)', async () => {
    const storeDir = makeTempStore();
    const { overrides } = base(storeDir);
    const res = await runCli(['alimtalk', 'plan', '--date', date, '--target', '5501', '--store-dir', storeDir], overrides);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    const json = JSON.parse(res.stdout);
    expect(json.reasonCode).toBe('alimtalk_target_not_found');
    expect(json.causeClass).toBe('invalid_input');
  });

  test('report_seq 0 refuses study_report_not_created before any Alimtalk read', async () => {
    const storeDir = makeTempStore();
    const { overrides, alim } = base(storeDir, '0');
    const res = await runCli(['alimtalk', 'plan', '--date', date, '--student', '77001', '--store-dir', storeDir], overrides);
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.causeClass).toBe('no_data');
    expect(json.reasonCode).toBe('study_report_not_created');
    expect(alim.paths).toHaveLength(0);
  });

  test('a send page naming another student, or none, refuses before any --out file is written', async () => {
    for (const pageStudent of [77009, null]) {
      const storeDir = makeTempStore();
      const { overrides } = base(storeDir, undefined, 0, pageStudent);
      const outPath = join(storeDir, 'plan.json');
      const res = await runCli(
        ['alimtalk', 'plan', '--date', date, '--student', '77001', '--out', outPath, '--store-dir', storeDir],
        overrides,
      );
      expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
      expect(JSON.parse(res.stdout).reasonCode).toBe('report_target_student_mismatch');
      expect(existsSync(outPath)).toBe(false);
    }
  });

  test('an already sent report refuses alimtalk_already_sent', async () => {
    const storeDir = makeTempStore();
    const { overrides } = base(storeDir, undefined, 70001);
    const res = await runCli(['alimtalk', 'plan', '--date', date, '--student', '77001', '--store-dir', storeDir], overrides);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(res.stdout).reasonCode).toBe('alimtalk_already_sent');
  });

  test('--student with --target, or without --date, refuses alimtalk_plan_invalid', async () => {
    const storeDir = makeTempStore();
    const { overrides, alim } = base(storeDir);
    const both = await runCli(
      ['alimtalk', 'plan', '--date', date, '--student', '77001', '--target', '6601', '--store-dir', storeDir],
      overrides,
    );
    expect(JSON.parse(both.stdout).reasonCode).toBe('alimtalk_plan_invalid');
    const noDate = await runCli(['alimtalk', 'plan', '--student', '77001', '--store-dir', storeDir], overrides);
    expect(JSON.parse(noDate.stdout).reasonCode).toBe('alimtalk_plan_invalid');
    expect(alim.paths).toHaveLength(0);
  });
});

describe('edu-ops report formative through the read guard (review 271 R1 finding 2)', () => {
  test('report formative sends the vendor report request as a read and writes the printed type input with the LMS class key', async () => {
    const storeDir = makeTempStore();
    const { transport, requests } = createFakeLmsTransport();
    const out = join(storeDir, 'printed-input.json');
    const res = await runCli(['report', 'formative', '77001', '--testing-no', '6101', '--out', out], {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
    });
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout).data;
    expect(data).toMatchObject({ vendorReportType: 16, reportType: 'ganga', view: 'GaReportView', classNo: '4401' });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ reportType: 'ganga', keys: { testingNo: '6101', studentKey: '77001', classNo: '4401' } });
    const item = requests.find((r) => r.path.endsWith('TestpageSelectExServlet'));
    expect(JSON.parse(new URLSearchParams(item!.body).get('condition')!)).toEqual({
      testing_no: 6101, pri_no: 77001, student_name: 'Student Alpha', score: { create: 0 }, incorrect: { create: 0 }, similar: { create: 0 }, advance: { create: 0 }, report: { create: 1 },
    });
    expect(new URLSearchParams(requests.find((r) => r.path.endsWith('ReportViewServlet'))!.body).get('p_cls_no')).toBe('4401');
    // An existing --out is refused (never overwritten).
    const again = await runCli(['report', 'formative', '77001', '--testing-no', '6101', '--out', out], { storeDir, principal: PRINCIPAL, credential: syntheticCredential, transport });
    expect(JSON.parse(again.stdout).reasonCode).toBe('output_exists_or_unwritable');
  });
});
