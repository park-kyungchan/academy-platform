import { expect, it } from 'bun:test';
import { decodePaperCode, encodePaperCode, normalizePaperCode } from '../../src/lms/printedPaperCode';

it('normalizes a code typed without #, in lower case or with spaces', () => {
  for (const typed of ['#8E9SB', '8E9SB', '8e9sb', ' 8E9SB ']) {
    expect({ typed, key: decodePaperCode(normalizePaperCode(typed)) }).toEqual({ typed, key: '6692617' });
  }
  expect(() => decodePaperCode(normalizePaperCode('22'))).toThrow('invalid_printed_paper_code');
  expect(() => decodePaperCode(normalizePaperCode('8E9SO'))).toThrow('invalid_printed_paper_code');
  // non-ASCII letters never fold into code symbols ('ß' -> 'SS', 'ﬀ' -> 'FF', 'ſ' -> 'S' under toUpperCase)
  for (const typed of ['ß', 'ﬀ', 'ſ', 'ﬂ']) expect(() => decodePaperCode(normalizePaperCode(typed))).toThrow('invalid_printed_paper_code');
  expect(normalizePaperCode(' 8e9sb ')).toBe('#8E9SB');
});

it('decodes the reviewed custom alphabet instead of standard base32 or base36', () => {
  expect(decodePaperCode('#3')).toBe('1');
  expect(decodePaperCode('#A')).toBe('8');
  expect(decodePaperCode('#Z')).toBe('31');
  expect(decodePaperCode('#32')).toBe('32');
});

it('encodes positive canonical source keys with the same printed prefix', () => {
  expect(encodePaperCode('1')).toBe('#3');
  expect(encodePaperCode('8')).toBe('#A');
  expect(encodePaperCode('31')).toBe('#Z');
  expect(encodePaperCode('32')).toBe('#32');
});

it('round trips synthetic boundary values without precision loss', () => {
  for (const key of ['1', '31', '32', '1024', '8101', String(Number.MAX_SAFE_INTEGER)]) {
    expect(decodePaperCode(encodePaperCode(key))).toBe(key);
  }
});

it('rejects invalid or noncanonical tokens before any identity lookup', () => {
  for (const code of ['3', '#', '#2', '#23', '#O', '#I', '#0', '#1', '#a', ' #3', '#3 ', '#ZZZZZZZZZZZ']) {
    expect(() => decodePaperCode(code)).toThrow();
  }
  for (const key of ['0', '01', ' 1', '1 ', '1e3', '-1', '9007199254740992']) {
    expect(() => encodePaperCode(key)).toThrow();
  }
});
