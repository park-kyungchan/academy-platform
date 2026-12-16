import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PdfRouter, RouterPaperRequest, RouterRenderResult } from '../../edu-ops-pdf/src/router.ts';
import {
  ABSENT_PAPER_TTL_MS,
  computePaperLabels,
  type PaperLabelsDeps,
  type StructureBookLike,
  type StructureUnitLike,
} from '../src/paper-labels.ts';
import { runCli } from '../src/cli.ts';
import { runPdfMerge } from '../src/pdf.ts';
import { EXIT_OK } from '../src/types.ts';
import {
  RENDER_CACHE_FORMAT,
  copyFromRenderCache,
  isStudentFreeItem,
  lookupRenderCache,
  pruneRenderCache,
  renderCacheKey,
  stableStringify,
  storeRenderCache,
} from '../src/render-cache.ts';
import { EduOpsError } from '../src/types.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-pcache-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// ---- synthetic book: unit 2 has 소단원 2-1 and 2-2 ----
const unit = (minor: string, title: string, lms: string, middle: string): StructureUnitLike => ({
  major: { no: '2', title: '다라' },
  middle: { no: middle, title: '중' + middle },
  minor: { no: minor, title },
  printed: { major: 'Ⅱ. 다라', middle: `${middle}. 중${middle}`, minor: `${minor}. ${title}` },
  codes: { lms: { code: lms } },
});
const BOOK: StructureBookLike = {
  book: '가우스 중1-1-1',
  identity: { brand: '가우스', schoolLevel: 'middle', grade: 1, term: 1, volume: 1, subject: null },
  chapters: [{ no: '2', title: '다라', printedLabel: 'Ⅱ. 다라' }],
  units: [unit('1', '가', '2-1', '03'), unit('2', '나', '2-2', '04')],
};
const paper = (sub: string, title: string, pats: string[]): Record<string, unknown> => ({
  header: { examset_title: title, sub_title: sub },
  examList: pats.map((p) => ({ pat_no: p })),
});
const PAPERS: Record<string, Record<string, unknown>> = {
  '200': paper('[가우스] 2 다라 대단원 총괄', '[(2022 개정) 중1] 단원평가 - 대단원 총괄', ['10', '20', '99']),
  '195': paper('[가우스] 2-1 가', '[(2022 개정) 중1] 필수예제', ['10']),
  '196': paper('[가우스] 2-2 나', '[(2022 개정) 중1] 필수예제', ['20']),
};
const notFound = (): never => {
  throw new EduOpsError(2, 'no_data', 'paper_not_found', ['getTestExamList'], 'none');
};

function fakeDeps(opts: { transientAt?: string } = {}): { deps: PaperLabelsDeps; store: Map<string, { payload: unknown; syncedAtMs: number }>; calls: string[]; clock: { ms: number } } {
  const store = new Map<string, { payload: unknown; syncedAtMs: number }>();
  const calls: string[] = [];
  const clock = { ms: 1_000_000 };
  const deps: PaperLabelsDeps = {
    now: () => clock.ms,
    getJson: (k) => store.get(k) ?? null,
    putJson: (k, _kind, _scope, payload) => void store.set(k, { payload, syncedAtMs: clock.ms }),
    readPaper: async (n) => {
      calls.push(n);
      if (n === opts.transientAt) throw new EduOpsError(3, 'system_error', 'source_http_failed', ['x'], 'retry');
      const p = PAPERS[n];
      if (!p) return notFound();
      return { data: p, live: true };
    },
  };
  return { deps, store, calls, clock };
}
const base = { paperNo: '200', structures: [BOOK], structureSha256: 'a'.repeat(64) };

