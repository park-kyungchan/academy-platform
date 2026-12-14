import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { refuse } from './types.ts';

/**
 * Rasterized print copies (specs/edu-ops/lesson-and-print.md R8): the printer's own PDF interpreter drops the vendor PDFs'
 * CID TrueType text (Custom encoding, no ToUnicode), so every page is rendered on the host with poppler (`pdftoppm`, 300 dpi,
 * JPEG) and wrapped in an image-only PDF written here (one DCTDecode image XObject per page, no fonts). No new native
 * dependency: poppler-utils is already used by the host tools (`pdfinfo`, `pdfunite`).
 */

export const RASTER_DPI = 300 as const;
export const RASTER_JPEG_QUALITY = 90 as const;
export const RASTER_PRODUCER = 'edu-ops raster/1' as const;
const MAX_RASTER_PAGES = 200;

export interface JpegInfo {
  width: number;
  height: number;
  components: 1 | 3;
}

/** Reads width, height and component count from the first SOF marker of a baseline or progressive JPEG. */
export function readJpegInfo(buf: Uint8Array): JpegInfo {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    refuse('parser_drift', 'raster_jpeg_invalid', ['jpeg'], 'Not a JPEG (no SOI marker).');
  }
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) {
      refuse('parser_drift', 'raster_jpeg_invalid', ['jpeg'], 'JPEG marker expected.');
    }
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = (buf[i + 2]! << 8) | buf[i + 3]!;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 >= buf.length) break;
      const height = (buf[i + 5]! << 8) | buf[i + 6]!;
      const width = (buf[i + 7]! << 8) | buf[i + 8]!;
      const components = buf[i + 9]!;
      if (width < 1 || height < 1 || (components !== 1 && components !== 3)) {
        refuse('parser_drift', 'raster_jpeg_invalid', ['jpeg'], 'JPEG must be gray or RGB with a positive size.');
      }
      return { width, height, components: components as 1 | 3 };
    }
    if (marker === 0xda) break;
    i += 2 + len;
  }
  return refuse('parser_drift', 'raster_jpeg_invalid', ['jpeg'], 'JPEG has no frame header.');
}

export interface RasterPage {
  jpeg: Uint8Array;
  /** Page size in PDF points (1/72 inch). */
  widthPt: number;
  heightPt: number;
}

const ascii = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * Writes an image-only PDF 1.4: catalog, page tree, and per page one Page, one content stream and one DCTDecode image.
 * Deterministic for the same pages (no dates, no ids), so the same raster gives the same sha256.
 */
