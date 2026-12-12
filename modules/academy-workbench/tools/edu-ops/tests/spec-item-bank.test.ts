import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { computeItemCardPreviews, computeItemCardUrl } from '../src/item-bank.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// All identities and payloads below are invented.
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
  '<html><body><input name="category_iden" value="1"><input name="make_school_key" value="88001">' +
  '<input name="test_type" value="0"><script>' +
  'var make_school_key = "88001"; var category_iden = "1"; var categ_type = "1";' +
  '$("#dbExamListGrid").jqGrid({rowNum:50,jsonReader:{root:"rows"}});' +
  'var g_examtype_filter="all"; var searchConditionDifficulty=0; var searchConditionBehAreaNo=0;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetTypeTotal&category_iden="+c+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&make_school_key="+s;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetExamList&category_iden="+c+"&make_school_key="+s+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&exam_type="+e+"&difficulty="+f+"&pat_no="+p+"&beh_no="+h;' +
  '</script></body></html>';

interface Req { method: string; path: string; process: string | null; pageSize: string | null }

function fakeLms() {
  const requests: Req[] = [];
  const cookie = ['JSESSIONID', 'syn-session-cookie'].join('=') + '; Path=/';
  const html = (b: string, extra: Record<string, string> = {}) =>
    new Response(b, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...extra } });
  const transport: SourceTransport = async (url, init) => {
    const u = new URL(url);
    requests.push({
      method: (init.method ?? 'GET').toUpperCase(),
      path: u.pathname,
      process: u.searchParams.get('p_process'),
      pageSize: u.searchParams.get('rows') ?? u.searchParams.get('pageSize'),
    });
    if (u.pathname === '/c_login.jsp' || u.pathname === '/') return html(LOGIN_HTML, { 'Set-Cookie': cookie });
    if (u.pathname === '/servlet/controller.login.LoginServlet') return html(PRINCIPAL_HTML, { 'Set-Cookie': cookie });
    if (u.pathname === '/common/main.jsp' || u.pathname.includes('MainFrame')) return html(PRINCIPAL_HTML);
    if (u.pathname === '/common/testpage/testpage_select_hwp.jsp') return html(SELECTOR_HTML);
    if (u.pathname === '/servlet/controller.coursemanage.CourseManageServlet') return html(PRINCIPAL_HTML);
    const proc = u.searchParams.get('p_process');
    if (u.pathname === '/servlet/controller.common.TestPageShowServlet' && proc === 'CategoryList') {
      return Response.json([
        { key: '101', title: 'Synthetic Unit 1', cl1: 3, cl2: 10, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
        { key: '102', title: 'Synthetic Unit 2', cl1: 3, cl2: 11, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
      ]);
    }
    if (u.pathname === '/servlet/controller.common.TestPageShowExServlet') {
      if (proc === 'GetTypeTotal') {
        return html(
          '<html><body>##START_DATA##' +
            JSON.stringify({ result: 'OK', pat_list: [{ pat_no: 23, pat_name: 'Pattern Alpha', cnt: 12 }] }) +
            '##END_DATA##</body></html>',
        );
      }
      if (proc === 'GetExamList') {
        return Response.json({
          page: 1, total: 1, records: 1,
          rows: [{
            lecture_key: 1234567, outer_lecture_key: 'OUT-1', pat_no: 23, pat_name: 'Pattern Alpha',
            unit_name: 'Synthetic Unit 1', difficulty: '3', answer: '4', use_cnt: 5,
            obj_option: 'Y', sbj_option: 'N', des_option: 'D',
          }],
        });
      }
      if (proc === 'GetLectureList') {
        return Response.json({
          result: 'OK',
          rows: [{
            id: 1234567, lecture_key: 1234567, outer_lecture_key: 9234567, answer: '4',
            unit_name: 'Synthetic Unit 1', pat_name: 'Pattern Alpha', difficulty: 3, play_seconds: 120,
            obj_option: 'Y', des_option: 'D',
          }],
        });
      }
    }
    return new Response('not found', { status: 404 });
  };
  return { transport, requests };
}

const dirs: string[] = [];
const tempStore = () => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-ib-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('edu-ops item-bank spec', () => {
  // spec: specs/edu-ops/cli-and-cache.md#R4
  test('edu_ops_r4_item_bank_reads_and_card_urls', async () => {
    const storeDir = tempStore();
    const { transport, requests } = fakeLms();
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport };
    const run = (args: string[]) => runCli(['item-bank', ...args, '--store-dir', storeDir], o);

    // Deterministic card URL formula.
    expect(computeItemCardUrl('1234567', 'obj')).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );
    expect(computeItemCardUrl('1234567', 'des')).toMatch(
      /^https:\/\/storage\.studyq\.net\/data\/contents\/exam\/.+-examcard-des\.png$/,
    );
    expect(
      computeItemCardPreviews('12345678', { obj_option: 'Y', sbj_option: 'N', des_option: 'D' }).map((p) => p.url),
    ).toEqual([
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-obj.png',
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-des.png',
    ]);

    const cat = await run(['categories', '--cl1', '3']);
    expect(cat.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cat.stdout).data.categories).toHaveLength(2);

    const totals = await run(['totals', '--cl1', '3', '--cl2', '10', '--cl3', '101']);
    expect(totals.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(totals.stdout).data.types).toHaveLength(1);

    const list = await run(['list', '--cl1', '3', '--cl2', '10', '--cl3', '101', '--pat-no', '23']);
    expect(list.exitCode).toBe(EXIT_OK);
    const items = JSON.parse(list.stdout).data.items;
    expect(items).toHaveLength(1);
    expect(items[0].cardUrl).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );

    // Every request of every item-bank command is read-class: GET, or a POST only to the login servlet.
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      if (r.method !== 'GET') expect(r.path).toBe('/servlet/controller.login.LoginServlet');
    }
    const processes = new Set(requests.map((r) => r.process));
    for (const p of ['CategoryList', 'GetTypeTotal', 'GetExamList']) expect(processes.has(p)).toBe(true);
  });

  // spec: specs/edu-ops/cli-and-cache.md#R4
  test('edu_ops_r4_item_bank_refusals_send_zero_requests', async () => {
    const storeDir = tempStore();
    const { transport, requests } = fakeLms();
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport };
    const run = (args: string[]) => runCli(['item-bank', ...args, '--store-dir', storeDir], o);

    const cases: Array<[string[], string]> = [
      [['list', '--cl1', '3', '--cl2', '10', '--limit', '51'], 'limit_invalid'],
      [['lectures', 'abc'], 'lecture_key_invalid'],
      [['lectures', '1234567', '--cache-only'], 'cache_miss'],
      [['usage', '--date', '2026-10-19', '--memo', 'x', '1234567', '--cache-only'], 'cache_miss'],
      [['usage', '--date', 'not-a-date', '--memo', 'x', '1234567'], 'invalid_date'],
      [['usage', '--date', '2026-10-19', '--memo', ' ', '1234567'], 'memo_required'],
      [['usage', '--date', '2026-10-19', '--memo', 'x', 'abc'], 'lecture_key_invalid'],
    ];
    for (const [args, code] of cases) {
      const res = await run(args);
      expect(res.exitCode).toBe(EXIT_REFUSED);
      expect(res.stdout + res.stderr).toContain(code);
    }
    expect(requests).toHaveLength(0);
  });
});
