import { describe, expect, test } from 'bun:test';
import { classifyPaperHeader } from '../src/paper-kind.ts';
import { computePaperSet } from '../src/paper-set.ts';
import { encodePaperCode } from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';

// Synthetic headers only: the words of the real titles ("대단원 총괄", "[가우스]") with invented numbers.
describe('classifyPaperHeader', () => {
  test('the paper printed in the book carries its book in brackets at the start of the sub_title', () => {
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] 단원평가 - 대단원 총괄', sub_title: '[가우스] 2 정수와 유리수 대단원 총괄' }).kind).toBe('book_linked');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] 필수예제', sub_title: '[다빈치] 1-2 분수의 나눗셈' }).kind).toBe('book_linked');
  });
  test('the server DT/ZT unit set and the server unit test are not the book paper, whatever "대단원 총괄" they carry', () => {
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '2 정수와 유리수 대단원 총괄' }).kind).toBe('server_dt_zt');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 초5] 단원평가 - 대단원 총괄', sub_title: '1-4 약분과 통분 대단원 총괄' }).kind).toBe('server_unit_test');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] 일일평가', sub_title: '9월4일' }).kind).toBe('daily_test');
  });
  test('a header that fits no rule is unclassified, never guessed', () => {
    const k = classifyPaperHeader({ examset_title: '내가 만든 시험', sub_title: '' });
    expect(k.kind).toBe('unclassified');
    expect(classifyPaperHeader(undefined).kind).toBe('unclassified');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '[가우스] 2' }).kind).toBe('server_dt_zt');
  });
  test('the 학력인증평가 and 월말평가 papers are kinds of their own, never the DT/ZT unit set', () => {
    const c = classifyPaperHeader({ examset_title: '[학력인증평가] [22개정] 중1-1학기 학기용(재시험용)', sub_title: '' });
    expect(c.kind).toBe('certification');
    expect(c.kindBasis).toContain('학력인증평가');
    expect(classifyPaperHeader({ examset_title: '[학력인증평가] [22개정] 초5-2학기 학기용', sub_title: '[가우스] 1' }).kind).toBe('certification');
    expect(classifyPaperHeader({ examset_title: '9월 월말평가 (현행)', sub_title: '' }).kind).toBe('monthly_exam');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] 월말평가(선행)', sub_title: '1 Invented' }).kind).toBe('monthly_exam');
  });
  test('a header that matches no rule stays unclassified and is counted in no kind total', () => {
    const headers = [{ examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '2 Unit' }, { examset_title: 'Invented teacher print', sub_title: '' }, { examset_title: '[학력인증평가] [22개정] 중1-1학기', sub_title: '' }];
    const totals: Record<string, number> = {};
    for (const h of headers) {
      const k = classifyPaperHeader(h).kind;
      if (k !== 'unclassified') totals[k] = (totals[k] ?? 0) + 1;
    }
    expect(classifyPaperHeader(headers[1]).kind).toBe('unclassified');
    expect(totals).toEqual({ server_dt_zt: 1, certification: 1 });
  });
  test('a header that matches two rules takes the kind of the first rule in classifyPaperHeader (certification, monthly_exam, DT/ZT, book, unit test, daily test)', () => {
    // certification beats DT/ZT and 월말평가; monthly_exam beats DT/ZT, the book sub_title and 단원평가
    expect(classifyPaperHeader({ examset_title: '[학력인증평가] [22개정] 중1-1학기 DT/ZT', sub_title: '' }).kind).toBe('certification');
    expect(classifyPaperHeader({ examset_title: '[학력인증평가] 월말평가', sub_title: '' }).kind).toBe('certification');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] 월말평가 DT/ZT', sub_title: '2 Unit' }).kind).toBe('monthly_exam');
    expect(classifyPaperHeader({ examset_title: '월말평가', sub_title: '[가우스] 2 Unit' }).kind).toBe('monthly_exam');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 초5] 단원평가 - 월말평가', sub_title: '' }).kind).toBe('monthly_exam');
    expect(classifyPaperHeader({ examset_title: '[(2022 개정) 중1] DT/ZT', sub_title: '[가우스] 2' }).kind).toBe('server_dt_zt');
  });
});

describe('computePaperSet', () => {
  const H = (title: string, sub: string, n: number) => ({ header: { examset_title: title, sub_title: sub }, examList: Array.from({ length: n }, () => ({})) });
  const world: Record<string, ReturnType<typeof H>> = {
    '2000': H('Invented DT/ZT', '1 Other', 24),
    '2001': H('Invented DT/ZT', '2 Unit total', 24),
    '2002': H('Invented DT/ZT', '2 Unit total', 12),
    // 2003 holds no paper
    '2004': H('Invented DT/ZT', '2 Unit total', 6),
    '2005': H('Invented DT/ZT', '2 Unit total', 3),
    '2006': H('Invented DT/ZT', '3 Next', 24),
    '3000': H('Invented unit test', '[Invented Book] 2 Unit total', 25),
  };
  const deps = { readPaper: async (n: string) => (world[n] as unknown as Record<string, unknown>) ?? null };
  test('the set is the run of the same title and sub_title around the paper; one gap is listed, the next paper of another title ends it', async () => {
    const r = await computePaperSet({ paperNo: '2002' }, deps);
    expect(r.set.map((m) => m.paperNo)).toEqual(['2001', '2002', '2004', '2005']);
    expect(r.set.map((m) => m.items)).toEqual([24, 12, 6, 3]);
    expect(r.notFound).toEqual([encodePaperCode('2003')]);
    expect(r.boundary.map((b) => [b.paperNo, b.subTitle])).toEqual([['2000', '1 Other'], ['2006', '3 Next']]);
    expect(r.kind).toBe('server_dt_zt');
    expect(r.warnings).toEqual([]);
  });
  test('a book-linked paper names its kind and warns that it is not the server set', async () => {
    const r = await computePaperSet({ paperNo: '3000' }, deps);
    expect(r.kind).toBe('book_linked');
    expect(r.set.map((m) => m.paperNo)).toEqual(['3000']);
    expect(r.warnings[0]).toContain('IN THE BOOK');
  });
  test('a paper that does not exist refuses paper_not_found', async () => {
    await expect(computePaperSet({ paperNo: '2003' }, deps)).rejects.toMatchObject({ reasonCode: 'paper_not_found' });
  });
});
