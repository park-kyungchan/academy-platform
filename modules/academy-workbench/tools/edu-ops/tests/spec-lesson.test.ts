import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcademyCredential, AcademyPrincipal } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import type { PdfRouter, RouterPaperRequest, RouterRenderResult } from '../../edu-ops-pdf/src/index.ts';
import { AcademyReadCache } from '../src/cache.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import {
  buildLessonPlan,
  discoverDtPapers,
  g1Sha256,
  parseAttemptTitle,
  planDtSearch,
  readClinicked,
  runLessonPlan,
  sectionsFromAssessments,
  selectClinics,
  type LessonPlan,
  type LessonReaders,
} from '../src/lesson.ts';
import type { ReaderRuntime } from '../src/readers.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError } from '../src/types.ts';

// Synthetic values only: invented keys, papers and a stock placeholder name; no network, no host store.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });
const SK = '77001';
const NOW = Date.parse('2031-03-10T01:00:00Z'); // 2031-03-10 10:00 Asia/Seoul
const HOST_STORES = ['/var/lib/academy-read/edu-ops-cache.sqlite', '/var/lib/academy-read/edu-ops/edu-ops-cache.sqlite'];
const hostStamp = () => HOST_STORES.map((p) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : 'absent')).join('|');
const HOST_STAMP_AT_LOAD = hostStamp();

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-lesson-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const item = (ordinal: number, patNo: string, result: 'O' | 'X') => ({ ordinal, lectureKey: String(100000 + ordinal), patNo, patName: `pattern ${patNo}`, type: 'obj', maxScore: 10, score: result === 'O' ? 10 : 0, result });
const attempt = (testingNo: string, paperNo: string, title: string, date: string, items: ReturnType<typeof item>[], assNo = '1002') => ({
  student_id: SK,
  ass_no: assNo,
  testing_no: testingNo,
  paper_no: paperNo,
  paper_title: `${title} - 홍길동`,
  taken_date: date,
  score: 50,
  item_count: items.length,
  wrong_ordinals: items.filter((i) => i.result === 'X').map((i) => i.ordinal).join(', '),
  items,
});
const RESULTS = [
  attempt('81005', '9105', '[실력쌓기] [가우스] 6-5 마름모와 사다리꼴의 넓이', '2031-03-08', [item(1, '501', 'X'), item(2, '501', 'X'), item(3, '502', 'O')]),
  attempt('81004', '9104', '[유형다지기] [가우스] 6-5 마름모와 사다리꼴의 넓이', '2031-03-08', [item(1, '503', 'O'), item(2, '504', 'X')]),
  attempt('81003', '9103', '[필수예제] [가우스] 6-4 평행사변형과 삼각형의 넓이', '2031-03-05', [item(1, '505', 'X'), item(2, '506', 'X'), item(3, '507', 'X')]),
  attempt('81002', '9102', '[유형다지기] [가우스] 6-4 평행사변형과 삼각형의 넓이', '2031-03-04', [item(1, '508', 'X')]),
  attempt('81001', '9101', '[필수예제] [가우스] 6-3 넓이의 단위', '2031-03-01', [item(1, '509', 'O')]),
  attempt('80990', '9090', '[필수예제] [가우스] 6-1 둘레', '2031-02-10', [item(1, '510', 'X')]),
  attempt('80995', '6600043', '[DT/ZT] 1-6-3 넓이의 단위', '2031-03-02', [item(1, '601', 'O')], '1005'),
  attempt('80994', '6600041', '[DT/ZT] [발전] 1-6-2 직사각형의 넓이', '2031-02-28', [item(1, '602', 'O')], '1005'),
  attempt('80993', '6600038', '[DT/ZT] 1-6-2 직사각형의 넓이', '2031-02-28', [item(1, '603', 'O')], '1005'),
  attempt('80992', '6600035', '[DT/ZT] [발전] 1-6-1 둘레', '2031-02-20', [item(1, '604', 'O')], '1005'),
  attempt('80991', '6600033', '[DT/ZT] 1-6-1 둘레', '2031-02-20', [item(1, '605', 'O')], '1005'),
];
const dtHeader = (sub: string, code: string) => ({ examset_title: '[(2022 개정) 초5] DT/ZT', examset_type: 'DT/ZT', sub_title: sub, test_code: code, theme_type: 'ganga/theme/7-test', theme_color: '1' });
const PAPERS: Record<string, Record<string, unknown> | null> = {
  '6600044': { header: dtHeader('[발전] 1-6-3 넓이의 단위', 'SYN44'), examList: [{ lecture_key: 1 }, { lecture_key: 2 }] },
  '6600045': null,
  '6600046': { header: { examset_title: '[실력쌓기]', examset_type: '실력쌓기', sub_title: '[가우스] 6-3' }, examList: [{ lecture_key: 3 }] },
  '6600047': null,
  '6600048': null,
  '6600049': { header: dtHeader('1-6-4 평행사변형', 'SYN49'), examList: [{ lecture_key: 4 }, { lecture_key: 5 }, { lecture_key: 6 }, { lecture_key: 7 }] },
  '6600050': null,
  '6600051': { header: dtHeader('[발전] 1-6-4 평행사변형', 'SYN51'), examList: [{ lecture_key: 8 }] },
  '6600052': null,
  '6600053': { header: dtHeader('1-6-5 마름모', 'SYN53'), examList: [{ lecture_key: 9 }] },
  '6600054': null,
  '6600055': { header: dtHeader('[발전] 1-6-5 마름모', 'SYN55'), examList: [{ lecture_key: 10 }] },
  '6600057': { header: dtHeader('1-7-1 다음 단원', 'SYN57'), examList: [{ lecture_key: 11 }] },
};

