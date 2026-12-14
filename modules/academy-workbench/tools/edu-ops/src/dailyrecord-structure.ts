import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDefaultTextbookIndex, lookupTextbookToc, type TextbookIndex } from '../../academy-mcp/src/textbook-toc.ts';

/**
 * The pinned textbook structure (academy-mcp data/textbook-structure.json, docs/textbook-structure.md) that names a DailyRecord
 * line's book (bookDisplay) and unit (recordLabel, M5). No LMS request and no network. The installed bundle keeps the file
 * beside itself under data/ (scripts/install-worker.sh); a checkout reads academy-mcp's copy.
 */

export interface StructureUnitRow {
  major: { no: string; title?: string; code: string };
  middle: { no?: string; title?: string; code: string } | null;
  minor: { no?: string; title?: string; code: string } | null;
  codes: Record<string, { code: string | null; basis: string }>;
  recordUnit?: 'minor' | 'middle' | 'major';
  names?: string[];
  recordLabel?: { text: string | null; groupText?: string | null; basis: string } | null;
}
export interface StructureBook {
  book: string;
  bookDisplay: { text: string | null; basis: string } | null;
  schoolLevel: 'elementary' | 'middle' | 'high';
  chapters: { no: string; title?: string }[];
  units: StructureUnitRow[];
}

export function dailyRecordStructurePath(env: Record<string, string | undefined> = process.env): string | null {
  const here = import.meta.dir;
  const candidates = [
    env.EDU_OPS_TEXTBOOK_STRUCTURE_PATH || null,
    resolve(here, 'data/textbook-structure.json'),
    resolve(here, '../../academy-mcp/data/textbook-structure.json'),
  ].filter((p): p is string => typeof p === 'string');
  return candidates.find((p) => existsSync(p)) ?? null;
}

let cached: { index: TextbookIndex; records: StructureBook[] } | null = null;

export function loadDailyRecordStructure(): { index: TextbookIndex; records: StructureBook[] } {
  if (cached) return cached;
  const path = dailyRecordStructurePath();
  if (!path) throw new Error('textbook_structure_not_found');
  const index = loadDefaultTextbookIndex(path.replace(/\/textbook-structure\.json$/, ''));
  const records = [...index.structures.values()] as unknown as StructureBook[];
  cached = { index, records };
  return cached;
}

/** The one structure book an LMS course name or a canonical book name stands for, or null (none or several). */
export function resolveStructureBook(label: string): StructureBook | null {
  const { index } = loadDailyRecordStructure();
  const found = lookupTextbookToc(label, undefined, index);
  if (found.status !== 'observed' || found.matchCount !== 1) return null;
  const s = found.records[0]!.structure as unknown as StructureBook | null;
  return s ? { ...s, book: found.records[0]!.book } : null;
}

/** The brand word of a canonical book name (가우스 5-1-2 -> 가우스). */
export const brandOf = (book: string): string => book.split(' ')[0] ?? '';
/** The term digit of a canonical low-school book name (가우스 5-1-2 -> 1, 가우스 중1-2-3 -> 2), or null. */
export function termOf(book: string): number | null {
  const m = /^\S+ (?:중)?\d-(\d)/.exec(book);
  return m ? Number(m[1]) : null;
}
/** Whitespace-free NFKC form for title comparison (1cm² vs 1 cm²). */
export const squash = (s: string): string => s.normalize('NFKC').replace(/\s+/g, '');
