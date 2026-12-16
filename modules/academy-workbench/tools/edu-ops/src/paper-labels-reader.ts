import { computePaperLabels, type PaperLabelsResult, type StructureBookLike } from './paper-labels.ts';
import { readPaper, type ReaderRuntime } from './readers.ts';
import { loadDefaultTextbookIndex } from './textbook-toc.ts';

/**
 * `edu-ops paper labels --paper-no <n> [--book <name>]` (0 writes to the LMS): the labels of one book-linked paper, read inside this
 * one process from the academy_read cache (the section papers of the unit are immutable Tier 0 rows), the LMS only for a paper the
 * cache does not hold. The plan is stored in the cache per paper (see `computePaperLabels`).
 */
export async function readPaperLabels(
  rt: ReaderRuntime,
  input: { paperNo: string; bookName?: string },
): Promise<{ data: PaperLabelsResult; cache: { tier: 'tier0_immutable'; hit: boolean; source: 'local_cache' | 'lms_live'; lmsCalls: number; latencyMs: number } }> {
  const started = performance.now();
  const index = loadDefaultTextbookIndex();
  const structures = index.records
    .map((r) => index.structures.get(r.filename) as unknown as StructureBookLike | undefined)
    .filter((s): s is StructureBookLike => s !== undefined && Array.isArray(s.units) && Array.isArray(s.chapters));
  // The section papers are immutable: never re-read them because the caller asked for a fresh target.
  const siblingRt: ReaderRuntime = { ...rt, fresh: false };
  let lmsCalls = 0;
  const data = await computePaperLabels(
    { paperNo: input.paperNo, bookName: input.bookName, structures, structureSha256: index.sha256, fresh: rt.fresh, cacheOnly: rt.cacheOnly },
    {
      now: () => rt.cache.nowMs(),
      getJson: (key) => {
        const hit = rt.cache.getEnvelope(key);
        return hit ? { payload: hit.payload, syncedAtMs: hit.syncedAtMs } : null;
      },
      putJson: (key, kind, scopeKey, payload) =>
        rt.cache.putEnvelope({ cacheKey: key, tier: kind === 'paper_labels' ? 'tier0_immutable' : 'tier1_watermark', entityKind: kind, scopeKey, payload }),
      readPaper: async (n) => {
        const res = await readPaper(n === input.paperNo ? rt : siblingRt, { paperNo: n, printCase: 'student_paper' });
        lmsCalls += res.cache.lmsCalls;
        return { data: res.data, live: res.cache.lmsCalls > 0 };
      },
    },
  );
  return {
    data,
    cache: {
      tier: 'tier0_immutable',
      hit: data.planCache.status === 'hit',
      source: lmsCalls > 0 ? 'lms_live' : 'local_cache',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}