function fakeReaders(log: string[]): LessonReaders {
  const meta = { tier: 'tier1_watermark' as const, hit: false, source: 'lms_live' as const, lmsCalls: 1, latencyMs: 1 };
  return {
    readAssessments: (async () => ({ data: { student: { studentKey: SK }, results: RESULTS, totalCount: RESULTS.length }, cache: meta })) as LessonReaders['readAssessments'],
    readDailyRecord: (async (_rt: ReaderRuntime, input: { dates?: string[] }) => {
      log.push(`dailyrecord:${(input.dates ?? []).length}`);
      return {
        data: {
          records: [
            { lessonDate: '2031-03-08', recordStatus: 'observed', recordKey: '29', courseKey: '4', fields: [{ field: 'progress', value: '6-5' }, { field: 'homework', value: '워크북 6-5 1~4쪽' }, { field: 'lessonMemo', value: '' }] },
            { lessonDate: '2031-03-10', recordStatus: 'observed', recordKey: '30', courseKey: '4', fields: [{ field: 'progress', value: '' }, { field: 'homework', value: '' }] },
          ],
        },
        cache: meta,
      };
    }) as unknown as LessonReaders['readDailyRecord'],
    readPrestudy: (async () => ({ data: { waiting: [{ prestudyKey: '5001', sunitName: '6-5 마름모', createDatetime: '31.03.09' }] }, cache: meta })) as unknown as LessonReaders['readPrestudy'],
    readPaper: (async (_rt: ReaderRuntime, input: { paperNo?: string }) => {
      log.push(`paper:${input.paperNo}`);
      const p = PAPERS[input.paperNo ?? ''];
      if (!p) throw new EduOpsError(EXIT_UNAVAILABLE, 'no_data', 'paper_not_found', ['getTestExamList'], 'No exam rows found for this paper.');
      return { data: { paperNo: input.paperNo, paperCode: (p.header as Record<string, unknown>).test_code, ...p }, cache: meta };
    }) as unknown as LessonReaders['readPaper'],
  };
}

function runtimeFor(storeDir: string): ReaderRuntime {
  return { cache: new AcademyReadCache({ storeDir, ontRunner: null, now: () => NOW }), principal: PRINCIPAL, credential, sessionCache: null, noSessionCache: true };
}

