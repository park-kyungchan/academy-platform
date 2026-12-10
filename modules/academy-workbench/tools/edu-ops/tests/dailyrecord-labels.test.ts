import { describe, expect, test } from 'bun:test';
import { ASSESSMENT_CODE_LABELS, withAssessmentLabel as label0, withCodeLabels } from '../src/readers.ts';

type Field = { field: string; value?: unknown; label?: unknown };
const withAssessmentLabel = (f: Field): Field => label0<Field>(f);

describe('dailyrecord code labels come from the page radio table', () => {
  test('each code of the two assessment fields gets its label; previous homework has no C+', () => {
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '1' }).label).toBe('숙제 수행도 C');
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '3' }).label).toBe('숙제 수행도 B⁺');
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '0' }).label).toBe('미실시');
    expect(withAssessmentLabel({ field: 'dailyTestAssessment', value: '8' }).label).toBe('일일 테스트 80점');
    expect(withAssessmentLabel({ field: 'dailyTestAssessment', value: '-1' }).label).toBe('미확인');
    expect(Object.keys(ASSESSMENT_CODE_LABELS.previousHomeworkAssessment).sort()).toEqual(['-1', '0', '1', '2', '3', '4', '5']);
    expect(Object.values(ASSESSMENT_CODE_LABELS.previousHomeworkAssessment).some((l) => /C\s*[+⁺]/.test(l))).toBe(false);
  });

  test('a page label is kept; a null or empty one is filled; other fields and unknown codes are untouched', () => {
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '1', label: 'page' }).label).toBe('page');
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '1', label: null }).label).toBe('숙제 수행도 C');
    expect(withAssessmentLabel({ field: 'previousHomeworkAssessment', value: '1', label: '' }).label).toBe('숙제 수행도 C');
    expect(withAssessmentLabel({ field: 'attendance', value: 'Y' })).toEqual({ field: 'attendance', value: 'Y' });
    expect(withAssessmentLabel({ field: 'dailyTestAssessment', value: '90%' })).toEqual({ field: 'dailyTestAssessment', value: '90%' });
  });

  test('a payload cached without labels gets them on a cache hit', () => {
    const old = {
      records: [{ lessonDate: '2026-10-10', fields: [{ field: 'previousHomeworkAssessment', value: '2' }, { field: 'progress', value: 'x' }] }],
      totalCount: 1,
    };
    const out = withCodeLabels(old) as { records: Array<{ fields: Array<{ label?: string }> }>; assessmentCodeLabels: unknown };
    expect(out.records[0]!.fields[0]!.label).toBe('숙제 수행도 B');
    expect(out.records[0]!.fields[1]!.label).toBeUndefined();
    expect(out.assessmentCodeLabels).toBe(ASSESSMENT_CODE_LABELS);
  });
});