describe('computePaperLabels: plan cache and absent-number memory', () => {
  test('first call scans and stores the plan; the second is a cache hit with no paper read', async () => {
    const f = fakeDeps();
    const first = await computePaperLabels(base, f.deps);
    expect(first.planCache.status).toBe('stored');
    expect(first.badgeByPat).toEqual({ '10': '1. 가', '20': '2. 나' });
    expect(first.unbadgedItems).toBe(1);
    expect(first.scan.live).toBeGreaterThan(0);
    f.calls.length = 0;
    const second = await computePaperLabels(base, f.deps);
    expect(second.planCache.status).toBe('hit');
    expect(second.badgeByPat).toEqual(first.badgeByPat);
    expect(f.calls).toEqual(['200']); // only the target paper (the caller's cached read), no sibling
  });
  test('a new structure sha256 is a new key (no stale labels)', async () => {
    const f = fakeDeps();
    await computePaperLabels(base, f.deps);
    const other = await computePaperLabels({ ...base, structureSha256: 'b'.repeat(64) }, f.deps);
    expect(other.planCache.status).toBe('stored');
  });
  test('--fresh bypasses the stored plan', async () => {
    const f = fakeDeps();
    await computePaperLabels(base, f.deps);
    const again = await computePaperLabels({ ...base, fresh: true }, f.deps);
    expect(again.planCache.status).toBe('stored');
    expect(again.scan.reads).toBeGreaterThan(0);
  });
  test('absent numbers are remembered for the TTL, then read again', async () => {
    const f = fakeDeps();
    await computePaperLabels({ ...base, fresh: true }, f.deps); // scans 199..~180, stores absents
    const absentCount = [...f.store.keys()].filter((k) => k.startsWith('paperabsent:')).length;
    expect(absentCount).toBeGreaterThan(0);
    f.calls.length = 0;
    const again = await computePaperLabels({ ...base, fresh: true }, f.deps);
    expect(again.scan.absentSkipped).toBe(absentCount);
    expect(f.calls.filter((n) => n !== '200').every((n) => PAPERS[n] !== undefined)).toBe(true); // only real papers were read
    f.clock.ms += ABSENT_PAPER_TTL_MS + 1;
    f.calls.length = 0;
    const later = await computePaperLabels({ ...base, fresh: true }, f.deps);
    expect(later.scan.absentSkipped).toBe(0);
    expect(f.calls.length).toBeGreaterThan(absentCount);
  });
  test('a transient read failure is not remembered as absent and the partial plan is not stored', async () => {
    const f = fakeDeps({ transientAt: '198' });
    const r = await computePaperLabels(base, f.deps);
    expect(r.scan.transient).toBe(1);
    expect(r.planCache.status).toBe('not_stored');
    expect(f.store.has('paperabsent:198')).toBe(false);
  });
  test('--cache-only never stores a plan', async () => {
    const f = fakeDeps();
    const r = await computePaperLabels({ ...base, cacheOnly: true }, f.deps);
    expect(r.planCache.status).toBe('not_stored');
  });
  test('a paper that is not book-linked refuses', async () => {
    const f = fakeDeps();
    PAPERS['300'] = paper('10/07 중1 반', '[(2022 개정) 중1] 일일평가', ['1']);
    await expect(computePaperLabels({ ...base, paperNo: '300' }, f.deps)).rejects.toThrow();
    delete PAPERS['300'];
  });
});