export function buildImagePdf(pages: readonly RasterPage[]): Uint8Array {
  if (pages.length === 0 || pages.length > MAX_RASTER_PAGES) {
    refuse('invalid_input', 'raster_page_count_invalid', ['pages'], `An image PDF holds 1..${MAX_RASTER_PAGES} pages.`);
  }
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (part: Uint8Array) => {
    chunks.push(part);
    size += part.length;
  };
  const obj = (num: number, body: Uint8Array[] | string) => {
    offsets[num] = size;
    push(ascii(`${num} 0 obj\n`));
    if (typeof body === 'string') push(ascii(body));
    else for (const b of body) push(b);
    push(ascii('\nendobj\n'));
  };
  push(ascii('%PDF-1.4\n'));
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const pageCount = pages.length;
  // 1 catalog, 2 pages, 3 info, then 3 objects per page.
  const pageObj = (k: number) => 4 + k * 3;
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${pageCount} /Kids [${pages.map((_, k) => `${pageObj(k)} 0 R`).join(' ')}] >>`);
  obj(3, `<< /Producer (${RASTER_PRODUCER}) >>`);
  pages.forEach((page, k) => {
    const info = readJpegInfo(page.jpeg);
    const w = Number(page.widthPt.toFixed(2));
    const h = Number(page.heightPt.toFixed(2));
    if (!(w > 0 && h > 0 && w < 14400 && h < 14400)) {
      refuse('invalid_input', 'raster_page_size_invalid', ['page'], 'Page size must be positive and under 200 inches.');
    }
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`;
    obj(
      pageObj(k),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${pageObj(k) + 2} 0 R >> >> /Contents ${pageObj(k) + 1} 0 R >>`,
    );
    obj(pageObj(k) + 1, [ascii(`<< /Length ${content.length} >>\nstream\n${content}endstream`)]);
    obj(pageObj(k) + 2, [
      ascii(
        `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace /${info.components === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`,
      ),
      page.jpeg,
      ascii('\nendstream'),
    ]);
  });
  const objectCount = 4 + pageCount * 3;
  const xrefAt = size;
  let xref = `xref\n0 ${objectCount}\n0000000000 65535 f \n`;
  for (let n = 1; n < objectCount; n++) xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(ascii(xref));
  push(ascii(`trailer\n<< /Size ${objectCount} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`));
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export interface CommandRunner {
  (cmd: string, args: readonly string[], options: { timeoutMs: number }): { status: number | null; stdout: string; stderr: string };
}

export const defaultCommandRunner: CommandRunner = (cmd, args, options) => {
  const res = spawnSync(cmd, [...args], { encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

/** Page count of a PDF by `pdfinfo` (null when poppler cannot read it). */
export function pdfPageCount(path: string, run: CommandRunner = defaultCommandRunner): number | null {
  const res = run('pdfinfo', [path], { timeoutMs: 30_000 });
  if (res.status !== 0) return null;
  const m = /^Pages:\s+(\d+)/m.exec(res.stdout);
  return m ? Number(m[1]) : null;
}

export interface RasterizeResult {
  pdf: Uint8Array;
  pages: number;
  dpi: number;
  gray: boolean;
}

/**
 * Renders every page of `input` at `dpi` with `pdftoppm -jpeg` (gray: `pdftocairo -jpeg -gray`, 1-component JPEGs) into a private temp directory, wraps the
 * pages into an image-only PDF and removes the temp files. Refuses `raster_failed` when poppler fails or the page count differs.
 */
export function rasterizePdf(
  input: string,
  options: { dpi?: number; gray?: boolean; tmpRoot?: string; run?: CommandRunner } = {},
): RasterizeResult {
  const run = options.run ?? defaultCommandRunner;
  const dpi = options.dpi ?? RASTER_DPI;
  const gray = options.gray === true;
  const sourcePages = pdfPageCount(input, run);
  if (sourcePages === null || sourcePages < 1 || sourcePages > MAX_RASTER_PAGES) {
    refuse('invalid_input', 'raster_failed', ['pdfinfo', input], 'The PDF cannot be read by poppler (pdfinfo) or has no pages.');
  }
  const work = mkdtempSync(join(options.tmpRoot ?? '/tmp', 'edu-ops-raster-'));
  try {
    const prefix = join(work, 'p');
    // pdftoppm ignores -gray with -jpeg (poppler 24.02 still writes 3-component RGB JPEGs), so the gray path renders with
    // pdftocairo (same poppler-utils package), whose -jpeg -gray writes 1-component JPEGs; the color path keeps pdftoppm.
    const tool = gray ? 'pdftocairo' : 'pdftoppm';
    const res = run(tool, ['-r', String(dpi), '-jpeg', '-jpegopt', `quality=${RASTER_JPEG_QUALITY}`, ...(gray ? ['-gray'] : []), input, prefix], { timeoutMs: 300_000 });
    if (res.status !== 0) {
      refuse('system_error', 'raster_failed', [tool], `${tool} failed to render the PDF.`);
    }
    const files = readdirSync(work)
      .filter((f) => /^p-\d+\.jpg$/.test(f))
      .sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
    if (files.length !== sourcePages) {
      refuse('system_error', 'raster_failed', [tool], `${tool} wrote ${files.length} pages for ${sourcePages}.`);
    }
    const pages: RasterPage[] = files.map((f) => {
      const jpeg = new Uint8Array(readFileSync(join(work, f)));
      const info = readJpegInfo(jpeg);
      if (gray && info.components !== 1) refuse('system_error', 'raster_failed', [tool], 'The monochrome raster is not a gray JPEG.');
      return { jpeg, widthPt: (info.width * 72) / dpi, heightPt: (info.height * 72) / dpi };
    });
    return { pdf: buildImagePdf(pages), pages: pages.length, dpi, gray };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
