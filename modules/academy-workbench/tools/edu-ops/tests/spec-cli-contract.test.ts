import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';

// Invented identities only; no network, LMS, live store or credential.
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
  /** AlimtalkList HTML to answer instead of the default synthetic table. */
  alimtalkListHtml?: string;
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

    if (parsed.pathname === '/servlet/controller.coursemanage.TextBookManageServlet' && reqCmd === 'getCourseBookReport') {
      const blocks: Record<string, Array<Record<string, string>>> = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`block${i + 1}`, [{ '1': `synthetic-${i + 1}` }]]));
      blocks.block1 = [{ '1': 'Synthetic Book', '4': 'Student Alpha' }];
      return new Response('<body>SERVER_RET = OK<BR>' + JSON.stringify(blocks) + '<END_DATA></body>');
    }
    if (parsed.pathname === '/servlet/controller.common.ReportViewServlet') {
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
      if (options?.alimtalkListHtml !== undefined) {
        return new Response(options.alimtalkListHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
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
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-spec-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// spec: specs/edu-ops/cli-and-cache.md#R1
describe('edu_ops_r1_cli_contract_and_exit_codes', () => {
  test('JSON on stdout, refusal objects with exit 2, no-credential unavailable with exit 3, table format', async () => {
    const storeDir = makeTempStore();
    const lockPath = join(storeDir, 'account.lock');
    writeFileSync(lockPath, '');

    const ver = await runCli(['--version']);
    expect(ver.exitCode).toBe(0);
    const verJson = JSON.parse(ver.stdout);
    expect(verJson.ok).toBe(true);
    expect(verJson.status).toBe('ok');

    const doc = await runCli(['doctor', '--store-dir', storeDir], { lockPath, env: {}, sessionCachePath: join(storeDir, 'session.json') });
    expect(doc.exitCode).toBe(0);
    expect(JSON.parse(doc.stdout).cache.lmsCalls).toBe(0);

    // exit 2: input refusals are machine-readable objects
    for (const [argv, code] of [
      [['doctor', '--no-such-flag', '--store-dir', storeDir], 'unknown_flag'],
      [['no-such-command', '--store-dir', storeDir], 'unknown_command'],
      [['doctor', 'extra', '--store-dir', storeDir], 'unexpected_positional_arguments'],
    ] as const) {
      const res = await runCli([...argv]);
      expect(res.exitCode).toBe(2);
      const j = JSON.parse(res.stdout);
      expect(j).toMatchObject({ ok: false, status: 'refused', exitCode: 2, reasonCode: code });
      expect(typeof j.causeClass).toBe('string');
      expect(Array.isArray(j.checked)).toBe(true);
      expect(typeof j.nextAction).toBe('string');
    }

    // exit 3: an upstream that fails is unavailable, with zero data leaked
    const failing: SourceTransport = async () => {
      throw new Error('synthetic_upstream_down');
    };
    const down = await runCli(['student', 'list', '--store-dir', storeDir], {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport: failing,
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    });
    expect(down.exitCode).toBe(3);
    expect(JSON.parse(down.stdout)).toMatchObject({ ok: false, status: 'unavailable', exitCode: 3, causeClass: 'system_error', reasonCode: 'academy_transport_failed', checked: ['edu-ops'], nextAction: 'Inspect edu-ops doctor output and resolve the runtime condition before retrying.' });

    // --format table is compact Markdown, not JSON
    const { transport } = createFakeLmsTransport();
    const table = await runCli(['alimtalk', 'list', '77001', '--format', 'table', '--store-dir', storeDir], {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    });
    expect(table.exitCode).toBe(0);
    expect(table.stdout).toMatch(/^# edu-ops alimtalk list \[tier=.*\]\n\n\| .+ \|\n\| ---.*\|\n\| .+ \|\n$/);
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R10
// The live AlimtalkList row layout (observed 2026-12-16 in the read cache): cells[2] is the masked recipient phone,
// cells[3] the template title; no cell carries a delivery state and a delivered row has no cancel control.
describe('alimtalk list reads the live row layout without storing the masked phone', () => {
  test('template_kind is the title cell, the state comes from the row, the phone cell is never kept', async () => {
    const storeDir = makeTempStore();
    const html =
      '<html><body><table><tr><th>No</th><th>Student</th><th>Phone</th><th>Template</th><th>Sender</th><th>Sent</th></tr>' +
      "<tr><td>500101</td><td>Student A</td><td>0100000----</td><td>스터디 리포트</td><td>Teacher T1</td><td>2026-10-15 17:38</td></tr>" +
      '<tr><td>500102</td><td>Student B</td><td>0100000----</td><td>스터디 리포트</td><td>Teacher T1</td><td>2026-10-15 21:00 예약</td><td><button onclick="cancelAlimtalk(500102)">취소</button></td></tr>' +
      '<tr><td>500103</td><td>Student C</td><td>0100000----</td><td>스터디 리포트</td><td>Teacher T1</td><td>2026-10-15 20:00 예약취소</td></tr>' +
      '</table></body></html>';
    const { transport } = createFakeLmsTransport({ alimtalkListHtml: html });
    const res = await runCli(['alimtalk', 'list', '77001', '--store-dir', storeDir], {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => Date.parse('2026-10-15T13:00:00Z'),
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain('0100000');
    const rows = JSON.parse(res.stdout).data.rows as Array<Record<string, unknown>>;
    expect(rows.map(r => [r.alim_key, r.template_kind, r.status, r.is_reserve])).toEqual([
      ['500101', '스터디 리포트', 'sent', false],
      ['500102', '스터디 리포트', 'scheduled', true],
      ['500103', '스터디 리포트', 'cancelled', false],
    ]);
  });
});

// spec: specs/edu-ops/cli-and-cache.md#R3
describe('edu_ops_r3_read_parity_across_twelve_domains', () => {
  test('the twelve read domains answer exit 0 with the governed behaviours', async () => {
    const storeDir = makeTempStore();
    const { transport, requests } = createFakeLmsTransport({ colleagueDayRecordDenied: true });
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential: syntheticCredential,
      transport,
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    };
    const run = async (argv: string[]) => {
      const res = await runCli([...argv, '--store-dir', storeDir], o);
      expect({ argv, exit: res.exitCode }).toEqual({ argv, exit: 0 });
      return JSON.parse(res.stdout);
    };

    const student = await run(['student', 'list']);
    expect(student.data.students[0].user_jumin).toBeUndefined();

    const tb = await run(['textbook-results', '77001']);
    expect(tb.data.sections[0].correctCount).toBe(2);
    expect(tb.data.sections[0].wrongOrdinals).toEqual(['2']);

    const assess = await run(['assessments', '77001']);
    expect(assess.ok).toBe(true);
    expect(JSON.stringify(assess.data)).toContain('1005');

    const paper = await run(['paper', 'show', '--paper-no', '4001']);
    expect(paper.data.examList).toHaveLength(2);

    const items = await run(['items', '1234567']);
    expect(items.data.answers[0].cardUrl).toContain('1234567-examcard-obj.png');

    const catalog = await run(['catalog', '--school-level', 'middle']);
    expect(catalog.ok).toBe(true);

    const ps = await run(['prestudy', '--prestudy-key', '81001']);
    expect(ps.data.videoExpired).toBe(true);
    expect(ps.data.aiReport).not.toBeNull();

    const dr = await run(['dailyrecord', 'get', '77001', '--date', '2026-10-14']);
    const fields = dr.data.records[0].fields as Array<{ field: string; value: string | null }>;
    expect(fields.find((f) => f.field === 'previousHomeworkAssessment')?.value).toBe('90%');

    const colleague = await run(['dailyrecord', 'get', '77001', '--date', '2026-10-14', '--teacher', '99002']);
    expect(colleague.data.records[0].causeClass).toBe('permission_block');

    const cism = await run(['cism', 'get', '--date', '2026-10-15', '--teacher', '99002']);
    expect(cism.data.teacherKey).toBe('99002');

    const att = await run(['attendance', '--date', '2026-10-15']);
    expect(att.data.rows).toHaveLength(1);

    const alim = await run(['alimtalk', 'list', '77001']);
    expect(alim.ok).toBe(true);

    const brief = await run(['brief', '77001']);
    expect(brief.cache.lmsCalls).toBe(0);

    const book = await run(['report', 'book', '77001', '--course-key', '3001', '--book-no', '501']);
    for (let i = 1; i <= 12; i++) {
      expect(book.data.raw[`block${i}`]).toEqual(i === 1 ? [{ '1': 'Synthetic Book', '4': 'Student Alpha' }] : [{ '1': `synthetic-${i}` }]);
    }
    const views: Array<[string, string[]]> = [
      ...['DiagReportView', 'FaView', 'GaReportView', 'NaScoreResultView'].map((view): [string, string[]] => [view, ['testingNo=6101', 'studentKey=77001', 'classNo=0']]),
      ['NewStudentReportView', ['paperNo=4001', 'applyCode=synthetic', 'collegeKey=88001']],
      ['SmartBookReportView', ['bookCode=synthetic', 'studentKey=77001']],
    ];
    for (const [view, params] of views) {
      const before = requests.length;
      const report = await run(['report', 'official', '--view', view, ...params.flatMap((p) => ['--param', p])]);
      expect(report.data).toMatchObject({ view, report: { block2: [{ '1': '1' }] } });
      const sent = requests.slice(before).filter((r) => r.path.endsWith('ReportViewServlet'));
      expect(sent).toHaveLength(1);
      expect(new URLSearchParams(sent[0]!.body).get('p_process')).toBe(view);
    }
    expect(requests.filter((r) => r.path.endsWith('TextBookManageServlet') && new URLSearchParams(r.body).get('reqCmd') === 'getCourseBookReport')).toHaveLength(1);
    // Every read above was a read (no write route reached).
    expect(requests.length).toBe(88);
    expect(requests.some((r) => r.path.includes('Save'))).toBe(false);
  });
});
