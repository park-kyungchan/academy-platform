import { describe, expect, test } from 'bun:test';
import { mergePrintSources } from '../src/paper-merge.ts';
import {
  BADGE_MAX_CHARS,
  SUB_TITLE_MAX_CHARS,
  TITLE_MAX_CHARS,
  buildPaperLabelPlan,
  parseLabelHeader,
  resolveLabelBook,
  scanSiblingPapers,
  type StructureBookLike,
  type StructureUnitLike,
} from '../src/paper-labels.ts';

/** Synthetic book (no real student data): grade 7 term 1, two 대단원, unit 2 has two 중단원 and three 소단원. */
const unit = (major: string, middle: [string, string] | null, minor: [string, string], lms: string): StructureUnitLike => ({
  major: { no: major, title: major === '1' ? '가나' : '다라' },
  middle: middle ? { no: middle[0], title: middle[1] } : null,
  minor: { no: minor[0], title: minor[1] },
  printed: {
    major: major === '1' ? 'Ⅰ. 가나' : 'Ⅱ. 다라',
    middle: middle ? `${middle[0]}. ${middle[1]}` : null,
    minor: `${minor[0]}. ${minor[1]}`,
  },
  codes: { lms: { code: lms } },
});
const book = (name: string, volume: number, firstTitle: string): StructureBookLike => ({
  book: name,
  identity: { brand: '가우스', schoolLevel: 'middle', grade: 1, term: 1, volume, subject: null },
  chapters: [
    { no: '1', title: firstTitle, printedLabel: 'Ⅰ. ' + firstTitle },
    { no: '2', title: '다라', printedLabel: 'Ⅱ. 다라' },
  ],
  units: [
    unit('1', ['01', '가나'], ['1', '가'], '1-1'),
    unit('2', ['03', '다라'], ['1', '다'], '2-1'),
    unit('2', ['04', '라마의 계산'], ['2', '라마의 덧셈과 뺄셈'], '2-2'),
    unit('2', ['04', '라마의 계산'], ['3', '아주아주 긴 이름을 가진 소단원의 활용'], '2-3'),
  ],
});
const BOOK = book('가우스 중1-1-1', 1, '가나');
const OTHER = book('가우스 중1-1-2', 2, '마바'); // its unit 2 has the same title, its unit 1 differs

const total = { examset_title: '[(2022 개정) 중1] 단원평가 - 대단원 총괄', sub_title: '[가우스] 2 다라 대단원 총괄' };
const section = { examset_title: '[(2022 개정) 중1] 필수예제', sub_title: '[가우스] 2-2 라마의 덧셈과 뺄셈' };

describe('parseLabelHeader', () => {
  test('a unit total', () => {
    expect(parseLabelHeader(total)).toEqual({
      brand: '가우스', schoolLevel: 'middle', grade: 1, kind: 'unit_total', majorNo: '2', minorNo: null, title: '다라', sectionKind: null,
    });
  });
  test('a section paper', () => {
    expect(parseLabelHeader(section)).toMatchObject({ kind: 'section', majorNo: '2', minorNo: '2', title: '라마의 덧셈과 뺄셈', sectionKind: '필수예제' });
  });
  test('a paper that is not book-linked is null', () => {
    expect(parseLabelHeader({ examset_title: '[(2022 개정) 중1] 일일평가', sub_title: '10/07 중1 M4반' })).toBeNull();
    expect(parseLabelHeader({ examset_title: '[(2022 개정) 초5] DT/ZT', sub_title: '[발전] 1-6-3 단위' })).toBeNull();
  });
});

describe('resolveLabelBook', () => {
  test('one book matches the unit title', () => {
    expect(resolveLabelBook([BOOK, OTHER], parseLabelHeader({ ...total, sub_title: '[가우스] 1 가나 대단원 총괄' })!).book).toBe('가우스 중1-1-1');
  });
  test('two books match: refuses with the candidates, --book picks one', () => {
    const p = parseLabelHeader(total)!;
    expect(() => resolveLabelBook([BOOK, OTHER], p)).toThrow();
    expect(resolveLabelBook([BOOK, OTHER], p, '가우스 중1-1-2').book).toBe('가우스 중1-1-2');
  });
  test('no book matches', () => {
    expect(() => resolveLabelBook([BOOK], parseLabelHeader({ ...total, sub_title: '[가우스] 2 없는단원 대단원 총괄' })!)).toThrow();
  });
});

