import { encodePaperCode } from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';
import type { AcademyReadCache } from './cache.ts';
import { classifyPaperHeader, type PaperKind } from './paper-kind.ts';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export interface PaperSearchFilter {
  unit?: string;
  query?: string;
  kind?: PaperKind | 'all';
  grade?: string;
  limit?: number;
}

export interface PaperSearchHit {
  paperNo: string;
  paperCode: string;
  kind: PaperKind;
  title: string;
  subTitle: string;
  itemCount: number;
  difficulties: number[];
}

export interface PaperSearchResult {
  matches: PaperSearchHit[];
  totalCachedPapers: number;
  totalMatched: number;
  truncated: boolean;
}

const VALID_KINDS = new Set<string>([
  'all',
  'certification',
  'monthly_exam',
  'server_dt_zt',
  'book_linked',
  'server_unit_test',
  'daily_test',
  'unclassified',
]);

export function isValidPaperSearchKind(value: string): value is PaperKind | 'all' {
  return VALID_KINDS.has(value);
}

/**
 * Tier-0 offline search across locally cached paper envelopes (`paper:*` in `cache_payload_envelope`).
 * Makes zero LMS HTTP calls; deduplicates by `paperNo` and classifies each paper via `classifyPaperHeader`.
 */
export function searchCachedPapers(cache: AcademyReadCache, filter: PaperSearchFilter = {}): PaperSearchResult {
  const rows = cache.listEnvelopesByPrefix('paper:');
  const byPaper = new Map<string, { payload: Record<string, unknown>; score: number }>();

  for (const row of rows) {
    const p = rec(row.payload);
    const paperNo = str(p.paperNo);
    if (!paperNo) continue;
    const header = rec(p.header);
    // Prefer richer print-case envelopes (those carrying exam_dispose_type / add_answer).
    const richness =
      (header.exam_dispose_type !== undefined ? 2 : 0) +
      (arr(p.examList).length > 0 ? 1 : 0);
    const prev = byPaper.get(paperNo);
    if (!prev || richness > prev.score) {
      byPaper.set(paperNo, { payload: p, score: richness });
    }
  }

  const unitNeedle = filter.unit?.trim().toLowerCase() ?? '';
  const queryNeedle = filter.query?.trim().toLowerCase() ?? '';
  const gradeNeedle = filter.grade?.trim().toLowerCase() ?? '';
  const kindFilter = filter.kind && filter.kind !== 'all' ? filter.kind : null;
  const limit = filter.limit ?? 50;

  const hits: PaperSearchHit[] = [];
  for (const [paperNo, { payload }] of byPaper) {
    const header = rec(payload.header);
    const title = str(header.examset_title);
    const subTitle = str(header.sub_title);
    const { kind } = classifyPaperHeader(header);

    if (kindFilter && kind !== kindFilter) continue;
    if (unitNeedle && !subTitle.toLowerCase().includes(unitNeedle)) continue;
    if (gradeNeedle && !`${title} ${subTitle}`.toLowerCase().includes(gradeNeedle)) continue;
    if (queryNeedle && !`${title} ${subTitle}`.toLowerCase().includes(queryNeedle)) continue;

    const exams = arr(payload.examList);
    const difficulties = [
      ...new Set(
        exams
          .map((e) => Number(rec(e).difficulty))
          .filter((d) => Number.isFinite(d) && d > 0),
      ),
    ].sort((a, b) => a - b);

    hits.push({
      paperNo,
      paperCode: encodePaperCode(paperNo),
      kind,
      title,
      subTitle,
      itemCount: Number(payload.totalCount) || exams.length,
      difficulties,
    });
  }

  hits.sort((a, b) => Number(a.paperNo) - Number(b.paperNo));
  const truncated = hits.length > limit;
  return {
    matches: truncated ? hits.slice(0, limit) : hits,
    totalCachedPapers: byPaper.size,
    totalMatched: hits.length,
    truncated,
  };
}
