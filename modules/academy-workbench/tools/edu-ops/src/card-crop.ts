import { deflateSync, inflateSync } from 'node:zlib';

/**
 * Cuts the answer area (정답, 해설) off an item card PNG before any model sees it, so the text of
 * `item-bank text` is made from an image that holds no answer.
 *
 * Card layout (StudyQ examcard, measured 2026-12-12 on the target units): black stem and choice lines,
 * then the answer area in blue: a "정답 : …" line, a "해설 :" line and the explanation. The cut is the top
 * of the first two consecutive blue text lines. A card without that shape is refused.
 */

export interface RgbImage { width: number; height: number; /** RGB, 3 bytes a pixel, row-major */ data: Uint8Array }

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_PIXELS = 4_000_000;

export class CardLayoutError extends Error {}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes an 8-bit, non-interlaced RGB, RGBA, grey or palette PNG into RGB. Anything else is refused. */
export function decodePng(png: Uint8Array): RgbImage {
  if (png.length < 33 || !PNG_SIGNATURE.every((b, i) => png[i] === b)) throw new CardLayoutError('png_signature');
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let pos = 8;
  let width = 0, height = 0, colorType = -1, palette: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= png.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(png[pos + 4]!, png[pos + 5]!, png[pos + 6]!, png[pos + 7]!);
    const body = png.subarray(pos + 8, pos + 8 + len);
    if (body.length !== len) throw new CardLayoutError('png_truncated');
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      const depth = body[8], interlace = body[12];
      colorType = body[9]!;
      if (depth !== 8 || interlace !== 0 || ![0, 2, 3, 6].includes(colorType)) throw new CardLayoutError('png_format');
      if (width < 1 || height < 1 || width * height > MAX_PIXELS) throw new CardLayoutError('png_size');
    } else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!width || idat.length === 0 || (colorType === 3 && !palette)) throw new CardLayoutError('png_incomplete');
  const bpp = colorType === 2 ? 3 : colorType === 6 ? 4 : 1;
  const stride = width * bpp;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  } catch {
    throw new CardLayoutError('png_data');
  }
  if (raw.length < (stride + 1) * height) throw new CardLayoutError('png_truncated');
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp]! : 0, b = prev[i]!, c = i >= bpp ? prev[i - bpp]! : 0;
      const x = line[i]!;
      cur[i] = (f === 0 ? x : f === 1 ? x + a : f === 2 ? x + b : f === 3 ? x + ((a + b) >> 1) : f === 4 ? x + paeth(a, b, c) : -1) & 0xff;
      if (f > 4) throw new CardLayoutError('png_filter');
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      if (colorType === 2 || colorType === 6) { out[o] = cur[x * bpp]!; out[o + 1] = cur[x * bpp + 1]!; out[o + 2] = cur[x * bpp + 2]!; }
      else if (colorType === 0) { out[o] = out[o + 1] = out[o + 2] = cur[x]!; }
      else { const p = cur[x]! * 3; out[o] = palette![p] ?? 0; out[o + 1] = palette![p + 1] ?? 0; out[o + 2] = palette![p + 2] ?? 0; }
    }
    prev.set(cur);
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  v.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Encodes the first `rows` rows of an RGB image as a PNG. */
export function encodePngRows(img: RgbImage, rows: number): Uint8Array {
  const h = Math.max(1, Math.min(rows, img.height));
  const stride = img.width * 3;
  const raw = new Uint8Array((stride + 1) * h);
  for (let y = 0; y < h; y++) raw.set(img.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, img.width); v.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 2;
  const parts = [new Uint8Array(PNG_SIGNATURE), chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(deflateSync(raw))), chunk('IEND', new Uint8Array(0))];
  return new Uint8Array(Buffer.concat(parts));
}

export interface TextBand { top: number; bottom: number; ink: number; blue: number }

/** Horizontal text lines: runs of rows with ink (dark or coloured pixels), gaps of 1 row closed. */
export function textBands(img: RgbImage): TextBand[] {
  const bands: TextBand[] = [];
  let open: TextBand | null = null, gap = 0;
  for (let y = 0; y < img.height; y++) {
    let ink = 0, blue = 0;
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 3;
      const r = img.data[o]!, g = img.data[o + 1]!, b = img.data[o + 2]!;
      if (Math.min(r, g, b) < 170) ink++;
      if (b > 120 && b - r > 60 && b - g > 30) blue++;
    }
    if (ink >= 2) {
      if (!open) open = { top: y, bottom: y, ink: 0, blue: 0 };
      open.bottom = y; open.ink += ink; open.blue += blue; gap = 0;
    } else if (open && ++gap > 1) { bands.push(open); open = null; gap = 0; }
  }
  if (open) bands.push(open);
  return bands;
}

/** True when any of the first `rows` rows holds a pixel tinted blue, however faint (b exceeds r and g by >20). */
export function hasBluishPixel(img: RgbImage, rows: number): boolean {
  const end = Math.min(rows, img.height) * img.width * 3;
  for (let o = 0; o < end; o += 3) {
    const r = img.data[o]!, g = img.data[o + 1]!, b = img.data[o + 2]!;
    if (b - r > 20 && b - g > 20) return true;
  }
  return false;
}

/** Row where the answer area starts: the top of the first of two consecutive blue text lines ("정답 : …", "해설 :"). */
export function answerCutRow(img: RgbImage): number {
  const bands = textBands(img);
  const isBlueLine = (b: TextBand | undefined) => !!b && b.blue >= 8 && b.blue / Math.max(1, b.ink) > 0.3 && b.bottom - b.top <= 24;
  const i = bands.findIndex((b, k) => isBlueLine(b) && isBlueLine(bands[k + 1]));
  // The answer area needs a stem above it; no such pair, or nothing above, is not a card of the known shape.
  if (i < 1) throw new CardLayoutError('card_layout_unqualified');
  // Fail closed: the rows the model will see hold no bluish pixel at all, even a faint one (measured: 0 on
  // every real card). A 정답 line the strict line test missed would show here, so the card is refused.
  // A card may end at "해설 :" (measured), so nothing is required below the pair.
  const cut = bands[i]!.top;
  if (hasBluishPixel(img, Math.max(1, cut - 2))) throw new CardLayoutError('card_layout_unqualified');
  return cut;
}

/** The card cut above its answer area, as a PNG. */
export function cropAnswerArea(png: Uint8Array): { png: Uint8Array; cutRow: number; height: number } {
  const img = decodePng(png);
  const cutRow = answerCutRow(img);
  return { png: encodePngRows(img, Math.max(1, cutRow - 2)), cutRow, height: img.height };
}
