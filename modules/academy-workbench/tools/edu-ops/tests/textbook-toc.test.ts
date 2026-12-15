import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  buildTextbookIndex,
  loadDefaultTextbookIndex,
  lookupTextbookToc,
  resolveDefaultTextbookStructurePath,
} from '../src/textbook-toc.ts';

describe('edu-ops textbook-toc and pinned textbook-structure.json', () => {
  test('resolves and loads edu-ops/data/textbook-structure.json with valid schema', () => {
    const path = resolveDefaultTextbookStructurePath();
    expect(existsSync(path)).toBe(true);
    expect(path).toContain('edu-ops/data/textbook-structure.json');
    const idx = loadDefaultTextbookIndex();
    expect(idx.records.length).toBeGreaterThan(20);
    expect(idx.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('matches canonical book names, grade-term natural words, LMS bound labels, and unit filters', () => {
    const idx = loadDefaultTextbookIndex();
    const exact = lookupTextbookToc('가우스 5-1-2', undefined, idx);
    expect(exact.status).toBe('observed');
    if (exact.status === 'observed') {
      expect(exact.matchCount).toBe(1);
      expect(exact.records[0]!.book).toBe('가우스 5-1-2');
      expect(exact.records[0]!.structure).not.toBeNull();
    }

    const natural = lookupTextbookToc('가우스 5학년 1학기 2권', '6-5', idx);
    expect(natural.status).toBe('observed');
    if (natural.status === 'observed') {
      expect(natural.records[0]!.book).toBe('가우스 5-1-2');
      expect(natural.records[0]!.structure?.units.length).toBeGreaterThan(0);
    }

    const lmsLabel = lookupTextbookToc('(22개정) 초5-1 가우스 2권 v1', undefined, idx);
    expect(lmsLabel.status).toBe('observed');
    if (lmsLabel.status === 'observed') {
      expect(lmsLabel.matchCount).toBe(1);
      expect(lmsLabel.records[0]!.book).toBe('가우스 5-1-2');
    }
  });

  test('never conflates 가우스플러스 workbook with 가우스 sample book and returns suggestions on miss', () => {
    const idx = loadDefaultTextbookIndex();
    const plus = lookupTextbookToc('가우스플러스 중1-1 2권', undefined, idx);
    expect(plus.status).toBe('not_found');
    if (plus.status === 'not_found') {
      expect(plus.suggestions.length).toBeGreaterThan(0);
    }
  });

  test('rejects invalid textbook-structure schema versions', () => {
    expect(() => buildTextbookIndex({ schemaVersion: 'wrong/1', records: [] })).toThrow('textbook_structure_schema_invalid');
  });
});
