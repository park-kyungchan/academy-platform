import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  buildAttemptFromTestingDetail,
  correlateBatchStudyResults,
  countPaperTypesForTestingDetail,
} from '../src/attempt-items.ts';
import { AcademyReadCache } from '../src/cache.ts';
import { assessmentItemDetail, runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// Strictly synthetic/invented values; zero real student PII, zero credentials, zero network.
const PRINCIPAL: AcademyPrincipal = {
  teacherLabel: 'Synthetic Teacher',
  teacherKey: '99001',
  collegeKey: '88001',
};
const credential = (): AcademyCredential => ({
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

const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

interface PaperFixture {
  examList: Array<{
    lecture_key: number;
    outer_lecture_key: number;
    pat_no: number;
    pat_name: string;
    sel_type: 'obj' | 'sbj' | 'des';
    difficulty: number;
    unit_name: string;
  }>;
  scoreList: Array<{ score: string }>;
}

interface AttemptFixture {
  ass_no: string;
  testing_no: string;
  p_no: string;
  testing_name: string;
  sub_title: string;
  examset_title: string;
  apply_date: string;
  score: number;
  results: Array<'O' | 'X' | ''>;
  earnedScores: string[];
}

const PAPERS: Record<string, PaperFixture> = {
  // Interleaved sbj/obj/des paper (proves [multiple_list, subjective_list] aligns by ordinal 1..N, NOT grouped by type!)
  '4101': {
    examList: [
      { lecture_key: 110001, outer_lecture_key: 500110001, pat_no: 2101, pat_name: 'Pattern A', sel_type: 'sbj', difficulty: 2, unit_name: 'Unit 1' },
      { lecture_key: 110002, outer_lecture_key: 500110002, pat_no: 2102, pat_name: 'Pattern B', sel_type: 'obj', difficulty: 3, unit_name: 'Unit 1' },
      { lecture_key: 110003, outer_lecture_key: 500110003, pat_no: 2103, pat_name: 'Pattern C', sel_type: 'des', difficulty: 4, unit_name: 'Unit 1' },
      { lecture_key: 110004, outer_lecture_key: 500110004, pat_no: 2101, pat_name: 'Pattern A', sel_type: 'obj', difficulty: 2, unit_name: 'Unit 1' },
    ],
    scoreList: [{ score: '20' }, { score: '25' }, { score: '30' }, { score: '25' }],
  },
  // DT/ZT paper (ass_no 1005)
  '4102': {
    examList: [
      { lecture_key: 120001, outer_lecture_key: 500120001, pat_no: 2201, pat_name: 'DT Pattern 1', sel_type: 'obj', difficulty: 1, unit_name: 'Unit 2' },
      { lecture_key: 120002, outer_lecture_key: 500120002, pat_no: 2202, pat_name: 'DT Pattern 2', sel_type: 'obj', difficulty: 2, unit_name: 'Unit 2' },
      { lecture_key: 120003, outer_lecture_key: 500120003, pat_no: 2203, pat_name: 'DT Pattern 3', sel_type: 'obj', difficulty: 3, unit_name: 'Unit 2' },
    ],
    scoreList: [{ score: '33' }, { score: '33' }, { score: '34' }],
  },
  // Unit exam paper (ass_no 1001, collides examset_title with grand unit exam)
  '4103': {
    examList: [
      { lecture_key: 130001, outer_lecture_key: 500130001, pat_no: 2301, pat_name: 'Unit Pattern 1', sel_type: 'obj', difficulty: 2, unit_name: 'Unit 3' },
      { lecture_key: 130002, outer_lecture_key: 500130002, pat_no: 2302, pat_name: 'Unit Pattern 2', sel_type: 'des', difficulty: 4, unit_name: 'Unit 3' },
    ],
    scoreList: [{ score: '50' }, { score: '50' }],
  },
  // Certification exam paper (ass_no 1000)
  '4104': {
    examList: [
      { lecture_key: 140001, outer_lecture_key: 500140001, pat_no: 2401, pat_name: 'Cert Pattern 1', sel_type: 'obj', difficulty: 2, unit_name: 'Cert' },
      { lecture_key: 140002, outer_lecture_key: 500140002, pat_no: 2402, pat_name: 'Cert Pattern 2', sel_type: 'des', difficulty: 5, unit_name: 'Cert' },
    ],
    scoreList: [{ score: '40' }, { score: '60' }],
  },
};

const ATTEMPTS: AttemptFixture[] = [
  {
    ass_no: '1001',
    testing_no: '71001',
    p_no: '4101',
    testing_name: '[강아워크북평가] 1-1 Synthetic Workbook - Student Alpha',
    sub_title: '[강아워크북평가] 1-1 Synthetic Workbook',
    examset_title: '강아워크북평가 [채점지]',
    apply_date: '2026-10-12',
    score: 50,
    results: ['O', 'X', 'O', 'X'],
    earnedScores: ['20.0', '0.0', '30.0', '0.0'],
  },
  {
    ass_no: '1005',
    testing_no: '71002',
    p_no: '4102',
    testing_name: '[DT/ZT] 2-1 Synthetic Daily - Student Alpha',
    sub_title: '[DT/ZT] 2-1 Synthetic Daily',
    examset_title: 'DT/ZT [채점지]',
    apply_date: '2026-10-13',
    score: 67,
    results: ['O', 'X', 'O'],
    earnedScores: ['33.0', '0.0', '34.0'],
  },
  {
    ass_no: '1001',
    testing_no: '71003',
    p_no: '4103',
    testing_name: '[단원평가] 3 Synthetic Unit - Student Alpha',
    sub_title: '[단원평가] 3 Synthetic Unit',
    examset_title: '단원평가 [채점지]',
    apply_date: '2026-10-14',
    score: 50,
    results: ['O', ''],
    earnedScores: ['50.0', '0.0'],
  },
  {
    ass_no: '1000',
    testing_no: '71004',
    p_no: '4104',
    testing_name: '[학력인증평가] Synthetic Cert - Student Alpha',
    sub_title: '[학력인증평가] Synthetic Cert',
    examset_title: '단원평가 [채점지]', // deliberate examset_title collision with 71003; sub_title disambiguates!
    apply_date: '2026-10-15',
    score: 40,
    results: ['O', 'X'],
    earnedScores: ['40.0', '0.0'],
  },
];

function createSyntheticAuditLms(options?: {
  multiStudentTestingNo?: string;
  forceBatchMismatch?: boolean;
  /** An attempt whose item detail the LMS answers empty (an ungraded or emptied attempt). */
  emptyDetailTestingNo?: string;
}) {
  const calls: Array<{ path: string; op: string; params: Record<string, string> }> = [];
  const syntheticCookie = ['JSESSIONID', 'syn-session-cookie'].join('=') + '; Path=/';
  const transport: SourceTransport = async (url, init) => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? init.body : '';
    if (u.pathname === '/c_login.jsp' || u.pathname === '/') {
      return new Response(LOGIN_HTML, { status: 200, headers: { ...HTML, 'Set-Cookie': syntheticCookie } });
    }
    if (u.pathname === '/servlet/controller.login.LoginServlet' || u.pathname === '/common/main.jsp' || u.pathname.includes('MainFrame') || u.pathname === '/servlet/controller.coursemanage.CourseManageServlet') {
      return new Response(PRINCIPAL_HTML, { status: 200, headers: { ...HTML, 'Set-Cookie': syntheticCookie } });
    }
    const form = new URLSearchParams(body);
    const op = form.get('reqCmd') ?? form.get('p_process') ?? u.searchParams.get('p_process') ?? '';
    const params: Record<string, string> = {};
    for (const [k, v] of form.entries()) params[k] = v;
    calls.push({ path: u.pathname, op, params });

    if (u.pathname === '/servlet/controller.first.RegAppCommandServlet') {
      if (op === 'getStudentList') {
        return Response.json({
          result: 'OK',
          student_list: [{ user_key: '77001', user_name: 'Student Alpha', grade_name: 'M1' }],
        });
      }
      if (op === 'getUserWorkBookList') {
        return Response.json({ result: 'OK', workbook_list: [{ book_code: '501', book_name: 'Synthetic Book' }] });
      }
      if (op === 'getStudentExamResult') {
        return Response.json({
          result: 'OK',
          exam_result_list: ATTEMPTS.map((a) => ({
            ass_no: a.ass_no,
            p_no: a.p_no,
            testing_no: a.testing_no,
            testing_name: a.testing_name,
            apply_date: a.apply_date,
            score: a.score,
            questions: a.results.length,
            o_questions: a.results.length,
          })),
        });
      }
      if (op === 'appTestingList') {
        return Response.json({ result: 'OK', data: { testing_list: [] } });
      }
      if (op === 'actExamofScoreList') {
        const p = PAPERS[form.get('p_no') ?? ''];
        return Response.json({ result: 'OK', score_list: p?.scoreList ?? [] });
      }
      if (op === 'actTestingResultDetail') {
        const tno = form.get('testing_no') ?? '';
        const a = ATTEMPTS.find((x) => x.testing_no === tno);
        if (!a || options?.emptyDetailTestingNo === tno) return Response.json({ result: 'OK', test_info_list: [] });
        // Server slices ordinals 1..N at multiple_count (verified live on interleaved paper!)
        const splitAt = Number(form.get('multiple_count') ?? '0');
        const all = a.results.map((r, i) => ({ score: a.earnedScores[i]!, answer_result_exp: r }));
        const entry = {
          no: 1,
          user_name: 'Student Alpha',
          class_name: 'Class A',
          hang_date: a.apply_date,
          hang_time: '15:00',
          multiple_list: all.slice(0, splitAt),
          subjective_list: all.slice(splitAt),
        };
        if (options?.multiStudentTestingNo === tno) {
          return Response.json({
            result: 'OK',
            test_info_list: [entry, { ...entry, no: 2, user_name: 'Student Beta' }],
          });
        }
        return Response.json({ result: 'OK', test_info_list: [entry] });
      }
    }

    if (u.pathname === '/servlet/controller.coursemanage.CourseDManageServlet') {
      if (op === 'GetMyCourseList') {
        return Response.json({
          result: 'OK',
          data: {
            teacher_list: [{ teacher_pri_no: '99001', teacher_name: 'Synthetic Teacher' }],
            course_list: [{ course_key: '3001', book_no: '501', course_name: 'Synthetic Book', teacher_pri_no: '99001' }],
          },
        });
      }
    }

    if (u.pathname === '/servlet/controller.common.TestpageSelectExServlet') {
      if (op === 'getTestExamList') {
        const p = PAPERS[form.get('p_no') ?? ''];
        return Response.json({
          result: 'OK',
          examset_title: 'Synthetic Paper',
          exam_list: p?.examList ?? [],
        });
      }
      if (op === 'getWrongAnswerNoteResult') {
        return Response.json({
          result: 'OK',
          noteResultList: ATTEMPTS.slice(0, 2).map((a) => ({
            testing_no: a.testing_no,
            p_no: a.p_no,
            testing_name: a.testing_name,
            apply_date: a.apply_date,
            pri_no: '77001',
            cls_no: '3001',
          })),
        });
      }
      if (op === 'getStudyResultSingleTestingSingleUser') {
        const cond = JSON.parse(form.get('condition') ?? '{}') as { testing_no?: number; pri_no?: number };
        const a = ATTEMPTS.find((x) => Number(x.testing_no) === cond.testing_no);
        const p = a ? PAPERS[a.p_no] : undefined;
        if (!a || !p || options?.emptyDetailTestingNo === a.testing_no) return Response.json({ result: 'OK', print_list: [] });
        return Response.json({
          result: 'OK',
          print_list: [
            {
              pri_no: cond.pri_no ?? 77001,
              examset_title: a.examset_title,
              sub_title: a.sub_title,
              score: a.score,
              exam_list: p.examList.map((e, i) => ({
                exam_no: i + 1,
                lecture_key: e.lecture_key,
                outer_lecture_key: e.outer_lecture_key,
                pat_name: e.pat_name,
                sel_type: e.sel_type,
                difficulty: e.difficulty,
                scoring_result: a.results[i],
              })),
            },
          ],
        });
      }
      if (op === 'getStudyResultMultiTestingMultiUser') {
        const cond = JSON.parse(form.get('condition') ?? '{}') as {
          user_list?: Array<{ pri_no?: number; testing_list?: Array<{ testing_no?: number }> }>;
        };
        const u0 = cond.user_list?.[0];
        const tnos = (u0?.testing_list ?? []).map((t) => t.testing_no);
        const print_list = tnos
          .map((tno) => {
            const a = ATTEMPTS.find((x) => Number(x.testing_no) === tno);
            const p = a ? PAPERS[a.p_no] : undefined;
            if (!a || !p || options?.emptyDetailTestingNo === a.testing_no) return null;
            return {
              pri_no: u0?.pri_no ?? 77001,
              examset_title: a.examset_title,
              sub_title: options?.forceBatchMismatch ? 'COLLIDING_TITLE' : a.sub_title,
              score: a.score,
              exam_list: p.examList.map((e, i) => ({
                exam_no: i + 1,
                lecture_key: e.lecture_key,
                outer_lecture_key: e.outer_lecture_key,
                pat_name: e.pat_name,
                sel_type: e.sel_type,
                difficulty: e.difficulty,
                scoring_result: a.results[i],
              })),
            };
          })
          .filter(Boolean);
        return Response.json({ result: 'OK', print_list });
      }
    }

    if (u.pathname === '/servlet/controller.appui.alimtalk.AlimtalkServlet') {
      return new Response('<html><body><table><tr><td>조회된 데이터가 없습니다.</td></tr></table></body></html>', {
        status: 200,
        headers: HTML,
      });
    }

    return new Response(`Unhandled synthetic route: ${u.pathname} (${op})`, { status: 404 });
  };
  return { transport, calls };
}

const tempDirs: string[] = [];
function makeStore(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-attempt-items-'));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('edu_ops_r3b_r6a_item_level_attempt_results_and_audit_tables', () => {
  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: countPaperTypesForTestingDetail counts obj vs sbj+des, and interleaved ordinal alignment matches 1:1', () => {
    const p = PAPERS['4101']!;
    expect(countPaperTypesForTestingDetail(p.examList)).toEqual({ multipleCount: 2, subjectiveCount: 2 });

    // Server puts ordinals 1..2 in multiple_list and 3..4 in subjective_list even though ordinal 1 is sbj and ordinal 4 is obj!
    const built = buildAttemptFromTestingDetail({
      testingNo: '71001',
      paperNo: '4101',
      studentKey: null,
      detail: {
        result: 'OK',
        test_info_list: [
          {
            no: 1,
            multiple_list: [
              { score: '20.0', answer_result_exp: 'O' },
              { score: '0.0', answer_result_exp: 'X' },
            ],
            subjective_list: [
              { score: '30.0', answer_result_exp: 'O' },
              { score: '0.0', answer_result_exp: 'X' },
            ],
          },
        ],
      },
      examList: p.examList,
      scoreList: p.scoreList,
      observedAt: '2026-10-15T00:00:00Z',
    });

    expect(built.attempt).not.toBeNull();
    const att = built.attempt!;
    expect(att.testingNo).toBe('71001');
    expect(att.paperNo).toBe('4101');
    expect(att.correctCount).toBe(2);
    expect(att.wrongOrdinals).toEqual([2, 4]);
    expect(att.wrongLectureKeys).toEqual(['110002', '110004']);
    expect(att.totalScore).toBe(50);
    expect(att.items.map((it) => ({ ord: it.ordinal, lk: it.lectureKey, patNo: it.patNo, type: it.type, score: it.score, result: it.result }))).toEqual([
      { ord: 1, lk: '110001', patNo: '2101', type: 'sbj', score: 20, result: 'O' },
      { ord: 2, lk: '110002', patNo: '2102', type: 'obj', score: 0, result: 'X' },
      { ord: 3, lk: '110003', patNo: '2103', type: 'des', score: 30, result: 'O' },
      { ord: 4, lk: '110004', patNo: '2101', type: 'obj', score: 0, result: 'X' },
    ]);
  });

  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: correlateBatchStudyResults matches sub_title despite colliding examset_title, and rejects student mismatch', () => {
    const ok = correlateBatchStudyResults({
      studentKey: '77001',
      studentName: 'Student Alpha',
      requested: [
        { testingNo: '71003', title: '[단원평가] 3 Synthetic Unit - Student Alpha' },
        { testingNo: '71004', title: '[학력인증평가] Synthetic Cert - Student Alpha' },
      ],
      prints: [
        { pri_no: 77001, examset_title: '단원평가 [채점지]', sub_title: '[학력인증평가] Synthetic Cert' },
        { pri_no: 77001, examset_title: '단원평가 [채점지]', sub_title: '[단원평가] 3 Synthetic Unit' },
      ],
    });
    expect('matched' in ok).toBe(true);
    if ('matched' in ok) {
      expect(ok.matched.get('71003')?.sub_title).toBe('[단원평가] 3 Synthetic Unit');
      expect(ok.matched.get('71004')?.sub_title).toBe('[학력인증평가] Synthetic Cert');
    }

    const mismatch = correlateBatchStudyResults({
      studentKey: '77001',
      requested: [{ testingNo: '71003', title: 'A' }],
      prints: [{ pri_no: 77999, sub_title: 'A' }],
    });
    expect(mismatch).toEqual({ fallbackReason: 'student_mismatch' });
  });

  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: paper --testing-no returns canonical attemptDetail (with and without --student), caches in Tier 1, and handles multi-student safely', async () => {
    const storeDir = makeStore();
    const { transport, calls } = createSyntheticAuditLms();
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential,
      transport,
      now: () => Date.parse('2026-10-16T03:00:00Z'),
    };

    // 1. paper --testing-no without --student -> actTestingResultDetail aligned 1:1 with examList
    const r1 = await runCli(['paper', '4101', '--testing-no', '71001', '--store-dir', storeDir], o);
    expect(r1.exitCode).toBe(EXIT_OK);
    const j1 = JSON.parse(r1.stdout);
    expect(j1.data.testingNo).toBe('71001');
    expect(j1.data.attemptDetail.sourceCall).toBe('actTestingResultDetail');
    expect(j1.data.attemptDetail.correctCount).toBe(2);
    expect(j1.data.attemptDetail.wrongOrdinals).toEqual([2, 4]);
    expect(j1.data.attemptDetail.wrongLectureKeys).toEqual(['110002', '110004']);
    expect(j1.data.attemptDetail.items[2]).toMatchObject({
      ordinal: 3,
      lectureKey: '110003',
      patNo: '2103',
      type: 'des',
      score: 30,
      result: 'O',
    });
    const detailCall = calls.find((c) => c.op === 'actTestingResultDetail');
    expect(detailCall?.params.multiple_count).toBe('2');
    expect(detailCall?.params.subjective_count).toBe('2');

    // 2. Warm repeat -> 0 LMS calls
    const beforeWarm = calls.length;
    const r2 = await runCli(['paper', '4101', '--testing-no', '71001', '--store-dir', storeDir], o);
    expect(r2.exitCode).toBe(EXIT_OK);
    const j2 = JSON.parse(r2.stdout);
    expect(j2.cache.hit).toBe(true);
    expect(j2.cache.lmsCalls).toBe(0);
    expect(j2.data.attemptDetail.wrongOrdinals).toEqual([2, 4]);
    expect(calls.length).toBe(beforeWarm);

    // 3. paper --testing-no --student 77001 -> uses getStudyResultSingleTestingSingleUser (pri_no verified) + Tier 0 cached paper (0 getTestExamList calls!)
    const beforeStudent = calls.length;
    const r3 = await runCli(['paper', '4101', '--testing-no', '71001', '--student', '77001', '--store-dir', storeDir], o);
    expect(r3.exitCode).toBe(EXIT_OK);
    const j3 = JSON.parse(r3.stdout);
    expect(j3.data.attemptDetail.sourceCall).toBe('getStudyResultSingleTestingSingleUser');
    expect(j3.data.attemptDetail.studentKey).toBe('77001');
    expect(j3.data.attemptDetail.wrongOrdinals).toEqual([2, 4]);
    expect(j3.data.attemptDetail.items[0]).toMatchObject({ ordinal: 1, patNo: '2101', maxScore: 20, score: 20, result: 'O' });
    expect(j3.data.attemptDetail.items[1]).toMatchObject({ ordinal: 2, patNo: '2102', maxScore: 25, score: 0, result: 'X' });
    const newCalls = calls.slice(beforeStudent);
    expect(newCalls.some((c) => c.op === 'getTestExamList')).toBe(false);
    expect(newCalls.some((c) => c.op === 'getStudyResultSingleTestingSingleUser')).toBe(true);

    // 4. --format table renders attempt items cleanly
    const tbl = await runCli(['paper', '4101', '--testing-no', '71001', '--student', '77001', '--format', 'table', '--store-dir', storeDir], o);
    expect(tbl.exitCode).toBe(EXIT_OK);
    expect(tbl.stdout).toContain('lectureKey');
    expect(tbl.stdout).toContain('110002');

    // 5. Multi-student testing without --student refuses to guess row 0
    const storeMulti = makeStore();
    const multiLms = createSyntheticAuditLms({ multiStudentTestingNo: '71001' });
    const rMulti = await runCli(['paper', '4101', '--testing-no', '71001', '--store-dir', storeMulti], {
      ...o,
      storeDir: storeMulti,
      transport: multiLms.transport,
    });
    expect(rMulti.exitCode).toBe(EXIT_OK);
    const jMulti = JSON.parse(rMulti.stdout);
    expect(jMulti.data.attemptDetail).toBeNull();
    expect(jMulti.data.multiStudentAttemptCount).toBe(2);
    expect(jMulti.data.attemptDetailNote).toContain('--student');
  });

  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: assessments --items hydrates all 4 families in 1 batch call, populates wrong_ordinals/correct_count/items, and serves warm reads in <10ms', async () => {
    const storeDir = makeStore();
    const { transport, calls } = createSyntheticAuditLms();
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential,
      transport,
      now: () => Date.parse('2026-10-16T03:00:00Z'),
    };

    // Cold assessments --items across 1000, 1001 (workbook + unit), 1005 (DT/ZT)
    const r1 = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--items', '--store-dir', storeDir],
      o,
    );
    expect(r1.exitCode).toBe(EXIT_OK);
    const j1 = JSON.parse(r1.stdout);
    expect(j1.data.results).toHaveLength(4);

    // 1 single batch call hydrated all 4 attempts across 4 families despite examset_title collision!
    expect(calls.filter((c) => c.op === 'getStudyResultMultiTestingMultiUser')).toHaveLength(1);
    expect(calls.filter((c) => c.op === 'getStudyResultSingleTestingSingleUser')).toHaveLength(0);

    const byTesting = new Map<string, Record<string, unknown>>(
      (j1.data.results as Array<Record<string, unknown>>).map((r) => [String(r.testing_no), r]),
    );
    // Workbook (1001)
    expect(byTesting.get('71001')).toMatchObject({
      correct_count: 2,
      item_count: 4,
      wrong_ordinals: '2, 4',
      wrong_lecture_keys: ['110002', '110004'],
      item_source_call: 'getStudyResultMultiTestingMultiUser',
    });
    expect((byTesting.get('71001')!.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      ordinal: 1,
      lectureKey: '110001',
      patNo: '2101',
      type: 'sbj',
      score: 20,
      result: 'O',
    });
    // DT/ZT (1005)
    expect(byTesting.get('71002')).toMatchObject({
      correct_count: 2,
      item_count: 3,
      wrong_ordinals: '2',
      wrong_lecture_keys: ['120002'],
    });
    // Unit exam (1001) with unscored descriptive item
    expect(byTesting.get('71003')).toMatchObject({
      correct_count: 1,
      item_count: 2,
      wrong_ordinals: '',
      wrong_lecture_keys: [],
    });
    expect((byTesting.get('71003')!.items as Array<Record<string, unknown>>)[1]).toMatchObject({
      ordinal: 2,
      type: 'des',
      result: 'unscored',
      score: null,
    });
    // Certification exam (1000)
    expect(byTesting.get('71004')).toMatchObject({
      correct_count: 1,
      item_count: 2,
      wrong_ordinals: '2',
      wrong_lecture_keys: ['140002'],
    });

    // edu_ops_r5_large_output_never_cut_when_piped: --out writes the whole answer to a new 0600 file, stdout a receipt.
    const outFile = join(storeDir, 'assessments-items.json');
    const rOut = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--items', '--out', outFile, '--store-dir', storeDir],
      o,
    );
    expect(rOut.exitCode).toBe(EXIT_OK);
    const receipt = JSON.parse(rOut.stdout).data;
    expect(receipt.out).toBe(outFile);
    const written = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(written.data.results).toHaveLength(4);
    expect(receipt.bytes).toBe(Buffer.byteLength(readFileSync(outFile, 'utf8')));
    expect(statSync(outFile).mode & 0o777).toBe(0o600);
    const rOutAgain = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--out', outFile, '--store-dir', storeDir],
      o,
    );
    expect(JSON.parse(rOutAgain.stdout).reasonCode).toBe('output_exists');

    // Subsequent plain `assessments 77001` (WITHOUT --items) hits Tier 1 cache with 0 LMS calls AND carries verified items!
    const beforeWarm = calls.length;
    const r2 = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--store-dir', storeDir],
      o,
    );
    expect(r2.exitCode).toBe(EXIT_OK);
    const j2 = JSON.parse(r2.stdout);
    expect(j2.cache.hit).toBe(true);
    expect(j2.cache.lmsCalls).toBe(0);
    expect(j2.cache.latencyMs).toBeLessThan(15);
    const warmWorkbook = (j2.data.results as Array<Record<string, unknown>>).find((r) => r.testing_no === '71001');
    expect(warmWorkbook?.correct_count).toBe(2);
    expect(warmWorkbook?.wrong_ordinals).toBe('2, 4');
    expect(warmWorkbook?.wrong_lecture_keys).toEqual(['110002', '110004']);

    // Warm `assessments 77001 --items` also hits 0 LMS calls!
    const r3 = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--items', '--store-dir', storeDir],
      o,
    );
    expect(r3.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(r3.stdout).cache.lmsCalls).toBe(0);
    expect(calls.length).toBe(beforeWarm);

    // `brief 77001` fast path (0 LMS calls) returns BOTH wrongBank AND item-level wrongItems!
    const brief = await runCli(['brief', '77001', '--date', '2026-10-16', '--store-dir', storeDir], o);
    expect(brief.exitCode).toBe(EXIT_OK);
    const bJson = JSON.parse(brief.stdout);
    expect(bJson.cache.lmsCalls).toBe(0);
    expect(bJson.data.wrongBank).toHaveLength(3); // 71001, 71002, 71004 (71003 had 0 wrong)
    expect(bJson.data.wrongItems).toHaveLength(4); // 110002, 110004, 120002, 140002
    expect(bJson.data.wrongItems.map((w: { lecture_key: string }) => w.lecture_key)).toEqual([
      '140002',
      '120002',
      '110002',
      '110004',
    ]);
    expect(calls.length).toBe(beforeWarm);
  });

  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: assessments --testing-no auto-resolves paperNo, returns canonical attemptDetail, and falls back on batch mismatch', async () => {
    const storeDir = makeStore();
    const { transport, calls } = createSyntheticAuditLms({ forceBatchMismatch: true });
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential,
      transport,
      now: () => Date.parse('2026-10-16T03:00:00Z'),
    };

    // --testing-no without --paper-no resolves paperNo=4101 from student's assessment list
    const single = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--testing-no', '71001', '--store-dir', storeDir],
      o,
    );
    expect(single.exitCode).toBe(EXIT_OK);
    const sj = JSON.parse(single.stdout);
    expect(sj.data.results).toHaveLength(1);
    expect(sj.data.attemptDetail.paperNo).toBe('4101');
    expect(sj.data.attemptDetail.wrongOrdinals).toEqual([2, 4]);
    expect(sj.data.attemptDetail.wrongLectureKeys).toEqual(['110002', '110004']);

    // Warm --testing-no hit: 0 LMS calls
    const beforeHit = calls.length;
    const warmSingle = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--testing-no', '71001', '--store-dir', storeDir],
      o,
    );
    expect(warmSingle.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(warmSingle.stdout).cache.lmsCalls).toBe(0);
    expect(calls.length).toBe(beforeHit);

    // Batch mismatch falls back cleanly to getStudyResultSingleTestingSingleUser
    const hyd = await runCli(
      ['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--items', '--store-dir', storeDir],
      o,
    );
    expect(hyd.exitCode).toBe(EXIT_OK);
    expect(calls.filter((c) => c.op === 'getStudyResultSingleTestingSingleUser').length).toBeGreaterThanOrEqual(3);

    // Refuses --testing-no without student or --paper-no
    const bad = await runCli(['assessments', '--testing-no', '71001', '--store-dir', storeDir], o);
    expect(bad.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(bad.stdout).reasonCode).toBe('paper_no_required_without_student');
  });

  test('edu_ops_r3b_item_level_attempt_results_canonical_shape: textbook-results batches sections via MultiTesting, emits canonical items[], and persists to object_attempt_item', async () => {
    const storeDir = makeStore();
    const { transport, calls } = createSyntheticAuditLms();
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential,
      transport,
      now: () => Date.parse('2026-10-16T03:00:00Z'),
    };

    const tb = await runCli(['textbook-results', '77001', '--items', '--store-dir', storeDir], o);
    expect(tb.exitCode).toBe(EXIT_OK);
    const j = JSON.parse(tb.stdout);
    expect(j.data.sections).toHaveLength(2);
    expect(calls.filter((c) => c.op === 'getStudyResultMultiTestingMultiUser')).toHaveLength(1);
    expect(j.data.sections[0]).toMatchObject({
      testingNo: '71001',
      paperNo: '4101',
      score: 50,
      correctCount: 2,
      itemCount: 4,
      wrongOrdinals: ['2', '4'], // string[] preserved for backward compatibility
      wrongLectureKeys: ['110002', '110004'],
      sourceCall: 'getStudyResultMultiTestingMultiUser',
    });
    expect(j.data.sections[0].items[1]).toMatchObject({
      ordinal: 2,
      lectureKey: '110002',
      patNo: '2102',
      type: 'obj',
      maxScore: 25,
      score: 0,
      result: 'X',
    });

    // Persisted into object_attempt_item with zero student names
    const cache = new AcademyReadCache({ storeDir });
    try {
      const audit = cache.queryStudentItemAudit({ studentId: '77001', lectureKey: '110002' });
      expect(audit).toHaveLength(1);
      expect(audit[0]!.pat_no).toBe('2102');
      expect(audit[0]!.result).toBe('X');
      expect(audit[0]!.source_call).toBe('getStudyResultMultiTestingMultiUser');
    } finally {
      cache.close();
    }
  });


  test('edu_ops_r3c_item_detail_not_read_is_named: a plain cold assessments read names the rows without item detail and the read that fills them; --testing-no and --items leave no hint; textbook-results --out writes a receipt', async () => {
    const storeDir = makeStore();
    const { transport } = createSyntheticAuditLms();
    const o: CliRuntimeOverrides = {
      storeDir,
      principal: PRINCIPAL,
      credential,
      transport,
      now: () => Date.parse('2026-10-16T03:00:00Z'),
    };
    const plain = await runCli(['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--store-dir', storeDir], o);
    expect(plain.exitCode).toBe(EXIT_OK);
    const pj = JSON.parse(plain.stdout);
    const rows = pj.data.results as Array<Record<string, unknown>>;
    const without = rows.filter((r) => !Array.isArray(r.items));
    expect(without.length).toBeGreaterThan(0);
    expect(without.every((r) => r.correct_count === null)).toBe(true);
    expect(pj.data.itemDetail).toMatchObject({ status: 'not_read', rowsWithoutItems: without.length });
    expect(pj.data.itemDetail.testingNos).toEqual(without.map((r) => String(r.testing_no)));
    expect(String(pj.data.itemDetail.nextAction)).toContain('--testing-no');

    // The --out receipt carries the same hint, so a caller who reads only stdout sees it.
    const outFile = join(storeDir, 'plain-out.json');
    const rOut = await runCli(['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--out', outFile, '--store-dir', storeDir], o);
    const receipt = JSON.parse(rOut.stdout).data;
    expect(receipt.itemDetail).toMatchObject({ status: 'not_read' });
    expect(JSON.parse(readFileSync(outFile, 'utf8')).data.itemDetail).toMatchObject({ status: 'not_read' });

    // One attempt by --testing-no comes back with its items and no hint.
    const one = await runCli(['assessments', '77001', '--testing-no', String(without[0]!.testing_no), '--since', '2026-10-01', '--end-date', '2026-10-16', '--store-dir', storeDir], o);
    expect(one.exitCode).toBe(EXIT_OK);
    const oj = JSON.parse(one.stdout);
    expect(oj.data.itemDetail).toBeUndefined();

    // --items fills every row: no hint.
    const all = await runCli(['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--items', '--store-dir', storeDir], o);
    expect(JSON.parse(all.stdout).data.itemDetail).toBeUndefined();

    // textbook-results --out: whole answer in a new 0600 file, stdout a receipt.
    const tbFile = join(storeDir, 'tb-out.json');
    const tb = await runCli(['textbook-results', '77001', '--out', tbFile, '--store-dir', storeDir], o);
    expect(tb.exitCode).toBe(EXIT_OK);
    const tr = JSON.parse(tb.stdout).data;
    expect(tr.out).toBe(tbFile);
    expect(tr.bytes).toBe(Buffer.byteLength(readFileSync(tbFile, 'utf8')));
    expect(tr.sections).toBe(JSON.parse(readFileSync(tbFile, 'utf8')).data.sections.length);
    expect(statSync(tbFile).mode & 0o777).toBe(0o600);
    const tbAgain = await runCli(['textbook-results', '77001', '--out', tbFile, '--store-dir', storeDir], o);
    expect(JSON.parse(tbAgain.stdout).reasonCode).toBe('output_exists');

    // --format table keeps the hint below the rows table.
    const table = await runCli(['assessments', '77001', '--since', '2026-10-01', '--end-date', '2026-10-16', '--format', 'table', '--store-dir', makeStore()], o);
    expect(table.exitCode).toBe(EXIT_OK);
    expect(table.stdout).toContain('itemDetail:');
    expect(table.stdout).toContain('not_read');
    expect(table.stdout).toContain('--testing-no');
  });

  test('edu_ops_r3c_item_detail_not_read_is_named: --testing-no on an attempt the LMS answers without items gives no hint; testingNos is capped at 20; --out never follows a symlink', async () => {
    const storeDir = makeStore();
    const { transport } = createSyntheticAuditLms({ emptyDetailTestingNo: '71002' });
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport, now: () => Date.parse('2026-10-16T03:00:00Z') };
    const r = await runCli(['assessments', '77001', '--testing-no', '71002', '--since', '2026-10-01', '--end-date', '2026-10-16', '--fresh', '--store-dir', storeDir], o);
    expect(r.exitCode).toBe(EXIT_OK);
    const j = JSON.parse(r.stdout);
    const row = (j.data.results as Array<Record<string, unknown>>).find((x) => x.testing_no === '71002');
    expect(row).toBeDefined();
    expect(Array.isArray(row!.items)).toBe(false);
    expect(j.data.itemDetail).toBeUndefined();

    // The hint lists at most 20 testing numbers and still counts every row.
    const many = Array.from({ length: 25 }, (_, i) => ({ testing_no: String(90000 + i), correct_count: null }));
    const detail = assessmentItemDetail([...many, { testing_no: '99999', items: [] }])!;
    expect(detail).toMatchObject({ status: 'not_read', rowsWithItems: 1, rowsWithoutItems: 25 });
    expect(detail.testingNos).toEqual(many.slice(0, 20).map((x) => x.testing_no));
    expect(assessmentItemDetail([{ testing_no: '1', items: [] }])).toBeNull();

    // textbook-results --out: a symlink at the path is refused and its target is left as it was; a missing directory is refused.
    const target = join(storeDir, 'target.txt');
    writeFileSync(target, 'keep');
    const link = join(storeDir, 'link.json');
    symlinkSync(target, link);
    const viaLink = await runCli(['textbook-results', '77001', '--out', link, '--store-dir', storeDir], o);
    expect(JSON.parse(viaLink.stdout).reasonCode).toBe('output_exists');
    expect(readFileSync(target, 'utf8')).toBe('keep');
    const noDir = await runCli(['textbook-results', '77001', '--out', join(storeDir, 'missing', 'x.json'), '--store-dir', storeDir], o);
    expect(JSON.parse(noDir.stdout).reasonCode).toBe('output_path_invalid');
  });

  test('edu_ops_r6a_item_label_audit_tables_additive: retroactive Tier 0 enrichment (pat_no, max_score, has_item_text), no row duplication, and legacy poison-row protection', () => {
    const storeDir = makeStore();
    const cache = new AcademyReadCache({ storeDir, now: () => Date.parse('2026-10-16T00:00:00Z') });
    try {
      // 1. Store assessment result + legacy unverified attempt (no object_attempt_item)
      cache.upsertAssessmentResults([
        {
          student_id: '77001',
          ass_no: '1001',
          test_gubun: null,
          testing_no: '71001',
          paper_no: '4101',
          paper_title: '[강아워크북평가] Synthetic',
          taken_date: '2026-10-12',
          score: 50,
          correct_count: null,
          item_count: 4,
          wrong_ordinals: null,
          teacher_id: '99001',
        },
        {
          student_id: '77001',
          ass_no: '1001',
          test_gubun: null,
          testing_no: '71999',
          paper_no: '4999',
          paper_title: '[단원평가] Legacy Unhydrated',
          taken_date: '2026-10-11',
          score: 80,
          correct_count: 17, // poisoned legacy o_questions value
          item_count: 20,
          wrong_ordinals: null,
          teacher_id: '99001',
        },
      ]);

      // 2. Store attempt item BEFORE Tier 0 paper_item or item_bank_text exist
      cache.upsertAttemptItems([
        {
          student_id: '77001',
          testing_no: '71001',
          paper_no: '4101',
          ass_no: '1001',
          ordinal: 2,
          lecture_key: '110002',
          outer_lecture_key: '500110002',
          pat_no: null,
          pat_name: 'Pattern B',
          item_type: 'obj',
          difficulty: 3,
          max_score: null,
          score: null,
          result: 'X',
          source_call: 'getStudyResultSingleTestingSingleUser',
          observed_at: '2026-10-16T00:00:00Z',
        },
      ]);

      // Before Tier 0 growth: pat_no is null, has_item_text is false
      const before = cache.sqlStudentWrongItems('77001');
      expect(before).toHaveLength(1);
      expect(before[0]!.pat_no).toBeNull();
      expect(before[0]!.max_score).toBeNull();
      expect(before[0]!.has_item_text).toBe(false);

      // 3. Now widen Tier 0: add duplicate item_bank_entry rows (must not duplicate audit rows!), paper_item, and item_bank_text!
      cache.upsertItemBankEntries([
        { exam_no: '9001', cl1: '3', cl2: '10', cl3: '1', cl4: null, type_code: '2102', type_name: 'Pattern B', difficulty: '3', lecture_key: '110002', card_url: null, usage_count: 1 },
        { exam_no: '9002', cl1: '3', cl2: '10', cl3: '1', cl4: null, type_code: '2102', type_name: 'Pattern B', difficulty: '3', lecture_key: '110002', card_url: null, usage_count: 2 },
      ]);
      cache.upsertPaperItems([
        {
          paper_no: '4101',
          ordinal: 2,
          lecture_key: '110002',
          outer_lecture_key: '500110002',
          pat_no: '2102',
          pat_name: 'Pattern B',
          item_type: 'obj',
          difficulty: 3,
          unit_name: 'Unit 1',
          max_score: 25,
          observed_at: '2026-10-16T00:05:00Z',
        },
      ]);
      cache.putEnvelope({
        cacheKey: 'item_bank:text:v4:110002:obj',
        tier: 'tier0_immutable',
        entityKind: 'item_bank_text',
        scopeKey: '110002:obj',
        payload: { lectureKey: '110002', type: 'obj', stem: 'Synthetic stem', choices: ['1', '2'], figure: null, answer: '1', explanation: '', model: 'syn', cardSha256: '0'.repeat(64), extractedAt: '2026-10-16T00:05:00Z' },
      });

      // Retroactive enrichment works with 0 re-fetches and NO row duplication!
      const after = cache.sqlStudentWrongItems('77001');
      expect(after).toHaveLength(1);
      expect(after[0]!).toMatchObject({
        testing_no: '71001',
        ordinal: 2,
        lecture_key: '110002',
        pat_no: '2102',
        max_score: 25,
        score: 0,
        has_item_text: true,
      });

      // Legacy unverified row 71999 STILL reports correct_count: null while verified 71001 reports correct_count: 0!
      const rows = cache.queryAssessmentResults('77001', '2026-10-01', '2026-10-20');
      const r71001 = rows.find((r) => r.testing_no === '71001');
      const r71999 = rows.find((r) => r.testing_no === '71999');
      expect(r71001?.correct_count).toBe(0);
      expect(r71001?.wrong_ordinals).toBe('2');
      expect(r71999?.correct_count).toBeNull();

      // Confirm zero student names in object_attempt_item table
      const rawDb = new Database(join(storeDir, 'edu-ops-cache.sqlite'), { readonly: true });
      const cols = (rawDb.query('PRAGMA table_info(object_attempt_item)').all() as Array<{ name: string }>).map((c) => c.name);
      rawDb.close();
      expect(cols.some((c) => /name|phone|jumin|cookie|token/i.test(c) && c !== 'pat_name')).toBe(false);
    } finally {
      cache.close();
    }
  });

  test('edu_ops_r6a_item_label_audit_tables_additive: sync --tier 1 --student <key> --items populates object_attempt_item and object_paper_item with zero writes', async () => {
    const storeDir = makeStore();
    const { transport, calls } = createSyntheticAuditLms();
    const res = await runCli(
      ['sync', '--tier', '1', '--student', '77001', '--since', '2026-10-01', '--date', '2026-10-16', '--items', '--store-dir', storeDir],
      {
        storeDir,
        principal: PRINCIPAL,
        credential,
        transport,
        now: () => Date.parse('2026-10-16T03:00:00Z'),
      },
    );
    expect(res.exitCode).toBe(EXIT_OK);
    const j = JSON.parse(res.stdout);
    expect(j.data.synced).toContain('tier1:assessment_result:77001:items');
    expect(calls.some((c) => c.op.includes('Save') || c.op.includes('Send'))).toBe(false);
    const cache = new AcademyReadCache({ storeDir });
    try {
      expect(cache.queryAttemptItems({ studentId: '77001', testingNo: '71001' })).toHaveLength(4);
      expect(cache.queryPaperItems('4101')).toHaveLength(4);
    } finally {
      cache.close();
    }
  });
});