describe('buildPaperLabelPlan', () => {
  const siblings = { '2-1': ['10', '11'], '2-2': ['20'], '2-3': ['30', '31'] };
  test('unit total: title once, sub_title 대단원 + 중단원, badge = 소단원, unmapped item has none', () => {
    const plan = buildPaperLabelPlan({ parsed: parseLabelHeader(total)!, book: BOOK, itemPats: ['10', '20', '30', '99'], siblings });
    expect(plan.title).toBe('가우스 중1 1학기(시리즈 1) · 대단원 총괄평가');
    expect(plan.subTitle).toBe('Ⅱ. 다라 (03. 다라 · 04. 라마의 계산)');
    expect(plan.badgeByPat['10']).toBe('1. 다');
    expect(plan.badgeByPat['20']).toBe('2. 라마의 덧셈과 뺄셈');
    expect([...plan.badgeByPat['30']!].length).toBeLessThanOrEqual(BADGE_MAX_CHARS);
    expect(plan.badgeByPat['30']!.endsWith('…')).toBe(true);
    expect(plan.badgeByPat['99']).toBeUndefined();
    expect(plan.unbadgedItems).toBe(1);
    expect([...plan.title].length).toBeLessThanOrEqual(TITLE_MAX_CHARS);
    expect([...plan.subTitle].length).toBeLessThanOrEqual(SUB_TITLE_MAX_CHARS);
  });
  test('a pattern in two 소단원 gets no badge (never guessed)', () => {
    const plan = buildPaperLabelPlan({ parsed: parseLabelHeader(total)!, book: BOOK, itemPats: ['10'], siblings: { '2-1': ['10'], '2-2': ['10'] } });
    expect(plan.badgeByPat['10']).toBeUndefined();
    expect(plan.warnings.join(' ')).toContain('no or in several');
  });
  test('section paper: one hierarchy line, no badges', () => {
    const plan = buildPaperLabelPlan({ parsed: parseLabelHeader(section)!, book: BOOK, itemPats: ['20'], siblings: {} });
    expect(plan.title).toBe('가우스 중1 1학기(시리즈 1) · 필수예제');
    expect(plan.subTitle).toBe('Ⅱ. 다라 > 04. 라마의 계산 > 2. 라마의 덧셈과 뺄셈');
    expect(plan.badgeByPat).toEqual({});
  });
});

describe('scanSiblingPapers', () => {
  const rec = (sub: string, pats: string[], title = '[(2022 개정) 중1] 필수예제') => ({
    header: { examset_title: title, sub_title: sub },
    examList: pats.map((p) => ({ pat_no: p })),
  });
  const papers: Record<string, Record<string, unknown>> = {
    '100': rec('[가우스] 1 가나 대단원 총괄', ['1'], '[(2022 개정) 중1] 단원평가 - 대단원 총괄'),
    '101': rec('[가우스] 2-1 다', ['10']),
    '102': rec('[가우스] 2-2 라마의 덧셈과 뺄셈', ['20']),
    '103': rec('[가우스] 2-3 아주아주 긴 이름을 가진 소단원의 활용', ['30']),
    '104': rec('[가우스] 2-3 아주아주 긴 이름을 가진 소단원의 활용', ['31'], '[(2022 개정) 중1] 유형다지기'),
    '105': rec('[가우스] 2-1 다', ['12'], '[(2022 개정) 중1] 기본문제'),
    '107': { header: { examset_title: '[(2022 개정) 중1] 일일평가', sub_title: '타반' }, examList: [{ pat_no: '77' }] },
  };
  test('collects the pat_no of every section paper of the unit and stops at the earlier unit total', async () => {
    const reads: string[] = [];
    const out = await scanSiblingPapers('110', parseLabelHeader(total)!, BOOK, {
      fetchPaper: async (n) => {
        reads.push(n);
        const p = papers[n];
        if (!p) throw new Error('paper_not_found');
        return p;
      },
    });
    const sorted = Object.fromEntries(Object.entries(out.siblings).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual({ '2-1': ['10', '12'], '2-2': ['20'], '2-3': ['30', '31'] });
    expect(out.unreadable).toBeGreaterThan(0);
    expect(reads).not.toContain('99');
  });
});

describe('mergePrintSources with bookLabels', () => {
  const printItem = {
    paper_type: 'student',
    examset_title: total.examset_title,
    examset_type: '단원평가',
    sub_title: total.sub_title,
    exam_list: [
      { sel_type: 'obj', pat_no: 10, pat_name: 'p10', lecture_key: 1 },
      { sel_type: 'obj', pat_no: 99, pat_name: 'p99', lecture_key: 2 },
    ],
  };
  const src = { kind: 'paper' as const, ref: 'paper:100', paperNo: '100', printItems: [printItem] };
  const labels = { book: BOOK.book, title: 'T', subTitle: 'S', badgeByPat: { '10': '1. 다' }, unbadgedItems: 1, warnings: [] as string[] };
  test('title, sub_title, per-item exam_part from the plan; an unmapped item has none; add_part on', () => {
    const b = mergePrintSources([src], { schoolKey: '1', bookLabels: labels });
    const rows = b.studentItem.exam_list as Record<string, unknown>[];
    expect(b.studentItem.examset_title).toBe('T');
    expect(b.studentItem.sub_title).toBe('S');
    expect(rows[0]!.exam_part).toBe('1. 다');
    expect('exam_part' in rows[1]!).toBe(false);
    expect(b.studentItem.add_part).toBe(1);
    expect(b.preview.bookLabels).toEqual({ book: BOOK.book, unbadgedItems: 1, warnings: [] });
  });
  test('explicit --title / --sub-title win; no badge at all turns add_part off', () => {
    const b = mergePrintSources([src], { schoolKey: '1', bookLabels: { ...labels, badgeByPat: {} }, title: 'X', subTitle: 'Y' });
    expect(b.studentItem.examset_title).toBe('X');
    expect(b.studentItem.sub_title).toBe('Y');
    expect(b.studentItem.add_part).toBe(0);
  });
});
