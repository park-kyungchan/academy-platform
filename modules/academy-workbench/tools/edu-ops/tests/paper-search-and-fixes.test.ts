import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcademyReadCache } from '../src/cache.ts';
import { searchCachedPapers } from '../src/paper-search.ts';
import { selectClinics, type LessonSection } from '../src/lesson.ts';
import { parseStudentSelectorArg } from '../src/readers.ts';
import { runCli } from '../src/cli.ts';

describe('paper-search (Tier-0 offline SQLite cache)', () => {
  test('filters by unit, kind, grade, query with 0 LMS calls and deduplicates richer envelope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-paper-search-'));
    try {
      const cache = new AcademyReadCache({ storeDir: dir });
      cache.putEnvelope({
        cacheKey: 'paper:6399510:2',
        tier: 'tier0_immutable',
        entityKind: 'item_bank_entry',
        scopeKey: 'paper_6399510',
        payload: {
          paperNo: '6399510',
          header: { examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '5-1 점, 선, 면' },
          examList: [{ difficulty: 1 }, { difficulty: 2 }],
          totalCount: 4,
        },
      });
      cache.putEnvelope({
        cacheKey: 'paper:6399510:student_paper',
        tier: 'tier0_immutable',
        entityKind: 'item_bank_entry',
        scopeKey: 'paper_6399510',
        payload: {
          paperNo: '6399510',
          header: {
            examset_title: '[(2022 개정) 중1] DT/ZT',
            sub_title: '5-1 점, 선, 면',
            exam_dispose_type: 'd4',
            add_answer: 0,
          },
          examList: [{ difficulty: 1 }, { difficulty: 2 }],
          totalCount: 4,
        },
      });
      cache.putEnvelope({
        cacheKey: 'paper:6399531:2',
        tier: 'tier0_immutable',
        entityKind: 'item_bank_entry',
        scopeKey: 'paper_6399531',
        payload: {
          paperNo: '6399531',
          header: { examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '5-1 점, 선, 면' },
          examList: [{ difficulty: 2 }, { difficulty: 3 }],
          totalCount: 4,
        },
      });
      cache.putEnvelope({
        cacheKey: 'paper:6725451:2',
        tier: 'tier0_immutable',
        entityKind: 'item_bank_entry',
        scopeKey: 'paper_6725451',
        payload: {
          paperNo: '6725451',
          header: { examset_title: '교재 평가', sub_title: '[가우스] 5-3 직육면체의 성질' },
          examList: [{ difficulty: 2 }],
          totalCount: 6,
        },
      });

      const dt = searchCachedPapers(cache, { unit: '5-1', kind: 'server_dt_zt', grade: '중1' });
      expect(dt.totalCachedPapers).toBe(3);
      expect(dt.totalMatched).toBe(2);
      expect(dt.matches.map((m) => m.paperCode)).toEqual(['#85BJQ', '#85BKD']);
      expect(dt.matches[0]!.difficulties).toEqual([1, 2]);
      expect(dt.matches[1]!.difficulties).toEqual([2, 3]);

      const book = searchCachedPapers(cache, { query: '직육면체', kind: 'book_linked' });
      expect(book.totalMatched).toBe(1);
      expect(book.matches[0]!.paperNo).toBe('6725451');
      cache.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('selectClinics --no-dt-clinics', () => {
  const sampleSections: LessonSection[] = [
    {
      testingNo: '21015658',
      paperNo: '6725453',
      title: '[실력쌓기] [가우스] 5-3 직육면체의 성질',
      label: '가우스 5-3 실력쌓기',
      family: 'book_section',
      takenDate: '2026-12-16',
      score: 83,
      itemCount: 6,
      wrongOrdinals: [5],
      wrongPatNos: ['23945'],
      predictedItems: 1,
      itemsObserved: true,
      clinicked: null,
    },
    {
      testingNo: '21000705',
      paperNo: '6692170',
      title: '[DT/ZT] [발전] 2-5-2 정사각형 6개로 둘러싸인 도형',
      label: 'DT/ZT 발전 2-5-2',
      family: 'dt_zt',
      takenDate: '2026-12-14',
      score: 75,
      itemCount: 4,
      wrongOrdinals: [4],
      wrongPatNos: ['23936'],
      predictedItems: 1,
      itemsObserved: true,
      clinicked: null,
    },
  ];

  test('includes dt_zt by default and excludes dt_zt when excludeDtClinics is true', () => {
    const withDt = selectClinics(sampleSections, '2026-12-01');
    expect(withDt.selected.map((s) => s.testingNo)).toEqual(['21015658', '21000705']);

    const noDt = selectClinics(sampleSections, '2026-12-01', undefined, { excludeDtClinics: true });
    expect(noDt.candidates.map((s) => s.testingNo)).toEqual(['21015658']);
    expect(noDt.selected.map((s) => s.testingNo)).toEqual(['21015658']);
    expect(noDt.rule).toContain('excluding DT/ZT');
  });
});

describe('parseStudentSelectorArg slug refusal', () => {
  test('refuses lowercase hyphenated memory slugs fast without LMS calls', () => {
    expect(() => parseStudentSelectorArg('invented-learner')).toThrow();
    expect(parseStudentSelectorArg('9999999')).toEqual({ studentKey: '9999999' });
    expect(parseStudentSelectorArg('가상학생')).toEqual({ studentName: '가상학생' });
  });

  test('CLI paper search runs offline with 0 LMS calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-cli-search-'));
    try {
      const res = await runCli(['paper', 'search', '--unit', '5-1', '--kind', 'server_dt_zt'], {
        storeDir: dir,
        clientFactory: () => {
          throw new Error('paper search must never create an LMS HTTP client');
        },
      });
      expect(res.exitCode).toBe(0);
      const body = JSON.parse(res.stdout);
      expect(body.ok).toBe(true);
      expect(body.cache.lmsCalls).toBe(0);
      expect(body.data.matches).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