describe('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt', () => {
  test('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt: titles parse into family, book, unit, section and DT variant', () => {
    expect(parseAttemptTitle('[DT/ZT] [발전] 1-6-4 평행사변형')).toMatchObject({ family: 'dt_zt', sem: 1, unit: 6, section: 4, variant: '발전' });
    expect(parseAttemptTitle('[DT/ZT] 1-6-4 평행사변형')).toMatchObject({ family: 'dt_zt', variant: 'basic' });
    expect(parseAttemptTitle('[유형다지기] [가우스] 6-5 마름모')).toMatchObject({ family: 'book_section', book: '가우스', unit: 6, section: 5 });
    expect(parseAttemptTitle('[대단원총괄평가] [가우스] 6단원 총괄').family).toBe('grand_unit');
    expect(parseAttemptTitle('[강아워크북평가] 3-3 [유형 19]').family).toBe('workbook');
  });

  test('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt: clinic candidates are distinct wrong pat_no per section, newest first, clinicked ones marked and not selected', () => {
    const clinicked = new Map([['81003', { at: '2031-03-06T00:00:00Z', attemptId: 'syn-attempt', source: 'ledger' as const }]]);
    const sections = sectionsFromAssessments(RESULTS, clinicked);
    expect(sections[0]!.testingNo).toBe('81005');
    const s5 = sections.find((s) => s.testingNo === '81005')!;
    expect(s5.wrongOrdinals).toEqual([1, 2]);
    expect(s5.wrongPatNos).toEqual(['501']);
    expect(s5.predictedItems).toBe(1); // two wrong items of one pattern -> one similar item
    expect(s5.label).toBe('가우스 6-5 실력쌓기');
    expect(s5.title).not.toContain('홍길동');
    const sel = selectClinics(sections, '2031-02-24');
    expect(sel.candidates.map((c) => c.testingNo)).toEqual(['81005', '81004', '81003', '81002']);
    expect(sel.selected.map((c) => c.testingNo)).toEqual(['81005', '81004', '81002']);
    // Whole sections newest first, stop at the first total in range, never past max.
    expect(selectClinics(sections, '2031-02-24', { min: 2, max: 3 }).selected.map((c) => c.testingNo)).toEqual(['81005', '81004']);
  });

  test('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt: the DT/ZT search starts after the newest taken paper of the unit and stops when every target is found', async () => {
    const search = planDtSearch(RESULTS);
    expect(search).toMatchObject({ status: 'planned', sem: 1, unit: 6, startPaperNo: 6600044 });
    expect(search.targets).toEqual([
      { section: 3, variant: '발전' },
      { section: 4, variant: 'basic' },
      { section: 4, variant: '발전' },
      { section: 5, variant: 'basic' },
      { section: 5, variant: '발전' },
    ]);
    const read: number[] = [];
    const dt = await discoverDtPapers(search, async (n) => {
      read.push(n);
      const p = PAPERS[String(n)];
      return p ? { paperCode: (p.header as Record<string, unknown>).test_code, ...p } : null;
    });
    expect(dt.papers.map((p) => [p.paperNo, p.section, p.variant])).toEqual([
      ['6600044', '1-6-3', '발전'],
      ['6600049', '1-6-4', 'basic'],
      ['6600051', '1-6-4', '발전'],
      ['6600053', '1-6-5', 'basic'],
      ['6600055', '1-6-5', '발전'],
    ]);
    expect(read[0]).toBe(6600044);
    expect(read.at(-1)).toBe(6600055); // never read past the last target
    expect(dt.notFound).toEqual([]);
    // The next unit's header stops a search that still misses a target.
    const short = await discoverDtPapers({ ...search, targets: [{ section: 9, variant: 'basic' }], startPaperNo: 6600055 }, async (n) => {
      const p = PAPERS[String(n)];
      return p ? { ...p } : null;
    });
    expect(short.readPaperNos).toEqual([6600055, 6600056, 6600057]);
    expect(short.notFound).toEqual(['1-6-9 basic']);
  });

  test('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt: runLessonPlan reads S0 to S7, keeps homework verbatim and remembers absent paper numbers', async () => {
    const store = tmp();
    const log: string[] = [];
    const rt = runtimeFor(store);
    const plan = await runLessonPlan(rt, { studentKey: SK, date: '2031-03-10', ledgerPath: null, reprintRoot: null }, fakeReaders(log));
    expect(plan.schema).toBe('edu-ops.lesson-plan/1');
    expect(plan.s0.previousLesson).toMatchObject({ date: '2031-03-08', homework: '워크북 6-5 1~4쪽', source: 'dailyrecord_get' });
    expect(log).toContain('dailyrecord:14'); // no Tier 1 row: one read of the 13 days before and today
    expect(plan.s1.waitingCount).toBe(1);
    expect(plan.gates.G1.clinics.map((c) => c.testingNo)).toEqual(['81005', '81004', '81003', '81002']);
    expect(plan.gates.G1.clinics[0]!.change).toEqual({ kind: 'clinic', studentKey: SK, testingNo: '81005', clinicMode: 'multiply', createSimilar: true, similarCount: 1 });
    expect(plan.gates.G1.planSha256).toBe(g1Sha256(SK, '2031-03-10', plan.gates.G1.clinics, plan.createdAt));
    expect(plan.s7.papers).toHaveLength(5);
    const roles = plan.gates.G2.docs.map((d) => `${d.role}:${d.variant}:${d.paperNo ?? ''}`);
    expect(roles.slice(0, 2)).toEqual(['clinic_merged:student:', 'clinic_merged:answer:']);
    expect(roles).toContain('dt_original:answer:6600049');
    expect(plan.gates.G2.options).toEqual({ sides: 'two-sided-long-edge', color: 'color', copies: 1 });
    expect(rt.cache.getEnvelope('lesson:paper-absent:6600045')).not.toBeNull();
    // A second plan reads the absent numbers from the cache, never from the LMS again.
    const log2: string[] = [];
    await runLessonPlan(rt, { studentKey: SK, date: '2031-03-10', ledgerPath: null, reprintRoot: null }, fakeReaders(log2));
    expect(log2).not.toContain('paper:6600045');
    expect(log2).toContain('paper:6600049');
    rt.cache.close();
  });

  test('edu_ops_lesson_r1_plan_reads_sections_clinics_and_dt: persisted clinic attempts of the gated ledger mark their sections clinicked', () => {
    const d = tmp();
    const ledger = join(d, 'ledger.jsonl');
    writeFileSync(
      ledger,
      [
        { kind: 'attempt', tool: 'academy_clinic_paper', studentKey: SK, scopeKey: 'clinic:81003', step: 'reconciled', state: 'persisted', at: '2031-03-06T00:00:00Z', attemptId: 'syn-1' },
        { kind: 'attempt', tool: 'academy_clinic_paper', studentKey: SK, scopeKey: 'clinic:81004', step: 'reconciled', state: 'absent', at: '2031-03-06T00:00:00Z', attemptId: 'syn-2' },
        { kind: 'attempt', tool: 'academy_clinic_paper', studentKey: '77002', scopeKey: 'clinic:81005', step: 'reconciled', state: 'persisted', at: '2031-03-06T00:00:00Z', attemptId: 'syn-3' },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      { mode: 0o600 },
    );
    const m = readClinicked(SK, ledger, null);
    expect([...m.keys()]).toEqual(['81003']);
    expect(m.get('81003')).toMatchObject({ attemptId: 'syn-1', source: 'ledger' });
  });
});

// ---- apply -------------------------------------------------------------------------------------------------

interface FakeLms {
  backend: { postTestpageSelectEx(fields: { p_process: string } & Record<string, string>): Promise<string> };
  writes: string[];
  reads: number;
}
function fakeClinicLms(opts: { failWriteFor?: string } = {}): FakeLms {
  const lms: FakeLms = { writes: [], reads: 0, backend: { postTestpageSelectEx: async () => '' } };
  lms.backend.postTestpageSelectEx = async (fields) => {
    const cond = JSON.parse(fields.condition ?? '{}') as { testing_no: number; pri_no: number; score: { create: number }; similar: { create: number } };
    const tno = String(cond.testing_no);
    const source = RESULTS.find((r) => r.testing_no === tno)!;
    if (cond.similar?.create === 1) {
      lms.writes.push(tno);
      if (opts.failWriteFor === tno) throw new Error('academy_transport_failed');
      const pats = [...new Set(source.items.filter((i) => i.result === 'X').map((i) => i.patNo))];
      return JSON.stringify({
        result: 'OK',
        print_list: [
          {
            paper_type: 'similar',
            pri_no: cond.pri_no,
            examset_title: '유사 클리닉',
            examset_type: '유형다지기',
            sub_title: source.paper_title,
            test_code: `CL${tno}`,
            exam_list: pats.map((p, i) => ({ exam_no: i + 1, lecture_key: 300000 + i, pat_no: Number(p), pat_name: `similar ${p}`, sel_type: 'obj' })),
          },
        ],
      });
    }
    lms.reads++;
    return JSON.stringify({
      result: 'OK',
      print_list: [{ pri_no: cond.pri_no, exam_list: source.items.map((i) => ({ exam_no: i.ordinal, scoring_result: i.result })) }],
    });
  };
  return lms;
}

function fakeRouter(requests: RouterPaperRequest[]): PdfRouter {
  const unused = async () => {
    throw new Error('unused');
  };
  return {
    status: unused,
    vmStart: unused,
    vmStop: unused,
    renderReport: unused,
    async renderPaper(req: RouterPaperRequest): Promise<RouterRenderResult> {
      requests.push(req);
      writeFileSync(req.outputPath, '%PDF-1.4\n%%EOF\n');
      return {
        status: 'rendered', kind: 'paper', executor: 'pc_local', targetRequested: req.target ?? 'auto', outputPath: req.outputPath, sha256: 'c'.repeat(64), bytes: 15, pages: 1,
        paperType: 'test', producer: 'Haru Free PDF Library 2.0.8', pcCleanup: 'done', escapedCharacters: 0, sshCallCount: 1, startupMs: 0, renderMs: 1, gcpVmStarted: false, lmsFlockSeconds: 0,
      } as RouterRenderResult;
    },
  };
}

function seedDtPapers(storeDir: string): void {
  const cache = new AcademyReadCache({ storeDir, ontRunner: null, now: () => NOW });
  for (const n of ['6600049']) {
    const p = PAPERS[n]!;
    for (const pc of ['2', '3']) {
      cache.putEnvelope({ cacheKey: `paper:${n}:${pc}`, tier: 'tier0_immutable', entityKind: 'item_bank_entry', scopeKey: `paper_${n}`, payload: { paperNo: n, header: p.header, examList: [{ lecture_key: 4, exam_no: 1, sel_type: 'obj' }] } });
    }
  }
  cache.close();
}

async function makePlanFile(dir: string, clinicsOf = ['81005', '81004'], nowMs = NOW, name = 'plan.json'): Promise<{ path: string; plan: LessonPlan }> {
  const sections = sectionsFromAssessments(RESULTS.filter((r) => clinicsOf.includes(r.testing_no)), new Map());
  const plan = buildLessonPlan({
    date: '2031-03-10',
    nowMs,
    studentKey: SK,
    previousLesson: null,
    todayRecords: [],
    prestudyWaiting: [],
    sections,
    since: '2031-02-24',
    dt: { status: 'searched', sem: 1, unit: 6, papers: [{ paperNo: '6600049', paperCode: 'SYN49', section: '1-6-4', variant: 'basic', subTitle: '1-6-4 평행사변형', examsetTitle: '[(2022 개정) 초5] DT/ZT', itemCount: 1 }], notFound: [], reads: 1, readPaperNos: [6600049] },
    lmsCalls: 0,
  });
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(plan), { mode: 0o600 });
  return { path, plan };
}

