import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcademyCredential, AcademyPrincipal } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CLINIC_TOOL_FAMILY,
  CLINIC_WIRE,
  wireSha256OfPage,
  type ExpectedWireHashes,
  type WireFields,
} from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts';
import { GatedWriteLedger } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { loadClinicReprint } from '../src/clinic-reprint-cache.ts';
import type { ClinicPaperBackend, ClinicRawAnswer } from '../src/clinic-service.ts';
import type { ClinicWritePlan } from '../src/clinic.ts';
import { prepareWorkerArgs } from '../src/delegate.ts';
import { buildLessonPlan, type LessonSection } from '../src/lesson.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

// Synthetic values only: invented student/testing/course/book keys and synthetic print_list payloads; 0 live LMS calls.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });
const SK = '77001';
const TN = '88001';
const BASE_NOW = Date.parse('2031-03-11T09:00:00Z');

const CLINIC_HANDLER_HTML = `<html><script>function externOnCreateOneClinicPaper(a){return a;}</script></html>`;
const BOOK_HANDLER_HTML = `<html><script>function createBookIncorrectPapers(a){return a;}</script></html>`;
const EXPECTED_WIRES: ExpectedWireHashes = {
  clinic: wireSha256OfPage('clinic', CLINIC_HANDLER_HTML)!,
  bookIncorrect: wireSha256OfPage('book_incorrect', BOOK_HANDLER_HTML)!,
};

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-clinic-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function scoreReadbackResponse(studentKey: string, wrongCount = 2): string {
  const items = Array.from({ length: 4 }, (_, i) => ({
    exam_no: i + 1,
    scoring_result: i < wrongCount ? 'X' : 'O',
  }));
  return JSON.stringify({
    result: 'OK',
    print_list: [{ paper_type: 'score', pri_no: Number(studentKey), exam_list: items }],
  });
}

function wrongNoteResponse(studentKey: string, courseKey: string, _bookNo: string, testingNos: string[]): string {
  return JSON.stringify({
    result: 'ok',
    noteResultList: testingNos.map((n, i) => ({
      testing_no: Number(n),
      pri_no: Number(studentKey),
      cls_no: Number(courseKey),
      name: 'Synthetic Student',
      testing_name: `[유형다지기] [가우스] 6-${i + 1} Synthetic Section - Synthetic Student`,
      apply_date: '2031-03-10',
    })),
  });
}

function clinicCreatedResponse(studentKey: string, itemCount = 5, paperType: 'similar' | 'incorrect' = 'similar'): string {
  return JSON.stringify({
    result: 'OK',
    print_list: [
      {
        paper_type: paperType,
        stu_pri_no: Number(studentKey),
        examset_title: 'Synthetic Clinic',
        exam_list: Array.from({ length: itemCount }, (_, i) => ({ exam_no: i + 1, lecture_key: 40000 + i })),
      },
    ],
  });
}

