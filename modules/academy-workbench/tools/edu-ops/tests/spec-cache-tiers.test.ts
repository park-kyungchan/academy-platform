import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { TIER2_FRESH_FOR_S } from '../src/cache.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { EXIT_OK } from '../src/types.ts';

// All values below are invented; no network, LMS, live store or credential is reached.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });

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
const SELECTOR_HTML =
  '<html><body><input name="category_iden" value="1"><input name="make_school_key" value="88001"><input name="test_type" value="0">' +
  '<script>var make_school_key = "88001"; var category_iden = "1"; var categ_type = "1";</script></body></html>';
const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

/** Stub LMS: `requests` records every call that reaches the transport (login included). */
function fakeLms() {
  const requests: string[] = [];
  const assessmentWindows: Array<{ start: string; end: string }> = [];
  const transport: SourceTransport = async (url, init) => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? init.body : '';
    requests.push(`${u.pathname} ${body.slice(0, 80)}`);
    if (u.pathname === '/c_login.jsp' || u.pathname === '/') return new Response(LOGIN_HTML, { status: 200, headers: HTML });
    if (u.pathname === '/servlet/controller.login.LoginServlet' || u.pathname === '/common/main.jsp')
      return new Response(PRINCIPAL_HTML, { status: 200, headers: HTML });
    if (u.pathname === '/servlet/controller.common.TestPageShowServlet' && u.searchParams.get('p_process') === 'CategoryList') {
      const cl1 = Number(u.searchParams.get('cl1') ?? '0');
      return Response.json([
        { key: '101', title: 'Synthetic Unit 1', cl1, cl2: 10, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
        { key: '102', title: 'Synthetic Unit 2', cl1, cl2: 11, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
      ]);
    }
    if (u.pathname === '/servlet/controller.coursemanage.CourseManageServlet')
      return new Response(PRINCIPAL_HTML, { status: 200, headers: HTML });
    if (u.pathname === '/common/testpage/testpage_select_hwp.jsp') return new Response(SELECTOR_HTML, { status: 200, headers: HTML });
    const form = new URLSearchParams(body);
    const cmd = form.get('reqCmd') ?? u.searchParams.get('reqCmd');
    if (u.pathname === '/servlet/controller.first.RegAppCommandServlet' && cmd === 'getStudentList')
      return Response.json({
        result: 'OK',
        student_list: [{ user_key: '77001', user_name: 'Student Alpha', grade_name: 'M1', user_jumin: '000000-0000000' }],
      });
    if (u.pathname === '/servlet/controller.first.RegAppCommandServlet' && cmd === 'appTestingList')
      return Response.json({
        result: 'OK',
        data: { testing_list: [{ ass_no: '1005', ass_name: 'DailyTest', p_no: '4002', testing_no: '6002', testing_name: 'Synthetic Daily Test', date: '2026-10-12', score: 90, o_questions: 9, questions: 10 }] },
      });
    if (u.pathname === '/servlet/controller.first.RegAppCommandServlet' && cmd === 'getStudentExamResult') {
      const start = form.get('start_date') ?? '';
      assessmentWindows.push({ start, end: form.get('end_date') ?? '' });
      const delta = start >= '2026-10-16';
      return Response.json({
        result: 'OK',
        exam_result_list: [
          {
            ass_no: '1001', test_gubun: '1161', p_no: '4001',
            testing_no: delta ? '6003' : '6001',
            testing_name: delta ? 'Synthetic Exam Delta' : 'Synthetic Exam Base',
            apply_date: delta ? '2026-10-18' : '2026-10-10',
            score: 85, o_questions: 17, questions: 20, wrong_ordinals: '3, 12',
          },
        ],
      });
    }
    if (u.pathname === '/servlet/controller.coursemanage.CourseDManageServlet') {
      if (cmd === 'GetMyPreStudyList')
        return Response.json({ result: 'OK', data: { prestudy_list: [{ prestudy_key: '81001', analysis_key: '91001', status: 'completed', score: 88, reg_date: '2026-10-15' }] } });
      if (cmd === 'GetUnPreStudyListInfo') return Response.json({ result: 'OK', data: { unprestudy_list_info: [] } });
      if (cmd === 'GetCtPreStudyListInfo')
        return Response.json({ result: 'OK', data: { ctprestudy_list_info: [{ prestudy_key: '81001', name: 'Student Alpha', score: 88 }] } });
    }
    return new Response(`Unhandled fake route: ${u.pathname}`, { status: 404 });
  };
  return { transport, requests, assessmentWindows };
}

const tempDirs: string[] = [];
function makeStore(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-tiers-'));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('edu-ops cache tiers (R5-R7)', () => {
  // spec: specs/edu-ops/cli-and-cache.md#R5
  test('edu_ops_r5_tier0_catalog_local_hit_zero_http', async () => {
    const storeDir = makeStore();
    const { transport, requests } = fakeLms();
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport };
    const args = ['item-bank', 'categories', '--cl1', '3', '--store-dir', storeDir];

    const cold = await runCli(args, o);
    expect(cold.exitCode).toBe(EXIT_OK);
    const coldJson = JSON.parse(cold.stdout);
    expect(coldJson.cache.hit).toBe(false);
    expect(coldJson.cache.lmsCalls).toBeGreaterThan(0);
    expect(coldJson.data.categories).toHaveLength(2);

    const before = requests.length;
    const warm = await runCli(args, o);
    expect(warm.exitCode).toBe(EXIT_OK);
    const warmJson = JSON.parse(warm.stdout);
    expect(warmJson.cache.tier).toBe('tier0_immutable');
    expect(warmJson.cache.hit).toBe(true);
    expect(warmJson.cache.lmsCalls).toBe(0);
    expect(warmJson.cache.latencyMs).toBeLessThan(10);
    expect(warmJson.data.categories).toHaveLength(2);
    expect(requests.length).toBe(before); // zero HTTP requests on the local hit
  });

  // spec: specs/edu-ops/cli-and-cache.md#R6
  test('edu_ops_r6_tier1_watermark_incremental_sync', async () => {
    const storeDir = makeStore();
    const { transport, requests, assessmentWindows } = fakeLms();
    const o: CliRuntimeOverrides = {
      storeDir, principal: PRINCIPAL, credential, transport,
      now: () => Date.parse('2026-10-20T03:00:00Z'),
    };
    const q = (end: string, extra: string[] = []) =>
      ['assessments', '77001', '--start-date', '2026-10-01', '--end-date', end, ...extra, '--store-dir', storeDir];

    const c0 = await runCli(q('2026-10-15'), o);
    expect(c0.exitCode).toBe(EXIT_OK);
    expect(assessmentWindows).toEqual([{ start: '2026-10-01', end: '2026-10-15' }]);

    // at or before the watermark: answered locally, no request at all
    const before = requests.length;
    const again = JSON.parse((await runCli(q('2026-10-15'), o)).stdout);
    expect(again.cache.tier).toBe('tier1_watermark');
    expect(again.cache.hit).toBe(true);
    expect(again.cache.lmsCalls).toBe(0);
    expect(again.cache.latencyMs).toBeLessThan(10);
    expect(requests.length).toBe(before);

    // past the watermark: only the delta window is requested, and the merge holds both
    const ext = JSON.parse((await runCli(q('2026-10-20'), o)).stdout);
    expect(ext.cache.source).toBe('hybrid_incremental');
    expect(ext.data.queriedLmsWindow).toEqual({ startDate: '2026-10-16', endDate: '2026-10-20' });
    expect(assessmentWindows[1]).toEqual({ start: '2026-10-16', end: '2026-10-20' });
    const nos = (ext.data.results as Array<{ testing_no: string }>).map((r) => r.testing_no);
    expect(nos).toContain('6001');
    expect(nos).toContain('6003');
  });

  // spec: specs/edu-ops/cli-and-cache.md#R7
  test('edu_ops_r7_tier2_ttl_and_fresh_override', async () => {
    const storeDir = makeStore();
    const { transport, requests } = fakeLms();
    let now = Date.parse('2026-10-15T01:00:00Z');
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport, now: () => now };
    const run = async (extra: string[] = []) =>
      JSON.parse((await runCli(['prestudy', '77001', ...extra, '--store-dir', storeDir], o)).stdout);

    const first = await run();
    expect(first.cache.hit).toBe(false);

    // inside the 10-minute window: served from cache, no request
    now += 5 * 60 * 1000;
    let before = requests.length;
    const hit = await run();
    expect(hit.cache.tier).toBe('tier2_live');
    expect(hit.cache.hit).toBe(true);
    expect(hit.cache.lmsCalls).toBe(0);
    expect(requests.length).toBe(before);

    // past the 600 s window: read live again
    now += (TIER2_FRESH_FOR_S + 60) * 1000;
    before = requests.length;
    const stale = await run();
    expect(stale.cache.hit).toBe(false);
    expect(requests.length).toBeGreaterThan(before);

    // --fresh inside the window: bypasses the cache
    now += 60 * 1000;
    before = requests.length;
    const fresh = await run(['--fresh']);
    expect(fresh.cache.hit).toBe(false);
    expect(fresh.cache.lmsCalls).toBeGreaterThan(0);
    expect(requests.length).toBeGreaterThan(before);
  });
});
