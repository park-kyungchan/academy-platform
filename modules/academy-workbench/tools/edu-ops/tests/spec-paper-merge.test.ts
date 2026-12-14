import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PdfRouter, RouterPaperRequest, RouterRenderResult } from '../../edu-ops-pdf/src/router.ts';
import { AcademyReadCache } from '../src/cache.ts';
import { runCli } from '../src/cli.ts';
import {
  CLINIC_MULTIPLY_X1_RULE,
  CLINIC_REPRINT_SCHEMA,
  deriveSectionLabel,
  loadClinicReprintReadOnly,
  mergePrintSources,
  previewClinicCountFromAttempt,
  stampExamSectionLabel,
} from '../src/paper-merge.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-merge-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSyntheticReprint(
  dir: string,
  opts: {
    attemptId: string;
    studentKey: string;
    testingNo: string;
    savedAt?: string;
    examsetType: string;
    examsetTitle: string;
    subTitle: string;
    studentName?: string;
    exams: Array<{
      lecture_key: number;
      pat_name: string;
      sel_type: 'obj' | 'sbj' | 'des';
      difficulty?: number;
      pat_no?: number;
    }>;
    includeAnswerEntry?: boolean;
  },
): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const similarItem: Record<string, unknown> = {
    print_type: 'each',
    paper_type: 'similar',
    examset_type: opts.examsetType,
    examset_title: opts.examsetTitle,
    sub_title: opts.subTitle,
    student_name: opts.studentName ?? '홍길동',
    pri_no: Number(opts.studentKey),
    create_answer: 1,
    answer_option: { add_explain: 1 },
    exam_dispose_type: 'line',
    exam_spacer: 5,
    add_answer: 0,
    add_explain: 0,
    add_pat: 1,
    add_code: 1,
    add_difficulty: 1,
    stage_id: 'mid',
    theme_type: 'ganga/theme/1-test',
    theme_color: '1',
    logo: 'https://storage.studyq.net/school_data/88001/88001-logo.png',
    exam_list: opts.exams.map((e, i) => ({
      exam_no: i + 1,
      lecture_key: e.lecture_key,
      exam_code: String(e.lecture_key),
      pat_name: e.pat_name,
      ...(e.pat_no !== undefined ? { pat_no: e.pat_no } : {}),
      sel_type: e.sel_type,
      difficulty: e.difficulty ?? 2,
      examtext_key: 0,
      text_height: 0,
      obj_option: e.sel_type === 'obj' ? 'Y' : 'N',
      sbj_option: e.sel_type === 'sbj' ? 'Y' : 'N',
      des_option: e.sel_type === 'des' ? 'D' : 'N',
      exam_size_list: [{ exam_type: e.sel_type, exam_height: 320, obj_height: 120, answer_height: 40, explain_height: 200 }],
    })),
  };
  const printList: Record<string, unknown>[] = [similarItem];
  if (opts.includeAnswerEntry) {
    printList.push({
      print_type: 'each',
      paper_type: 'answer',
      add_answer: 1,
      add_explain: 0,
      add_pat: 0,
      add_code: 0,
      add_difficulty: 0,
      exam_dispose_type: 'line',
      exam_spacer: 5,
      user_list: [{ pri_no: Number(opts.studentKey), exam_list: similarItem.exam_list }],
    });
  }
  const entry = {
    schemaVersion: CLINIC_REPRINT_SCHEMA,
    attemptId: opts.attemptId,
    kind: 'clinic',
    studentKey: opts.studentKey,
    scopeKey: `clinic:${opts.testingNo}`,
    keyNo: opts.testingNo,
    savedAt: opts.savedAt ?? '2031-03-10T10:00:00.000Z',
    printList,
  };
  const filePath = join(dir, `${opts.attemptId}.json`);
  writeFileSync(filePath, JSON.stringify(entry) + '\n', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

describe('merged clinic/paper printing, section labels (all books), and multiply x1 preview', () => {
  test('deriveSectionLabel covers ALL book families and paper headers while stripping student names', () => {
    const cases: Array<[Parameters<typeof deriveSectionLabel>[0], string]> = [
      // Gauss sections
      [{ testingName: '[필수예제] [가우스] 5-1 직사각형 6개로 둘러싸인 도형 - 홍길동', studentName: '홍길동' }, '가우스 5-1 필수예제'],
      [{ testingName: '[유형다지기] [가우스] 4-4 (자연수)×(소수)의 계산 - 홍길동' }, '가우스 4-4 유형다지기'],
      [{ testingName: '[실력쌓기] [가우스] 6-5 마름모와 사다리꼴의 넓이 - 홍길동' }, '가우스 6-5 실력쌓기'],
      [{ testingName: '[대단원총괄평가] [가우스] 6단원 다각형의 둘레와 넓이 대단원 총괄 - 홍길동' }, '가우스 6단원 대단원총괄'],
      [{ testingName: '[대단원총괄평가] [가우스] 8 통계 대단원 총괄 - 홍길동' }, '가우스 8단원 대단원총괄'],
      // Davinci sections
      [{ testingName: '[필수예제] [다빈치] 2-2 약수와 배수 (2) - 김철수' }, '다빈치 2-2 필수예제'],
      [{ testingName: '[실력다지기] [다빈치] 2-2 약수와 배수 (2) - 김철수' }, '다빈치 2-2 실력다지기'],
      [{ testingName: '[실력올리기] [다빈치] 2-1 약수와 배수 (1) - 김철수' }, '다빈치 2-1 실력올리기'],
      [{ testingName: '[만점도전] [다빈치] 6-2 다각형(2) - 김철수' }, '다빈치 6-2 만점도전'],
      [{ testingName: '[대단원총괄평가] [다빈치] 2단원 약수와 배수 대단원 총괄 - 김철수' }, '다빈치 2단원 대단원총괄'],
      [{ testingName: '[대단원 TEST] [다빈치] 5 기본 도형 대단원 총괄 - 김철수' }, '다빈치 5단원 대단원TEST'],
      // Gauss Plus workbook (including hyphenated topic prose!)
      [{ testingName: '[강아워크북평가] 3-3 [유형 19] 일차식의 덧셈과 뺄셈의 활용 - 홍길동' }, '가우스플러스 3-3 유형19'],
      [{ testingName: '[강아워크북평가] 2-3 [유형 18] 유리수의 덧셈과 뺄셈의 활용 - 수직선 - 홍길동' }, '가우스플러스 2-3 유형18'],
      // DT/ZT (regular, advanced, range, grand unit)
      [{ testingName: '[DT/ZT] 2-4-4 (자연수)×(1보다 큰 소수)의 계산 - 박영희' }, 'DT/ZT 2-4-4'],
      [{ testingName: '[DT/ZT] [발전] 2-4-6 (소수)×(소수)의 계산 - 박영희' }, 'DT/ZT 발전 2-4-6'],
      [{ testingName: '[DT/ZT] 2-2-3 진분수의 곱셈~2-2-4 여러 가지 분수의 곱셈 - 박영희' }, 'DT/ZT 2-2-3~4'],
      [{ testingName: '[DT/ZT] 2 정수와 유리수 대단원 총괄 - 박영희' }, 'DT/ZT 2단원 총괄'],
      // 단원평가
      [{ testingName: '[단원평가] 1-4 순환소수를 포함한 식의 계산(1) - 홍길동' }, '단원평가 1-4'],
      [{ testingName: '[단원평가] 2-4 소수의 곱셈 대단원 총괄 - 홍길동' }, '단원평가 2-4 총괄'],
      // 학력인증평가
      [{ testingName: '[학력인증평가] [22개정] 중1-1학기 학기용(재시험용) - 홍길동' }, '학력인증 중1-1 재시험'],
      [{ testingName: '[학력인증평가] [22개정] 초5-1학기 학기용 - 박영희' }, '학력인증 초5-1'],
      // Euler 실전 master
      [{ testingName: '[실전 master(level1)] [오일러-실전master](level1) Ⅴ. 도형의 성질 - 홍길동' }, '오일러 실전L1 Ⅴ. 도형의 성질'],
      // Existing paper header from getTestExamList (examset_type + sub_title without leading kind bracket)
      [
        {
          examsetType: '실력쌓기',
          examsetTitle: '[(2022 개정) 초5] 실력쌓기',
          subTitle: '[가우스] 6-5 마름모와 사다리꼴의 넓이',
        },
        '가우스 6-5 실력쌓기',
      ],
      [
        {
          examsetType: '단원평가',
          examsetTitle: '[(2022 개정) 초5] 단원평가 - 대단원 총괄',
          subTitle: '[가우스] 4단원 소수의 곱셈 대단원 총괄',
        },
        '가우스 4단원 대단원총괄',
      ],
    ];

    for (const [input, expected] of cases) {
      const label = deriveSectionLabel(input);
      expect(label).toBe(expected);
      expect(label).not.toContain('홍길동');
      expect(label).not.toContain('김철수');
      expect(label).not.toContain('박영희');
    }
  });

  test('stampExamSectionLabel uses dedicated exam_part on obj/sbj and falls back to pat_name on des items', () => {
    const obj = stampExamSectionLabel(
      { exam_no: 1, sel_type: 'obj', pat_name: '어떤 식 구하기' },
      '가우스플러스 3-3 유형21',
      'auto',
    );
    expect(obj.usedPatNameFallback).toBe(false);
    expect(obj.row.exam_part).toBe('가우스플러스 3-3 유형21');
    expect(obj.row.pat_name).toBe('어떤 식 구하기');

    const des = stampExamSectionLabel(
      { exam_no: 2, sel_type: 'des', pat_name: '다항식' },
      '가우스플러스 3-2 유형11',
      'auto',
    );
    expect(des.usedPatNameFallback).toBe(true);
    expect(des.row.exam_part).toBe('가우스플러스 3-2 유형11');
    expect(des.row.pat_name).toBe('가우스플러스 3-2 유형11 · 다항식');

    // Idempotent: never double-prefixes pat_name
    const des2 = stampExamSectionLabel(des.row, '가우스플러스 3-2 유형11', 'auto');
    expect(des2.row.pat_name).toBe('가우스플러스 3-2 유형11 · 다항식');

    // Explicit pat_name mode stamps pat_name on all item types
    const patOnly = stampExamSectionLabel(
      { exam_no: 3, sel_type: 'sbj', pat_name: '약수 구하기' },
      '다빈치 2-1 실력올리기',
      'pat_name',
    );
    expect(patOnly.row.exam_part).toBeUndefined();
    expect(patOnly.row.pat_name).toBe('다빈치 2-1 실력올리기 · 약수 구하기');
  });

  test('previewClinicCountFromAttempt reports multiply x1 = 1 item per distinct wrong pattern (pat_no)', () => {
    const preview = previewClinicCountFromAttempt(
      '20990001',
      [
        { result: 'O', patNo: '101', patName: '유형A' },
        { result: 'X', patNo: '102', patName: '유형B' },
        { result: 'X', patNo: '102', patName: '유형B' },
        { result: 'X', patNo: '102', patName: '유형B' },
        { result: 'X', patNo: '103', patName: '유형C' },
        { result: 'X', patNo: '103', patName: '유형C' },
      ],
      1,
    );
    expect(preview.wrongItemCount).toBe(5);
    expect(preview.distinctWrongPatCount).toBe(2);
    expect(preview.expectedSimilarItems).toBe(2); // 1 per distinct pat_no, NOT 5!
    expect(preview.rule).toBe(CLINIC_MULTIPLY_X1_RULE);
    expect(preview.summary).toContain('not 1 per wrong item');

    const previewX2 = previewClinicCountFromAttempt(
      '20990001',
      [
        { result: 'X', patNo: '102', patName: '유형B' },
        { result: 'X', patNo: '102', patName: '유형B' },
        { result: 'X', patNo: '103', patName: '유형C' },
      ],
      2,
    );
    expect(previewX2.wrongItemCount).toBe(3);
    expect(previewX2.distinctWrongPatCount).toBe(2);
    expect(previewX2.expectedSimilarItems).toBe(4);
  });

  test('edu-ops pdf merge preserves exact source order across clinics + cached paper, stamps labels, and renders student + answer PDFs', async () => {
    const dir = makeTempDir();
    const reprintDir = join(dir, 'reprint');
    const storeDir = join(dir, 'store');

    makeSyntheticReprint(reprintDir, {
      attemptId: 'att-wb-des',
      studentKey: '77001',
      testingNo: '20880001',
      examsetType: '강아워크북평가',
      examsetTitle: '강아워크북평가 [유사 클리닉]',
      subTitle: '[강아워크북평가] 3-2 [유형 11] 다항식 - 홍길동',
      exams: [{ lecture_key: 110001, pat_name: '다항식', sel_type: 'des', pat_no: 5001 }],
      includeAnswerEntry: true,
    });
    makeSyntheticReprint(reprintDir, {
      attemptId: 'att-davinci',
      studentKey: '77001',
      testingNo: '20880002',
      examsetType: '실력다지기',
      examsetTitle: '실력다지기 [유사 클리닉]',
      subTitle: '[실력다지기] [다빈치] 2-2 약수와 배수 (2) - 홍길동',
      exams: [
        { lecture_key: 110002, pat_name: '최대공약수의 활용', sel_type: 'obj', pat_no: 5002 },
        { lecture_key: 110003, pat_name: '최소공배수의 활용', sel_type: 'sbj', pat_no: 5003 },
      ],
    });

    // Seed Tier 0 cached existing paper + Tier 1 attempt items for multiply x1 preview enrichment.
    const cache = new AcademyReadCache({ storeDir, ontRunner: null });
    cache.putEnvelope({
      cacheKey: 'paper:660001:2',
      tier: 'tier0_immutable',
      entityKind: 'item_bank_entry',
      scopeKey: 'paper_660001',
      payload: {
        paperNo: '660001',
        header: {
          examset_type: '실력쌓기',
          examset_title: '[(2022 개정) 초5] 실력쌓기',
          sub_title: '[가우스] 6-5 마름모와 사다리꼴의 넓이',
          theme_type: 'ganga/theme/7-test',
          theme_color: '1',
        },
        examList: [
          {
            lecture_key: 220001,
            pat_no: 6001,
            pat_name: '마름모의 넓이',
            sel_type: 'obj',
            difficulty: 2,
            stage_id: 'elem',
            exam_size_list: '[{"exam_type":"obj","exam_height":350,"obj_height":150,"answer_height":40,"explain_height":220}]',
          },
          {
            lecture_key: 220002,
            pat_no: 6002,
            pat_name: '사다리꼴의 넓이',
            sel_type: 'sbj',
            difficulty: 3,
            stage_id: 'elem',
            exam_size_list: '[{"exam_type":"sbj","exam_height":360,"obj_height":0,"answer_height":45,"explain_height":240}]',
          },
        ],
      },
    });
    cache.upsertAttemptItems([
      {
        student_id: '77001',
        testing_no: '20880002',
        paper_no: '660099',
        ass_no: '1002',
        ordinal: 1,
        lecture_key: '110090',
        outer_lecture_key: '',
        pat_no: '5002',
        pat_name: '최대공약수의 활용',
        item_type: 'obj',
        difficulty: 2,
        max_score: 25,
        score: 0,
        result: 'X',
        source_call: 'getStudyResultSingleTestingSingleUser',
        observed_at: '2031-03-10T09:00:00.000Z',
      },
      {
        student_id: '77001',
        testing_no: '20880002',
        paper_no: '660099',
        ass_no: '1002',
        ordinal: 2,
        lecture_key: '110091',
        outer_lecture_key: '',
        pat_no: '5002',
        pat_name: '최대공약수의 활용',
        item_type: 'obj',
        difficulty: 2,
        max_score: 25,
        score: 0,
        result: 'X',
        source_call: 'getStudyResultSingleTestingSingleUser',
        observed_at: '2031-03-10T09:00:00.000Z',
      },
      {
        student_id: '77001',
        testing_no: '20880002',
        paper_no: '660099',
        ass_no: '1002',
        ordinal: 3,
        lecture_key: '110092',
        outer_lecture_key: '',
        pat_no: '5003',
        pat_name: '최소공배수의 활용',
        item_type: 'sbj',
        difficulty: 2,
        max_score: 25,
        score: 0,
        result: 'X',
        source_call: 'getStudyResultSingleTestingSingleUser',
        observed_at: '2031-03-10T09:00:00.000Z',
      },
    ]);
    cache.close();

    // 1. Dry-run preview with mixed order: clinic -> paper -> scope (3 sources, 5 items)
    const outJson = join(dir, 'merged-preview.json');
    const dryRes = await runCli(
      [
        'pdf',
        'merge',
        '--clinic',
        'att-wb-des',
        '--paper-no',
        '660001',
        '--scope',
        '20880002',
        '--student-key',
        '77001',
        '--reprint-dir',
        reprintDir,
        '--store-dir',
        storeDir,
        '--cache-only',
        '--dispose',
        'd2',
        '--spacer',
        '4',
        '--variant',
        'both',
        '--out-json',
        outJson,
        '--dry-run',
      ],
      { env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' } },
    );
    expect(dryRes.exitCode).toBe(EXIT_OK);
    const dryData = JSON.parse(dryRes.stdout).data;
    expect(dryData.status).toBe('preview');
    expect(dryData.preview.totalItems).toBe(5);
    expect(dryData.preview.estimatedPages).toEqual({ d2: 3, d4: 2, d6: 1, line: null });
    expect(dryData.preview.desItemsUsingPatNameFallback).toBe(1);
    expect(dryData.preview.clinicMultiplyRule).toBe(CLINIC_MULTIPLY_X1_RULE);
    // Source #3 (scope:20880002) had 3 wrong items across 2 distinct pat_nos -> expectedMultiplyX1Count = 2!
    expect(dryData.preview.sources.map((s: { derivedLabel: string }) => s.derivedLabel)).toEqual([
      '가우스플러스 3-2 유형11',
      '가우스 6-5 실력쌓기',
      '다빈치 2-2 실력다지기',
    ]);
    expect(dryData.preview.sources[2].sourceWrongItemCount).toBe(3);
    expect(dryData.preview.sources[2].sourceWrongDistinctPatCount).toBe(2);
    expect(dryData.preview.sources[2].expectedMultiplyX1Count).toBe(2);

    // Verify exact merged item order (1..5), renumbering, exam_size_list parsing, and section stamping
    const exams = dryData.studentItem.exam_list as Record<string, unknown>[];
    expect(exams.map((e) => e.exam_no)).toEqual([1, 2, 3, 4, 5]);
    expect(exams.map((e) => e.lecture_key)).toEqual([110001, 220001, 220002, 110002, 110003]);
    expect(exams.map((e) => e.exam_part)).toEqual([
      '가우스플러스 3-2 유형11',
      '가우스 6-5 실력쌓기',
      '가우스 6-5 실력쌓기',
      '다빈치 2-2 실력다지기',
      '다빈치 2-2 실력다지기',
    ]);
    // des item #1 got pat_name prefix fallback; obj/sbj items #2..#5 kept clean pat_name!
    expect(exams[0]!.pat_name).toBe('가우스플러스 3-2 유형11 · 다항식');
    expect(exams[1]!.pat_name).toBe('마름모의 넓이');
    expect(Array.isArray(exams[1]!.exam_size_list)).toBe(true);
    expect(exams[1]!.exam_code).toBe('220001');
    expect(dryData.studentItem.paper_type).toBe('test');
    expect(dryData.studentItem.create_answer).toBe(0);
    expect(dryData.studentItem.add_part).toBe(1);
    expect(dryData.studentItem.exam_dispose_type).toBe('d2');
    expect(dryData.studentItem.exam_spacer).toBe(4);
    expect(dryData.studentItem.add_answer).toBe(0);
    expect(dryData.studentItem.add_explain).toBe(0);
    expect(dryData.studentItem.student_name).toBe('');
    expect(dryData.answerItem.add_answer).toBe(1);
    expect(dryData.answerItem.add_explain).toBe(1);
    expect(dryData.answerItem.exam_dispose_type).toBe('line');
    expect(existsSync(outJson)).toBe(true);

    // 2. Render both student + answer PDFs through mock PdfRouter
    const capturedRequests: RouterPaperRequest[] = [];
    const fakeRouter: PdfRouter = {
      async status() {
        throw new Error('unused');
      },
      async vmStart() {
        throw new Error('unused');
      },
      async vmStop() {
        throw new Error('unused');
      },
      async renderReport() {
        throw new Error('unused');
      },
      async renderPaper(req: RouterPaperRequest): Promise<RouterRenderResult> {
        capturedRequests.push(req);
        writeFileSync(req.outputPath, '%PDF-1.4\n%%EOF\n');
        return {
          status: 'rendered',
          kind: 'paper',
          executor: 'pc_local',
          targetRequested: req.target ?? 'auto',
          outputPath: req.outputPath,
          sha256: 'c'.repeat(64),
          bytes: 1234,
          pages: req.item.add_explain === 1 ? 4 : 2,
          paperType: 'test',
          producer: 'Haru Free PDF Library 2.0.8',
          pcCleanup: 'done',
          escapedCharacters: 0,
          sshCallCount: 1,
          startupMs: 0,
          renderMs: 100,
          gcpVmStarted: false,
          lmsFlockSeconds: 0,
        };
      },
    };

    const studentOut = join(dir, 'merged-student.pdf');
    const answerOut = join(dir, 'merged-answer.pdf');
    const renderRes = await runCli(
      [
        'pdf',
        'merge',
        '--source',
        'clinic:att-wb-des',
        '--source',
        'paper:660001',
        '--source',
        'scope:20880002',
        '--student-key',
        '77001',
        '--reprint-dir',
        reprintDir,
        '--store-dir',
        storeDir,
        '--cache-only',
        '--dispose',
        'd4',
        '--output',
        studentOut,
        '--answer-output',
        answerOut,
        '--target',
        'pc',
      ],
      {
        env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' },
        pdfDeps: { router: fakeRouter },
      },
    );
    expect(renderRes.exitCode).toBe(EXIT_OK);
    const renderData = JSON.parse(renderRes.stdout).data;
    expect(renderData.status).toBe('rendered');
    expect(renderData.variant).toBe('both');
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]!.outputPath).toBe(studentOut);
    expect(capturedRequests[0]!.item.exam_dispose_type).toBe('d4');
    expect(capturedRequests[0]!.item.add_answer).toBe(0);
    expect(capturedRequests[0]!.item.add_explain).toBe(0);
    expect(capturedRequests[1]!.outputPath).toBe(answerOut);
    expect(capturedRequests[1]!.item.exam_dispose_type).toBe('line');
    expect(capturedRequests[1]!.item.add_answer).toBe(1);
    expect(capturedRequests[1]!.item.add_explain).toBe(1);
    expect(renderData.pdfs).toHaveLength(2);
    expect(renderData.pdfs[0].role).toBe('student');
    expect(renderData.pdfs[1].role).toBe('answer');

    // 3. Pre-check refuses output_exists on answerOut BEFORE calling router for studentOut!
    const studentOut2 = join(dir, 'merged-student-2.pdf');
    const beforeCalls = capturedRequests.length;
    const conflictRes = await runCli(
      [
        'pdf',
        'merge',
        '--clinic',
        'att-wb-des',
        '--reprint-dir',
        reprintDir,
        '--output',
        studentOut2,
        '--answer-output',
        answerOut, // already exists!
      ],
      {
        env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' },
        pdfDeps: { router: fakeRouter },
      },
    );
    expect(conflictRes.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(conflictRes.stdout).reasonCode).toBe('output_exists');
    expect(capturedRequests.length).toBe(beforeCalls);

    // 4. Standalone --preview-testing reports multiply x1 pattern-count semantics with 0 renders
    const previewRes = await runCli(
      [
        'pdf',
        'merge',
        '--preview-testing',
        '20880002',
        '--student-key',
        '77001',
        '--store-dir',
        storeDir,
      ],
      { env: {} },
    );
    expect(previewRes.exitCode).toBe(EXIT_OK);
    const prevData = JSON.parse(previewRes.stdout).data;
    expect(prevData.clinicCountPreviews).toHaveLength(1);
    expect(prevData.clinicCountPreviews[0].wrongItemCount).toBe(3);
    expect(prevData.clinicCountPreviews[0].distinctWrongPatCount).toBe(2);
    expect(prevData.clinicCountPreviews[0].expectedSimilarItems).toBe(2);
  });

  test('reprint loader refuses symlinks and group/other-readable files without mutating directory', () => {
    const dir = makeTempDir();
    const reprintDir = join(dir, 'reprint');
    const realFile = makeSyntheticReprint(reprintDir, {
      attemptId: 'att-ok',
      studentKey: '77001',
      testingNo: '20880010',
      examsetType: '필수예제',
      examsetTitle: '필수예제 [유사 클리닉]',
      subTitle: '[필수예제] [가우스] 1-1 소수 - 홍길동',
      exams: [{ lecture_key: 110010, pat_name: '소수', sel_type: 'obj' }],
    });
    const loaded = loadClinicReprintReadOnly(reprintDir, 'att-ok');
    expect(loaded.attemptId).toBe('att-ok');

    // Symlink entry refused
    symlinkSync(realFile, join(reprintDir, 'att-link.json'));
    expect(() => loadClinicReprintReadOnly(reprintDir, 'att-link')).toThrow();

    // World-readable file refused
    chmodSync(realFile, 0o644);
    expect(() => loadClinicReprintReadOnly(reprintDir, 'att-ok')).toThrow();

    // mergePrintSources refuses unknown exam_dispose_type
    expect(() =>
      mergePrintSources(
        [{ kind: 'file', ref: 'f', printItems: loaded.printList }],
        { schoolKey: '88001', examDisposeType: 'd8' as never },
      ),
    ).toThrow();
  });

  test('help topics document pdf merge and pdf paper native print options', async () => {
    const mergeHelp = await runCli(['pdf', 'merge', '--help']);
    expect(mergeHelp.exitCode).toBe(EXIT_OK);
    expect(mergeHelp.stdout).toContain('exam_part');
    expect(mergeHelp.stdout).toContain('--dispose');
    expect(mergeHelp.stdout).toContain('--variant');
    expect(mergeHelp.stdout).toContain('--preview-testing');

    const paperHelp = await runCli(['pdf', 'paper', '--help']);
    expect(paperHelp.exitCode).toBe(EXIT_OK);
    expect(paperHelp.stdout).toContain('line|d2|d4|d6');
    expect(paperHelp.stdout).toContain('--add-part');
    expect(paperHelp.stdout).toContain('--create-answer');
  });
});