function makeFakeBackend(opts: { wrongCount?: number; itemCount?: number; wireDrift?: boolean; writeMode?: 'ok' | 'nothing' | 'unparsed' | 'throw' } = {}) {
  const posts: { fields: WireFields; condition?: Record<string, unknown> }[] = [];
  const writes: { fields: WireFields; condition: Record<string, unknown> }[] = [];
  let wireDrift = opts.wireDrift ?? false;
  let writeMode = opts.writeMode ?? 'ok';
  let wrongCount = opts.wrongCount ?? 2;
  let itemCount = opts.itemCount ?? 5;

  const backend: ClinicPaperBackend = {
    async readClinicWirePage(path) {
      if (wireDrift) return '<html><script>function externOnCreateOneClinicPaper(a){return a+999;}</script></html>';
      return path === CLINIC_WIRE.clinic.page ? CLINIC_HANDLER_HTML : BOOK_HANDLER_HTML;
    },
    async postTestpageSelectEx(fields, onRawAnswer) {
      const cond = fields.condition ? (JSON.parse(fields.condition) as Record<string, unknown>) : undefined;
      posts.push({ fields, condition: cond });
      if (fields.p_process === 'getWrongAnswerNoteResult') {
        const req = JSON.parse(fields.answerNoteResult!) as { courseKeyList: string[]; bookNoList: string[]; userKeyList: string[] };
        return wrongNoteResponse(req.userKeyList[0]!, req.courseKeyList[0]!, req.bookNoList[0]!, ['88101', '88102']);
      }
      const isWrite =
        cond &&
        (((cond.similar as { create?: number } | undefined)?.create === 1) ||
          ((cond.advance as { create?: number } | undefined)?.create === 1) ||
          ((cond.incorrect as { create?: number } | undefined)?.create === 1));
      if (!isWrite) {
        return scoreReadbackResponse(String(cond?.pri_no ?? SK), wrongCount);
      }
      writes.push({ fields, condition: cond! });
      if (writeMode === 'throw') throw new Error('synthetic_socket_drop_after_post');
      if (writeMode === 'nothing') {
        const text = JSON.stringify({ result: 'OK', print_list: [] });
        const raw = new TextEncoder().encode(text);
        await onRawAnswer?.({ contentType: 'application/json', raw, sha256: 'a'.repeat(64) });
        return text;
      }
      if (writeMode === 'unparsed') {
        const text = '<html>unexpected proxy error page</html>';
        const raw = new TextEncoder().encode(text);
        await onRawAnswer?.({ contentType: 'text/html', raw, sha256: 'b'.repeat(64) } as ClinicRawAnswer);
        return text;
      }
      const paperType = (cond?.incorrect as { create?: number } | undefined)?.create === 1 ? 'incorrect' : 'similar';
      const text = clinicCreatedResponse(SK, itemCount, paperType);
      const raw = new TextEncoder().encode(text);
      await onRawAnswer?.({ contentType: 'application/json', raw, sha256: 'c'.repeat(64) });
      return text;
    },
  };
  return {
    backend,
    posts,
    writes,
    setWriteMode: (m: 'ok' | 'nothing' | 'unparsed' | 'throw') => {
      writeMode = m;
    },
    setWireDrift: (v: boolean) => {
      wireDrift = v;
    },
    setWrongCount: (n: number) => {
      wrongCount = n;
    },
    setItemCount: (n: number) => {
      itemCount = n;
    },
  };
}

function makeOverrides(base: string, backend: ClinicPaperBackend, clock: () => number = () => BASE_NOW): CliRuntimeOverrides {
  return {
    storeDir: join(base, 'store'),
    principal: PRINCIPAL,
    credential,
    now: clock,
    clinic: {
      ledgerPath: join(base, 'ledger.jsonl'),
      reprintRoot: join(base, 'reprint'),
      evidenceRoot: join(base, 'http-ack'),
      approvalsDir: join(base, 'approvals'),
      backend,
      expectedWireHashes: EXPECTED_WIRES,
    },
    lesson: {
      ledgerPath: join(base, 'ledger.jsonl'),
      reprintRoot: join(base, 'reprint'),
      evidenceRoot: join(base, 'http-ack'),
      clinicBackend: backend,
    },
  };
}