function lessonOverrides(base: string, lms: FakeLms, requests: RouterPaperRequest[], extra: Partial<CliRuntimeOverrides> = {}): CliRuntimeOverrides {
  const gated = join(base, 'gated');
  const reprint = join(base, 'reprint');
  for (const d of [gated, reprint]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  return {
    storeDir: join(base, 'store'),
    principal: PRINCIPAL,
    credential,
    // Any LMS read these tests did not seed fails here: a test never reaches the network.
    transport: async () => {
      throw new Error('network_forbidden_in_tests');
    },
    now: () => NOW,
    env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' },
    euid: 10000,
    pdfDeps: { router: fakeRouter(requests) },
    lesson: { ledgerPath: join(gated, 'ledger.jsonl'), reprintRoot: reprint, evidenceRoot: null, clinicBackend: lms.backend as never },
    ...extra,
  };
}

describe('edu_ops_lesson_r2_gates_and_approval_refusals', () => {
  test('edu_ops_lesson_r2_gates_and_approval_refusals: a wrong sha, a wrong gate, an expired plan or an --only outside G1 refuse before any LMS request', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const lms = fakeClinicLms();
    const o = lessonOverrides(base, lms, []);
    const sha = plan.gates.G1.planSha256;
    const cases: Array<[string[], string, CliRuntimeOverrides?]> = [
      [['--gate', 'G1', '--approve', 'f'.repeat(64)], 'approval_plan_mismatch'],
      [['--gate', 'G2', '--approve', sha], 'lesson_gate_invalid'],
      [['--gate', 'G1'], 'user_approval_required'],
      [['--gate', 'G1', '--approve', sha, '--only', '81003'], 'lesson_only_not_approved'],
      [['--gate', 'G1', '--approve', sha], 'approval_expired', { ...o, now: () => NOW + 61 * 60_000 }],
    ];
    for (const [args, code, over] of cases) {
      const res = await runCli(['lesson', 'apply', '--plan', path, ...args, '--store-dir', join(base, 'store')], over ?? o);
      expect(res.exitCode).toBe(EXIT_REFUSED);
      expect(JSON.parse(res.stdout).reasonCode).toBe(code);
    }
    // A tampered plan (a G1 change edited after the sha) refuses too.
    const tampered = JSON.parse(readFileSync(path, 'utf8')) as LessonPlan;
    tampered.gates.G1.clinics[0]!.change.testingNo = '81003';
    const tp = join(base, 'tampered.json');
    writeFileSync(tp, JSON.stringify(tampered));
    const res = await runCli(['lesson', 'apply', '--plan', tp, '--gate', 'G1', '--approve', sha, '--store-dir', join(base, 'store')], o);
    expect(JSON.parse(res.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(lms.writes).toEqual([]);
    expect(lms.reads).toBe(0);
  });
});

describe('edu_ops_lesson_r3_apply_saves_through_gated_clinic_service', () => {
  test('edu_ops_lesson_r3_apply_saves_through_gated_clinic_service: each approved clinic is reviewed then saved once (printPdf false) with readback and a confirmed count', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const lms = fakeClinicLms();
    const requests: RouterPaperRequest[] = [];
    const o = lessonOverrides(base, lms, requests);
    seedDtPapers(join(base, 'store'));
    const res = await runCli(['lesson', 'apply', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--out-dir', join(base, 'out'), '--store-dir', join(base, 'store')], o);
    expect(res.exitCode).toBe(EXIT_OK);
    const data = JSON.parse(res.stdout).data;
    expect(lms.writes).toEqual(['81005', '81004']);
    expect(data.lmsWrites).toBe(2);
    expect(data.clinics.map((c: { status: string }) => c.status)).toEqual(['saved', 'saved']);
    expect(data.clinics[0].confirmedItems).toBe(1);
    // Review readback, pre-write readback and post-write readback per clinic: 3 reads each, all read-classed.
    expect(lms.reads).toBe(6);
    const ledger = readFileSync(join(base, 'gated', 'ledger.jsonl'), 'utf8');
    expect(ledger.match(/"state":"persisted"/g)).toHaveLength(2);
    expect(data.approval).toMatchObject({ planSha256: plan.gates.G1.planSha256, replay: false });
  });

  test('edu_ops_lesson_r3_apply_saves_through_gated_clinic_service: with an advancing clock two applies (same approval, then another plan of the same sections) give exactly one write per section', async () => {
    const base = tmp();
    // Every clock read moves 7 s on: the service's open attempts close, so its own review answers "reviewed" again and only
    // the single-use approval and the ledger/reprint check stand between a second apply and a second save.
    let t = NOW;
    const clock = () => (t += 7_000);
    const { path, plan } = await makePlanFile(base);
    const other = await makePlanFile(base, ['81005', '81004'], NOW + 1_000, 'plan-b.json');
    expect(other.plan.gates.G1.planSha256).not.toBe(plan.gates.G1.planSha256);
    const lms = fakeClinicLms();
    const o = { ...lessonOverrides(base, lms, []), now: clock };
    seedDtPapers(join(base, 'store'));
    const apply = (p: string, sha: string) => runCli(['lesson', 'apply', '--plan', p, '--gate', 'G1', '--approve', sha, '--no-render', '--store-dir', join(base, 'store')], o);
    const first = JSON.parse((await apply(path, plan.gates.G1.planSha256)).stdout).data;
    expect(first.lmsWrites).toBe(2);
    expect(lms.writes).toEqual(['81005', '81004']);
    const readsAfterFirst = lms.reads;
    // The same approval again: answers the recorded outcome with no LMS request at all.
    const replay = JSON.parse((await apply(path, plan.gates.G1.planSha256)).stdout).data;
    expect(replay.lmsWrites).toBe(0);
    expect(replay.approval).toMatchObject({ replay: true, firstRunLmsWrites: 2 });
    expect(replay.clinics.map((c: { status: string }) => c.status)).toEqual(['saved', 'saved']);
    expect(lms.reads).toBe(readsAfterFirst);
    // Another plan of the same sections made before the saves: the ledger shows them persisted after that plan.
    const b = JSON.parse((await apply(other.path, other.plan.gates.G1.planSha256)).stdout).data;
    expect(b.lmsWrites).toBe(0);
    expect(b.clinics.map((c: { status: string; reasonCode: string }) => `${c.status}:${c.reasonCode}`)).toEqual(['already_saved:clinic_saved_after_plan_ledger', 'already_saved:clinic_saved_after_plan_ledger']);
    expect(b.clinics[0].confirmedItems).toBe(1);
    expect(lms.reads).toBe(readsAfterFirst); // every section saved: no LMS session at all
    // The approval record lost: the ledger check still answers already_saved.
    rmSync(join(base, 'store', 'edu-ops-lesson', 'approvals', `${plan.gates.G1.planSha256}.json`));
    const lost = JSON.parse((await apply(path, plan.gates.G1.planSha256)).stdout).data;
    expect(lost.clinics.map((c: { status: string }) => c.status)).toEqual(['already_saved', 'already_saved']);
    expect(lms.writes).toEqual(['81005', '81004']);
    const ledger = readFileSync(join(base, 'gated', 'ledger.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { step?: string; state?: string; scopeKey?: string });
    const persisted = ledger.filter((r) => r.step === 'reconciled' && r.state === 'persisted').map((r) => r.scopeKey);
    expect(persisted.sort()).toEqual(['clinic:81004', 'clinic:81005']);
  });

  test('edu_ops_lesson_r3_apply_saves_through_gated_clinic_service: an approval whose run never finished refuses approval_already_used with no LMS request', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const lms = fakeClinicLms();
    const dir = join(base, 'store', 'edu-ops-lesson', 'approvals');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${plan.gates.G1.planSha256}.json`), JSON.stringify({ schema: 'edu-ops.lesson-approval/1', planSha256: plan.gates.G1.planSha256, status: 'started' }));
    const res = await runCli(['lesson', 'apply', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--store-dir', join(base, 'store')], lessonOverrides(base, lms, []));
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(res.stdout).reasonCode).toBe('approval_already_used');
    expect(lms.writes).toEqual([]);
    expect(lms.reads).toBe(0);
  });

  test('edu_ops_lesson_r3_apply_saves_through_gated_clinic_service: an unverified save stops every later save and renders nothing', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const lms = fakeClinicLms({ failWriteFor: '81005' });
    const requests: RouterPaperRequest[] = [];
    const res = await runCli(['lesson', 'apply', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--store-dir', join(base, 'store')], lessonOverrides(base, lms, requests));
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const body = JSON.parse(res.stdout);
    expect(body.status).toBe('unverified');
    expect(body.automaticRetryAllowed).toBe(false);
    expect(body.data.clinics.map((c: { status: string }) => c.status)).toEqual(['unverified', 'skipped']);
    expect(lms.writes).toEqual(['81005']);
    expect(requests).toHaveLength(0);
  });
});

describe('edu_ops_lesson_r4_apply_renders_merged_clinic_and_dt_originals', () => {
  test('edu_ops_lesson_r4_apply_renders_merged_clinic_and_dt_originals: one merged clinic paper with section labels and each DT/ZT paper per paper as its originals', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const lms = fakeClinicLms();
    const requests: RouterPaperRequest[] = [];
    seedDtPapers(join(base, 'store'));
    const res = await runCli(['lesson', 'apply', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--out-dir', join(base, 'out'), '--store-dir', join(base, 'store')], lessonOverrides(base, lms, requests));
    expect(res.exitCode).toBe(EXIT_OK);
    const data = JSON.parse(res.stdout).data;
    expect(data.outputs.map((x: { role: string; variant: string }) => `${x.role}:${x.variant}`)).toEqual([
      'clinic_merged:student',
      'clinic_merged:answer',
      'dt_original:student',
      'dt_original:answer',
    ]);
    expect(requests).toHaveLength(4);
    const merged = requests[0]!.item as Record<string, unknown>;
    expect(merged.examset_title).toBe('통합 클리닉 [유사]');
    expect(merged.test_code).toBeUndefined();
    expect((merged.exam_list as Array<Record<string, unknown>>).map((e) => e.exam_part)).toEqual(['가우스 6-5 실력쌓기', '가우스 6-5 유형다지기']);
    const dtStudent = requests[2]!.item as Record<string, unknown>;
    const dtAnswer = requests[3]!.item as Record<string, unknown>;
    expect(dtStudent).toMatchObject({ paper_type: 'test', examset_title: '[(2022 개정) 초5] DT/ZT', test_code: 'SYN49', sub_title: '1-6-4 평행사변형' });
    expect(dtAnswer.paper_type).toBe('answer');
    expect((dtStudent.exam_list as unknown[]).length).toBe(1);
    expect(data.g2.files).toHaveLength(4);
    expect(data.g2.next).toContain('edu-ops print plan --file');
  });

  test('edu_ops_lesson_r4_root_runs_lms_part_in_worker: as root the clinic saves run in the uid 10000 worker and root only renders', async () => {
    const base = tmp();
    const { path, plan } = await makePlanFile(base);
    const requests: RouterPaperRequest[] = [];
    const stageDir = join(base, 'stage');
    mkdirSync(stageDir, { mode: 0o700 });
    const calls: string[][] = [];
    const isolatedWorker = (argv: readonly string[]) => {
      calls.push([...argv]);
      const out = argv[argv.indexOf('--out') + 1]!;
      writeFileSync(out, JSON.stringify({ schema: 'edu-ops.lesson-stage/1', planG1: plan.gates.G1.planSha256, studentKey: SK, date: plan.date, clinics: [], dtSources: [], dtErrors: [], uncertain: false, lmsWrites: 0, lmsReads: 0 }));
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
    };
    const res = await runCli(['lesson', 'apply', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--only', '81005', '--out-dir', join(base, 'out')], {
      euid: 0,
      env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' },
      storeDir: join(base, 'root-store'),
      isolatedWorker,
      pdfDeps: { router: fakeRouter(requests) },
      lesson: { stageDir },
    });
    expect(res.exitCode).toBe(EXIT_OK);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 9)).toEqual(['lesson', 'apply-lms', '--plan', path, '--gate', 'G1', '--approve', plan.gates.G1.planSha256, '--only']);
    // Root opened no academy_read store.
    expect(existsSync(join(base, 'root-store'))).toBe(false);
  });

  test('edu_ops_lesson_r4_root_runs_lms_part_in_worker: the host stores are unchanged by every lesson test', () => {
    expect(hostStamp()).toBe(HOST_STAMP_AT_LOAD);
  });
});