describe('render-cache', () => {
  const item = { examset_title: 'T', student_name: '', exam_list: [{ b: 1, a: 2 }] };
  test('stableStringify ignores key order; the key moves with the item and the epoch', () => {
    expect(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
    const k1 = renderCacheKey(item, '1');
    expect(renderCacheKey({ ...item, exam_list: [{ a: 2, b: 1 }] }, '1')).toBe(k1);
    expect(renderCacheKey({ ...item, examset_title: 'U' }, '1')).not.toBe(k1);
    expect(renderCacheKey(item, '2')).not.toBe(k1);
  });
  test('only an item without a student name is cacheable', () => {
    expect(isStudentFreeItem({ student_name: '' })).toBe(true);
    expect(isStudentFreeItem({})).toBe(true);
    expect(isStudentFreeItem({ student_name: '홍' })).toBe(false);
  });
  const makePdf = (dir: string, name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return { path: p, sha256: createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body) };
  };
  test('store, verified lookup, copy to a new path only, tamper detection', () => {
    const d = tmp();
    const key = renderCacheKey(item, '1');
    const src = makePdf(d, 'src.pdf', '%PDF-1.4 body');
    storeRenderCache(join(d, 'cache'), key, { ...src, pages: 3, paperType: 'test', producer: 'p' }, '1');
    const hit = lookupRenderCache(join(d, 'cache'), key)!;
    expect(hit.meta).toMatchObject({ format: RENDER_CACHE_FORMAT, pages: 3, paperType: 'test', producer: 'p', sha256: src.sha256 });
    const out = join(d, 'out.pdf');
    copyFromRenderCache(hit, out);
    expect(readFileSync(out, 'utf8')).toBe('%PDF-1.4 body');
    expect(() => copyFromRenderCache(hit, out)).toThrow(); // never overwrites
    writeFileSync(hit.pdfPath, 'tampered');
    expect(lookupRenderCache(join(d, 'cache'), key)).toBeNull();
  });
  test('a copy whose sha256 differs from the render result is not stored', () => {
    const d = tmp();
    const src = makePdf(d, 'src.pdf', 'abc');
    storeRenderCache(join(d, 'cache'), 'k'.repeat(64), { ...src, sha256: '0'.repeat(64) }, '1');
    expect(lookupRenderCache(join(d, 'cache'), 'k'.repeat(64))).toBeNull();
  });
  test('prune keeps the newest entries', () => {
    const d = tmp();
    const cache = join(d, 'cache');
    for (let i = 0; i < 4; i++) {
      const key = String(i).repeat(64);
      storeRenderCache(cache, key, makePdf(d, `s${i}.pdf`, `body${i}`), '1');
      const t = new Date(1_700_000_000_000 + i * 1000);
      utimesSync(join(cache, `${key}.json`), t, t);
    }
    pruneRenderCache(cache, 2);
    expect(readdirSync(cache).filter((f) => f.endsWith('.json')).sort()).toEqual(['2'.repeat(64) + '.json', '3'.repeat(64) + '.json']);
    expect(existsSync(join(cache, '0'.repeat(64) + '.pdf'))).toBe(false);
  });
});

describe('pdf merge uses the render cache', () => {
  const lmsPaper = {
    paperNo: '660001',
    header: { examset_title: '[(2022 개정) 중1] DT/ZT', examset_type: 'DT/ZT', sub_title: '[DT/ZT] 1-1 단위', theme_type: 'ganga/theme/1-test' },
    examList: [{ sel_type: 'obj', pat_no: 1, pat_name: 'p', lecture_key: 11, unit_name: 'u' }],
  };
  function router(calls: RouterPaperRequest[]): PdfRouter {
    return {
      async status() { throw new Error('unused'); },
      async vmStart() { throw new Error('unused'); },
      async vmStop() { throw new Error('unused'); },
      async renderReport() { throw new Error('unused'); },
      async renderPaper(req: RouterPaperRequest): Promise<RouterRenderResult> {
        calls.push(req);
        const body = '%PDF-1.4\nrendered ' + calls.length + '\n%%EOF\n';
        writeFileSync(req.outputPath, body);
        return {
          status: 'rendered', kind: 'paper', executor: 'pc_local', targetRequested: req.target ?? 'auto', outputPath: req.outputPath,
          sha256: createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body), pages: 2, paperType: 'test',
          producer: 'Haru Free PDF Library 2.0.8', pcCleanup: 'done', escapedCharacters: 0, sshCallCount: 1, startupMs: 0, renderMs: 100,
          gcpVmStarted: false, lmsFlockSeconds: 0,
        };
      },
    };
  }
  const run = (dir: string, out: string, calls: RouterPaperRequest[], extra: Record<string, string | boolean> = {}) =>
    runPdfMerge([{ kind: 'paper', value: '660001' }], { output: out, 'school-key': '1', 'teacher-key': '1', ...extra }, {
      env: {},
      pdfDeps: { router: router(calls) },
      fetchPaper: async () => lmsPaper,
      renderCacheDir: join(dir, 'rc'),
    });

  test('the second request for the same paper copies the cached PDF and does not render', async () => {
    const d = tmp();
    const calls: RouterPaperRequest[] = [];
    const first = await run(d, join(d, 'a.pdf'), calls);
    expect(calls).toHaveLength(1);
    expect((first.student as Record<string, unknown>).renderCache).toMatchObject({ status: 'stored' });
    // The merge answer names the kind of the paper (a book-linked paper is not the server print).
    expect(((first.preview as { sources: Record<string, unknown>[] }).sources)[0]!.paperKind).toBe('server_dt_zt');
    const second = await run(d, join(d, 'b.pdf'), calls);
    expect(calls).toHaveLength(1); // no second render
    expect((second.student as Record<string, unknown>).executor).toBe('render_cache');
    expect((second.student as Record<string, unknown>).renderCache).toMatchObject({ status: 'hit' });
    expect(readFileSync(join(d, 'b.pdf'), 'utf8')).toBe(readFileSync(join(d, 'a.pdf'), 'utf8'));
    expect((second.pdfs as Record<string, unknown>[])[0]!.sha256).toBe((first.pdfs as Record<string, unknown>[])[0]!.sha256);
  });
  test('--no-render-cache renders again; a different layout is a different entry', async () => {
    const d = tmp();
    const calls: RouterPaperRequest[] = [];
    await run(d, join(d, 'a.pdf'), calls);
    await run(d, join(d, 'b.pdf'), calls, { 'no-render-cache': true });
    expect(calls).toHaveLength(2);
    await run(d, join(d, 'c.pdf'), calls, { dispose: 'd2' });
    expect(calls).toHaveLength(3);
  });
  test('a student name or a tampered cache entry renders on the PC', async () => {
    const d = tmp();
    const calls: RouterPaperRequest[] = [];
    await run(d, join(d, 'a.pdf'), calls);
    await run(d, join(d, 'n.pdf'), calls, { 'student-name': '홍' });
    expect(calls).toHaveLength(2);
    const rc = join(d, 'rc');
    for (const f of readdirSync(rc).filter((x) => x.endsWith('.pdf'))) writeFileSync(join(rc, f), 'tampered');
    await run(d, join(d, 't.pdf'), calls);
    expect(calls).toHaveLength(3);
  });
});