describe('edu-ops clinic plan|save|reconcile (specs/edu-ops/clinic-paper.md)', () => {
  test('edu_ops_clinic_r1_plan_supports_multiply_divide_custom_and_book_incorrect', async () => {
    const base = tmp();
    const fake = makeFakeBackend();
    const o = makeOverrides(base, fake.backend);

    // 1. divide mode
    const divPlanPath = join(base, 'plan-divide.json');
    const divRes = await runCli(
      ['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'divide', '--similar-count', '12', '--advance', '--advance-count', '4', '--out', divPlanPath],
      o,
    );
    expect(divRes.exitCode).toBe(EXIT_OK);
    expect(fake.writes).toHaveLength(0);
    const divPlan = JSON.parse(readFileSync(divPlanPath, 'utf8')) as ClinicWritePlan;
    expect(divPlan.schema).toBe('edu-ops.clinic-plan/1');
    expect(divPlan.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(divPlan.change).toEqual({
      kind: 'clinic',
      studentKey: SK,
      testingNo: TN,
      clinicMode: 'divide',
      similar: { create: 1, mode: 'divide', exam_cnt: 12 },
      advance: { create: 1, mode: 'divide', exam_cnt: 4 },
    });
    expect(statSync(divPlanPath).mode & 0o777).toBe(0o600);

    // 2. custom mode with --pat-list file
    const patsPath = join(base, 'pats.json');
    const patList = [
      { pat_no: 12345, d4_cnt: 0, d3_cnt: 2, d2_cnt: 1, d1_cnt: 0 },
      { pat_no: 12346, d4_cnt: 1, d3_cnt: 0, d2_cnt: 0, d1_cnt: 0 },
    ];
    writeFileSync(patsPath, JSON.stringify(patList));
    const customPlanPath = join(base, 'plan-custom.json');
    const customRes = await runCli(
      ['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'custom', '--pat-list', patsPath, '--out', customPlanPath],
      o,
    );
    expect(customRes.exitCode).toBe(EXIT_OK);
    const customPlan = JSON.parse(readFileSync(customPlanPath, 'utf8')) as ClinicWritePlan;
    expect(customPlan.change).toEqual({
      kind: 'clinic',
      studentKey: SK,
      testingNo: TN,
      clinicMode: 'custom',
      similar: { create: 1, mode: 'custom', exam_cnt: 0, pat_list: patList },
      advance: { create: 0 },
    });

    // 3. book_incorrect mode
    const bookPlanPath = join(base, 'plan-book.json');
    const bookRes = await runCli(
      ['clinic', 'plan', SK, '--course-key', '501', '--book-no', '12', '--testing-nos', '88101', '--out', bookPlanPath],
      o,
    );
    expect(bookRes.exitCode).toBe(EXIT_OK);
    const bookPlan = JSON.parse(readFileSync(bookPlanPath, 'utf8')) as ClinicWritePlan;
    expect(bookPlan.change).toEqual({
      kind: 'book_incorrect',
      studentKey: SK,
      courseKey: '501',
      bookNo: '12',
      testingNos: ['88101'],
    });
    expect(bookPlan.testingSources?.length).toBe(1);

    // 4. 100-point attempt (0 wrong items) refuses clinic_no_wrong_items
    fake.setWrongCount(0);
    const noWrong = await runCli(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'divide'], o);
    expect(noWrong.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noWrong.stdout).reasonCode).toBe('clinic_no_wrong_items');
    fake.setWrongCount(2);

    // 5. Observed wire drift refuses wire_hash_mismatch with 0 writes
    fake.setWireDrift(true);
    const drifted = await runCli(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'divide'], o);
    expect(drifted.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(drifted.stdout).reasonCode).toBe('wire_hash_mismatch');
    fake.setWireDrift(false);

    // 6. Missing/non-numeric student refuses public_scope_forbidden with 0 writes
    const pub = await runCli(['clinic', 'plan', '--testing-no', TN, '--mode', 'divide'], o);
    expect(pub.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(pub.stdout).reasonCode).toBe('public_scope_forbidden');
    expect(fake.writes).toHaveLength(0);

    // 7. Root worker argument preparation handles --pat-list and refuses /root paths
    expect(() => prepareWorkerArgs(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'custom', '--pat-list', '/root/secret.json'], '/tmp')).toThrow(
      'worker_path_inaccessible',
    );
  });

  test('edu_ops_clinic_r2_approval_expiry_single_use_and_legacy_ledger_guard', async () => {
    const base = tmp();
    let now = BASE_NOW;
    const fake = makeFakeBackend({ itemCount: 4 });
    const o = makeOverrides(base, fake.backend, () => now);
    const planPath = join(base, 'plan.json');
    const patJson = JSON.stringify([{ pat_no: 55501, d4_cnt: 0, d3_cnt: 2, d2_cnt: 2, d1_cnt: 0 }]);

    expect(
      (await runCli(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'custom', '--pat-list-json', patJson, '--out', planPath], o)).exitCode,
    ).toBe(EXIT_OK);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as ClinicWritePlan;
    const postsBefore = fake.posts.length;

    // Missing approval -> 0 HTTP calls
    const noApp = await runCli(['clinic', 'save', '--plan', planPath], o);
    expect(noApp.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApp.stdout).reasonCode).toBe('user_approval_required');
    expect(fake.posts.length).toBe(postsBefore);

    // Tampered expiresAt -> approval_plan_mismatch, 0 HTTP calls
    const tamperedPath = join(base, 'tampered.json');
    writeFileSync(tamperedPath, JSON.stringify({ ...plan, expiresAt: new Date(BASE_NOW + 99_999_999).toISOString() }));
    const tampered = await runCli(['clinic', 'save', '--plan', tamperedPath, '--approve', plan.planSha256], o);
    expect(tampered.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(tampered.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(fake.posts.length).toBe(postsBefore);

    // Expired plan -> approval_expired, 0 HTTP calls
    now = BASE_NOW + 16 * 60 * 1000;
    const expired = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(expired.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(expired.stdout).reasonCode).toBe('approval_expired');
    expect(fake.posts.length).toBe(postsBefore);
    now = BASE_NOW + 1000;

    // Legacy MCP open write_dispatched attempt in shared ledger blocks save with reconcile_blocks_retry & 0 writes
    const ledger = new GatedWriteLedger(join(base, 'ledger.jsonl'));
    ledger.append({
      kind: 'attempt',
      attemptId: 'legacy-mcp-open-1',
      tool: CLINIC_TOOL_FAMILY,
      reviewToken: 'f'.repeat(64),
      changeSha256: 'e'.repeat(64),
      studentKey: SK,
      scopeKey: `clinic:${TN}`,
      runId: 'legacy-run-1',
      step: 'write_dispatched',
      state: 'open',
      at: new Date(BASE_NOW - 60_000).toISOString(),
    });
    const blocked = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(blocked.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(blocked.stdout).reasonCode).toBe('reconcile_blocks_retry');
    expect(fake.writes).toHaveLength(0);
  });

  test('edu_ops_clinic_r3_save_wire_payload_reprint_cache_evidence_and_unverified', async () => {
    const base = tmp();
    const fake = makeFakeBackend({ itemCount: 4 });
    const o = makeOverrides(base, fake.backend);
    const patList = [{ pat_no: 55501, d4_cnt: 0, d3_cnt: 2, d2_cnt: 2, d1_cnt: 0 }];
    const planPath = join(base, 'custom-save-plan.json');

    expect(
      (await runCli(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'custom', '--pat-list-json', JSON.stringify(patList), '--out', planPath], o))
        .exitCode,
    ).toBe(EXIT_OK);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as ClinicWritePlan;

    // 1. Happy path custom save: exact wire payload, reprint cache written, confirmedItems read back, second save replays with 0 writes
    const saved = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(saved.exitCode).toBe(EXIT_OK);
    const savedData = JSON.parse(saved.stdout).data;
    expect(savedData).toMatchObject({
      status: 'saved',
      kind: 'clinic',
      studentKey: SK,
      scopeKey: `clinic:${TN}`,
      confirmedItems: 4,
      reprintCached: true,
      academyWrites: 1,
      parentSends: 0,
      automaticRetryAllowed: false,
    });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.condition).toMatchObject({
      testing_no: Number(TN),
      pri_no: Number(SK),
      similar: { create: 1, mode: 'custom', exam_cnt: 0, pat_list: patList },
      advance: { create: 0 },
    });
    const reprint = loadClinicReprint(join(base, 'reprint'), savedData.attemptId);
    expect(reprint.printList[0]!.exam_list).toHaveLength(4);

    const postsBeforeReplay = fake.posts.length;
    const replay = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(replay.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(replay.stdout).data.approval.replay).toBe(true);
    expect(JSON.parse(replay.stdout).data.academyWrites).toBe(0);
    expect(fake.posts.length).toBe(postsBeforeReplay);

    // 2. clinic_nothing_created closes absent so it does not leave an open attempt blocking a fresh plan
    const tn2 = '88002';
    const plan2Path = join(base, 'nothing-plan.json');
    expect((await runCli(['clinic', 'plan', SK, '--testing-no', tn2, '--mode', 'divide', '--similar-count', '6', '--out', plan2Path], o)).exitCode).toBe(
      EXIT_OK,
    );
    const plan2 = JSON.parse(readFileSync(plan2Path, 'utf8')) as ClinicWritePlan;
    fake.setWriteMode('nothing');
    const nothing = await runCli(['clinic', 'save', '--plan', plan2Path, '--approve', plan2.planSha256], o);
    expect(nothing.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(nothing.stdout).reasonCode).toBe('clinic_nothing_created');
    // Planning again succeeds because the attempt was closed absent.
    fake.setWriteMode('ok');
    expect((await runCli(['clinic', 'plan', SK, '--testing-no', tn2, '--mode', 'divide', '--similar-count', '6'], o)).exitCode).toBe(EXIT_OK);

    // 3. Unparsed write answer -> exit 3 unverified, raw evidence kept, reconcile refuses reconcile_blocks_retry
    const tn3 = '88003';
    const plan3Path = join(base, 'unparsed-plan.json');
    expect((await runCli(['clinic', 'plan', SK, '--testing-no', tn3, '--mode', 'divide', '--similar-count', '8', '--out', plan3Path], o)).exitCode).toBe(
      EXIT_OK,
    );
    const plan3 = JSON.parse(readFileSync(plan3Path, 'utf8')) as ClinicWritePlan;
    fake.setWriteMode('unparsed');
    const unv = await runCli(['clinic', 'save', '--plan', plan3Path, '--approve', plan3.planSha256], o);
    expect(unv.exitCode).toBe(EXIT_UNAVAILABLE);
    const unvData = JSON.parse(unv.stdout).data;
    expect(unvData).toMatchObject({ status: 'unverified', effectStatus: 'unknown', automaticRetryAllowed: false });
    expect(existsSync(join(base, 'http-ack', `${unvData.attemptId}.json`))).toBe(true);
    expect(readdirSync(join(base, 'http-ack'))).toContain(`${unvData.attemptId}.json`);

    // Re-running save with same approval refuses approval_already_used with 0 HTTP calls
    const postsBeforeReapply = fake.posts.length;
    const reapply = await runCli(['clinic', 'save', '--plan', plan3Path, '--approve', plan3.planSha256], o);
    expect(reapply.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(reapply.stdout).reasonCode).toBe('approval_already_used');
    expect(fake.posts.length).toBe(postsBeforeReapply);

    // Reconcile reports reconcile_blocks_retry for indeterminate response_unparsed
    const rec = await runCli(['clinic', 'reconcile', '--plan', plan3Path], o);
    expect(rec.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(rec.stdout).reasonCode).toBe('reconcile_blocks_retry');
  });

  test('edu_ops_clinic_r4_reconcile_and_lesson_divide_custom_modes', async () => {
    const base = tmp();
    const fake = makeFakeBackend({ itemCount: 10 });
    const o = makeOverrides(base, fake.backend);
    const ledger = new GatedWriteLedger(join(base, 'ledger.jsonl'));

    // 1. Reconcile settles an open `response_received` attempt as `persisted` with 0 writes
    const planPath = join(base, 'rec-plan.json');
    expect((await runCli(['clinic', 'plan', SK, '--testing-no', '88009', '--mode', 'divide', '--similar-count', '10', '--out', planPath], o)).exitCode).toBe(
      EXIT_OK,
    );
    ledger.append({
      kind: 'attempt',
      attemptId: 'legacy-received-1',
      tool: CLINIC_TOOL_FAMILY,
      reviewToken: 'a'.repeat(64),
      changeSha256: 'b'.repeat(64),
      studentKey: SK,
      scopeKey: 'clinic:88009',
      runId: 'legacy-run-2',
      step: 'response_received',
      state: 'open',
      responseSha256: 'c'.repeat(64),
      paperKeys: [],
      at: new Date(BASE_NOW - 10_000).toISOString(),
    });
    const rec = await runCli(['clinic', 'reconcile', '--plan', planPath], o);
    expect(rec.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rec.stdout).data).toMatchObject({ status: 'reconciled', outcome: 'persisted', attemptId: 'legacy-received-1', lmsWrites: 0 });
    expect(fake.writes).toHaveLength(0);

    // 2. lesson plan with clinicMode='divide' builds divide G1 change and lesson apply honors it (no longer hardcoded multiply x1)
    const section: LessonSection = {
      testingNo: '88010',
      paperNo: '988010',
      title: '[유형다지기] [가우스] 6-5 마름모와 사다리꼴의 넓이',
      label: '가우스 6-5 유형다지기',
      family: 'book_section',
      takenDate: '2031-03-11',
      score: 70,
      itemCount: 10,
      wrongOrdinals: [2, 5, 8],
      wrongPatNos: ['101', '102'],
      predictedItems: 2,
      itemsObserved: true,
      clinicked: null,
    };
    const lessonPlan = buildLessonPlan({
      date: '2031-03-11',
      nowMs: BASE_NOW,
      studentKey: SK,
      previousLesson: null,
      todayRecords: [],
      prestudyWaiting: [],
      sections: [section],
      since: '2031-02-25',
      clinicMode: 'divide',
      clinicCount: 10,
      dt: { status: 'no_anchor', sem: null, unit: null, papers: [], notFound: [], reads: 0, readPaperNos: [] },
      lmsCalls: 1,
    });
    expect(lessonPlan.gates.G1.clinics[0]!.change).toEqual({
      kind: 'clinic',
      studentKey: SK,
      testingNo: '88010',
      clinicMode: 'divide',
      createSimilar: true,
      similarCount: 10,
    });
    expect(lessonPlan.gates.G1.clinics[0]!.predictedItems).toBe(10);

    // Apply that divide lesson plan (with --no-render so no PC needed) -> verifies divide wire payload sent!
    const lpPath = join(base, 'lesson-divide-plan.json');
    writeFileSync(lpPath, JSON.stringify(lessonPlan));
    const lessonBackend: ClinicPaperBackend = { postTestpageSelectEx: fake.backend.postTestpageSelectEx };
    const applyRes = await runCli(
      ['lesson', 'apply', '--plan', lpPath, '--gate', 'G1', '--approve', lessonPlan.gates.G1.planSha256, '--no-render'],
      { ...o, lesson: { ...o.lesson, clinicBackend: lessonBackend } },
    );
    expect(applyRes.exitCode).toBe(EXIT_OK);
    const applyData = JSON.parse(applyRes.stdout).data;
    expect(applyData.clinics[0]).toMatchObject({ testingNo: '88010', status: 'saved', confirmedItems: 10 });
    expect(fake.writes[0]!.condition).toMatchObject({
      testing_no: 88010,
      pri_no: Number(SK),
      similar: { create: 1, mode: 'divide', exam_cnt: 10 },
      advance: { create: 0 },
    });
  });

  test('edu_ops_clinic_r5_owner_session_failure_before_save_refuses_and_keeps_the_approval', async () => {
    const base = tmp();
    const fake = makeFakeBackend({ itemCount: 4 });
    const o = makeOverrides(base, fake.backend);
    const planPath = join(base, 'session-fail-plan.json');
    expect((await runCli(['clinic', 'plan', SK, '--testing-no', TN, '--mode', 'multiply', '--out', planPath], o)).exitCode).toBe(EXIT_OK);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as ClinicWritePlan;

    // No fake backend: the save goes through the owner session, whose transport fails before any write is possible.
    let calls = 0;
    const failing: CliRuntimeOverrides = {
      ...o,
      transport: (async () => {
        calls += 1;
        throw new Error('network down');
      }) as unknown as NonNullable<CliRuntimeOverrides['transport']>,
      clinic: { ...o.clinic!, backend: undefined },
    };
    const refused = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], failing);
    expect(refused.exitCode).not.toBe(EXIT_OK);
    expect(refused.stdout).not.toContain('clinic_save_effect_unknown');
    expect(refused.stdout).not.toContain('"status": "unverified"');
    expect(fake.writes.length).toBe(0);
    // The approval was released, not burned: the same plan saves once the session works.
    expect(existsSync(join(base, 'approvals', `${plan.planSha256}.json`))).toBe(false);
    const saved = await runCli(['clinic', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(saved.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(saved.stdout).data).toMatchObject({ status: 'saved', academyWrites: 1 });
    expect(calls).toBeGreaterThan(0);
  });
});
