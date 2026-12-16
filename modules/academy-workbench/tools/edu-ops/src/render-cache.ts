import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Reuse of a rendered student paper PDF (`pdf merge`).
 *
 * A student paper of one LMS paper carries no student data (`student_name` is empty): the same print item and layout always
 * give the same pages, whoever receives it. The PDF is therefore stored once under the sha256 of
 *   { cache format, render epoch, the print item exactly as sent to the renderer }
 * and copied to the requested output path on the next request (15-25 s of PC render saved per paper). Never used for clinics
 * or any item with a student name. The render epoch is the one thing the program cannot see (the vendor exe on the PC):
 * bump `EDU_OPS_PDF_RENDER_EPOCH` when that program changes, and every entry becomes a miss.
 */
export const RENDER_CACHE_FORMAT = 'edu-ops.pdf-render-cache/1';
export const DEFAULT_RENDER_CACHE_DIR = '/var/lib/academy-read/edu-ops-render-cache';
export const MAX_RENDER_CACHE_ENTRIES = 300;

export interface RenderCacheMeta {
  format: typeof RENDER_CACHE_FORMAT;
  key: string;
  sha256: string;
  bytes: number;
  pages: number | null;
  paperType: string | null;
  producer: string | null;
  createdAt: string;
  renderEpoch: string;
}

/** Deterministic JSON (object keys sorted) so the same item always hashes the same. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function renderCacheKey(item: Record<string, unknown>, renderEpoch: string): string {
  return createHash('sha256').update(stableStringify({ format: RENDER_CACHE_FORMAT, renderEpoch, item })).digest('hex');
}

/** True only for an item that carries no student: the PDF is then the same for everyone. */
export function isStudentFreeItem(item: Record<string, unknown>): boolean {
  const name = item.student_name;
  return name === undefined || name === null || name === '';
}

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Returns the verified cache entry, or null (absent, unreadable, or its bytes no longer match the recorded sha256). */
export function lookupRenderCache(dir: string, key: string): { pdfPath: string; meta: RenderCacheMeta } | null {
  const pdfPath = join(dir, `${key}.pdf`);
  const metaPath = join(dir, `${key}.json`);
  if (!existsSync(pdfPath) || !existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RenderCacheMeta;
    if (meta.format !== RENDER_CACHE_FORMAT || meta.key !== key) return null;
    if (statSync(pdfPath).size !== meta.bytes || sha256File(pdfPath) !== meta.sha256) return null;
    return { pdfPath, meta };
  } catch {
    return null;
  }
}

/** Copies the cached PDF to a NEW path (never overwrites; 0600). */
export function copyFromRenderCache(entry: { pdfPath: string }, outputPath: string): void {
  copyFileSync(entry.pdfPath, outputPath, constants.COPYFILE_EXCL);
  chmodSync(outputPath, 0o600);
}

/** Stores a rendered PDF (atomic: temp file then rename) and prunes the oldest entries beyond the bound. */
export function storeRenderCache(
  dir: string,
  key: string,
  source: { path: string; sha256: string; bytes: number; pages?: unknown; paperType?: unknown; producer?: unknown },
  renderEpoch: string,
  now: Date = new Date(),
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pdfPath = join(dir, `${key}.pdf`);
  const metaPath = join(dir, `${key}.json`);
  const tmp = `${pdfPath}.tmp.${process.pid}`;
  copyFileSync(source.path, tmp);
  chmodSync(tmp, 0o600);
  if (sha256File(tmp) !== source.sha256) {
    unlinkSync(tmp);
    return;
  }
  renameSync(tmp, pdfPath);
  const meta: RenderCacheMeta = {
    format: RENDER_CACHE_FORMAT,
    key,
    sha256: source.sha256,
    bytes: source.bytes,
    pages: typeof source.pages === 'number' ? source.pages : null,
    paperType: typeof source.paperType === 'string' ? source.paperType : null,
    producer: typeof source.producer === 'string' ? source.producer : null,
    createdAt: now.toISOString(),
    renderEpoch,
  };
  const fd = openSync(metaPath, 'w', 0o600);
  try {
    writeSync(fd, JSON.stringify(meta, null, 2) + '\n');
  } finally {
    closeSync(fd);
  }
  pruneRenderCache(dir, MAX_RENDER_CACHE_ENTRIES);
}

export function pruneRenderCache(dir: string, max: number): void {
  const metas = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const old of metas.slice(max)) {
    for (const ext of ['.json', '.pdf']) {
      try {
        unlinkSync(join(dir, old.f.replace(/\.json$/, ext)));
      } catch {
        // already gone
      }
    }
  }
}