describe('pdf merge --book-labels as root: one worker call for the labels', () => {
  const paperData = {
    paperNo: '660001',
    header: { examset_title: '[(2022 개정) 중1] 단원평가 - 대단원 총괄', examset_type: '단원평가', sub_title: '[가우스] 2 다라 대단원 총괄' },
    examList: [{ sel_type: 'obj', pat_no: 10, pat_name: 'p', lecture_key: 1, unit_name: 'u' }],
  };
  const labels = { paperNo: '660001', book: '가우스 중1-1-1', title: 'T', subTitle: 'S', badgeByPat: { '10': '1. 가' }, unbadgedItems: 0, warnings: [] as string[] };
  const rootOverrides = (argvLog: string[][], labelsAnswer: unknown) => ({
    euid: 0,
    env: { EDU_OPS_COLLEGE_KEY: '88001', EDU_OPS_TEACHER_KEY: '99001' },
    isolatedWorker: (argv: readonly string[]) => {
      argvLog.push([...argv]);
      const isLabels = argv[0] === 'paper' && argv[1] === 'labels';
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: isLabels ? labelsAnswer : paperData }), stderr: '' };
    },
  });
  test('the labels come from ONE "paper labels" worker call and reach the merged item', async () => {
    const d = tmp();
    const log: string[][] = [];
    const out = join(d, 'merged.json');
    const res = await runCli(['pdf', 'merge', '--paper-no', '660001', '--book-labels', '--dry-run', '--out-json', out], rootOverrides(log, labels));
    expect(res.exitCode).toBe(EXIT_OK);
    expect(log.filter((a) => a[0] === 'paper' && a[1] === 'labels')).toHaveLength(1);
    expect(log.length).toBe(2); // the paper itself and the labels: never a read per section paper
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { item: Record<string, unknown> };
    expect(merged.item.examset_title).toBe('T');
    expect(merged.item.sub_title).toBe('S');
    expect((merged.item.exam_list as Record<string, unknown>[])[0]!.exam_part).toBe('1. 가');
  });
  test('a worker release without "paper labels" (it answers the plain paper) is refused, never taken for labels', async () => {
    const d = tmp();
    const res = await runCli(['pdf', 'merge', '--paper-no', '660001', '--book-labels', '--dry-run', '--out-json', join(d, 'm.json')], rootOverrides([], paperData));
    expect(JSON.parse(res.stdout).reasonCode).toBe('paper_labels_worker_outdated');
  });
});
