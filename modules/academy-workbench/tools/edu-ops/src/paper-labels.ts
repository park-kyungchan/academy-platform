import { EduOpsError, refuse } from './types.ts';

/**
 * Book-structure labels of a book-linked LMS paper (`pdf merge --book-labels`).
 *
 * The default section badge of `pdf merge` (`deriveSectionLabel`) is the paper title squeezed to 24 characters
 * (`가우스 2단원 대단원총괄`): it names neither the grade and term of the book nor the unit. This module builds the
 * labels from the pinned textbook structure (`data/textbook-structure.json`) instead, each fact printed once:
 *   - title      = book (brand, grade, term, volume) + kind of the paper       (`가우스 중1 1학기(시리즈 1) · 대단원 총괄평가`)
 *   - sub_title  = 대단원 and its 중단원 (unit total), or 대단원 > 중단원 > 소단원 (one section)
 *   - badge/item = the item's 소단원 (unit total only; a section paper has one 소단원, already in sub_title)
 * The 소단원 of an item comes from its `pat_no`: the same pattern in the section papers of the unit (every section paper
 * of the book block that precedes the unit total). An item whose pattern is in no or in more than one 소단원 gets no badge:
 * a label is never guessed.
 */

export type PaperLevel = 'elementary' | 'middle' | 'high';

export interface LabelHeader {
  examset_title?: unknown;
  examset_type?: unknown;
  sub_title?: unknown;
}

export interface ParsedLabelHeader {
  brand: string;
  schoolLevel: PaperLevel;
  grade: number;
  kind: 'unit_total' | 'section';
  majorNo: string;
  minorNo: string | null;
  /** 대단원 title (unit total) or 소단원 title (section paper), as the LMS writes it. */
  title: string;
  /** The text after the grade tag of `examset_title` for a section paper (`필수예제`, `유형다지기`, ...). */
  sectionKind: string | null;
}

export interface StructureUnitLike {
  major: { no: string; title: string };
  middle: { no: string; title: string } | null;
  minor: { no: string; title: string } | null;
  printed: { major: string; middle: string | null; minor: string | null };
  codes?: { lms?: { code: string | null } };
}

export interface StructureBookLike {
  book: string;
  identity: { brand: string | null; schoolLevel: string; grade: number | null; term: number | null; volume: number | null; subject: string | null };
  chapters: { no: string; title: string; printedLabel: string }[];
  units: StructureUnitLike[];
}

export const TITLE_MAX_CHARS = 30;
export const SUB_TITLE_MAX_CHARS = 48;
export const BADGE_MAX_CHARS = 16;

const LEVEL_WORD: Record<string, PaperLevel> = { 초: 'elementary', 중: 'middle', 고: 'high' };
const LEVEL_SHORT: Record<PaperLevel, string> = { elementary: '초', middle: '중', high: '고' };
const norm = (s: string): string => s.normalize('NFC').replace(/\s+/g, '');
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Reads grade, brand, unit number and title from an LMS paper header; null when it is not a book-linked paper. */
export function parseLabelHeader(h: LabelHeader): ParsedLabelHeader | null {
  const examTitle = text(h.examset_title);
  const sub = text(h.sub_title);
  const lv = /(초|중|고)(\d+)\]/.exec(examTitle);
  const sm = /^\[([^\]]+)\]\s*(\d+)(?:-(\d+))?\s+(.+)$/.exec(sub);
  if (!lv || !sm) return null;
  const [, brand, majorNo, minorNo, rest] = sm as unknown as [string, string, string, string | undefined, string];
  const total = /대단원\s*총괄/.test(rest) || /대단원\s*총괄/.test(examTitle);
  if (minorNo === undefined && !total) return null;
  const title = total ? rest.replace(/\s*대단원\s*총괄(평가)?\s*$/, '').trim() : rest.trim();
  const after = examTitle.replace(/^.*?\]\s*/, '').trim();
  return {
    brand: brand.trim(),
    schoolLevel: LEVEL_WORD[lv[1]!]!,
    grade: Number(lv[2]),
    kind: minorNo === undefined ? 'unit_total' : 'section',
    majorNo,
    minorNo: minorNo ?? null,
    title,
    sectionKind: minorNo === undefined ? null : after || null,
  };
}

const lmsCode = (u: StructureUnitLike): string | null => u.codes?.lms?.code ?? null;

/**
 * The structure record of the book that holds this paper: same brand, school level and grade, and a chapter (unit total)
 * or a 소단원 (section paper, by its LMS code and title) that matches. Not unique -> refuses with the candidates; `bookName`
 * (`--book`) picks one by its structure name.
 */
export function resolveLabelBook(
  records: readonly StructureBookLike[],
  parsed: ParsedLabelHeader,
  bookName?: string,
): StructureBookLike {
  if (bookName) {
    const hit = records.find((r) => r.book === bookName);
    if (!hit) refuse('invalid_input', 'book_labels_book_unknown', ['--book'], `No book named ${bookName} in the pinned textbook structure.`);
    return hit;
  }
  const candidates = records.filter(
    (r) =>
      r.identity.brand === parsed.brand &&
      r.identity.schoolLevel === parsed.schoolLevel &&
      r.identity.grade === parsed.grade &&
      (parsed.kind === 'unit_total'
        ? r.chapters.some((c) => c.no === parsed.majorNo && norm(c.title) === norm(parsed.title))
        : r.units.some((u) => lmsCode(u) === `${parsed.majorNo}-${parsed.minorNo}` && u.minor !== null && norm(u.minor.title) === norm(parsed.title))),
  );
  if (candidates.length === 1) return candidates[0]!;
  refuse(
    'invalid_input',
    candidates.length === 0 ? 'book_labels_book_not_found' : 'book_labels_book_ambiguous',
    ['--book-labels'],
    candidates.length === 0
      ? 'No book of the pinned textbook structure matches this paper (brand, grade, unit title); the paper keeps its own labels. Name the book with --book if it is a book-linked paper.'
      : `Several books match (${candidates.map((c) => c.book).join(', ')}); pass --book <name>.`,
  );
}

/** The unit's 소단원 (every unit of the major) in book order. */
export const unitsOfMajor = (book: StructureBookLike, majorNo: string): StructureUnitLike[] =>
  book.units.filter((u) => u.major.no === majorNo && lmsCode(u) !== null);

/** `가우스 중1 1학기(시리즈 1)` (middle and elementary), `가우스 수학Ⅰ 2권` (high school, no term). */
export function bookHeading(book: StructureBookLike): string {
  const id = book.identity;
  const brand = id.brand ?? '';
  if (id.term !== null && id.grade !== null) {
    const level = LEVEL_SHORT[id.schoolLevel as PaperLevel] ?? '';
    return `${brand} ${level}${id.grade} ${id.term}학기${id.volume !== null ? `(시리즈 ${id.volume})` : ''}`;
  }
  return `${brand} ${id.subject ?? ''}${id.volume !== null ? ` ${id.volume}권` : ''}`.trim();
}

const fit = (variants: string[], max: number): string | null => variants.find((v) => [...v].length <= max) ?? null;

export interface PaperLabelPlan {
  book: string;
  title: string;
  subTitle: string;
  /** `pat_no` -> badge text; only patterns found in exactly one 소단원. */
  badgeByPat: Record<string, string>;
  /** Item count whose pattern is in no (or several) 소단원: printed without a badge. */
  unbadgedItems: number;
  warnings: string[];
}

/** Section papers of a unit: LMS code (`2-4`) -> the `pat_no`s of its papers. */
export type SiblingPatMap = Record<string, string[]>;

export function buildPaperLabelPlan(input: {
  parsed: ParsedLabelHeader;
  book: StructureBookLike;
  /** `pat_no` of every item of the paper, in order. */
  itemPats: readonly string[];
  siblings: SiblingPatMap;
  kindWord?: string;
}): PaperLabelPlan {
  const { parsed, book } = input;
  const units = unitsOfMajor(book, parsed.majorNo);
  const first = units[0];
  if (!first) refuse('no_data', 'book_labels_unit_unknown', ['--book-labels'], `${book.book} has no unit ${parsed.majorNo} with LMS codes.`);
  const heading = bookHeading(book);
  const warnings: string[] = [];
  const kindWord = input.kindWord ?? (parsed.kind === 'unit_total' ? '대단원 총괄평가' : parsed.sectionKind ?? '');
  const title = fit([`${heading} · ${kindWord}`, heading], TITLE_MAX_CHARS);
  if (!title) refuse('invalid_input', 'book_labels_too_long', ['title'], `The book heading is longer than ${TITLE_MAX_CHARS} characters: ${heading}.`);

  let subTitle: string | null;
  const badgeByPat: Record<string, string> = {};
  let unbadgedItems = 0;
  if (parsed.kind === 'unit_total') {
    const major = first.printed.major;
    const middles = [...new Set(units.map((u) => u.printed.middle).filter((m): m is string => !!m))];
    subTitle = fit([`${major} (${middles.join(' · ')})`, major], SUB_TITLE_MAX_CHARS);
    const patToCodes = new Map<string, Set<string>>();
    for (const [code, pats] of Object.entries(input.siblings)) for (const p of pats) (patToCodes.get(p) ?? patToCodes.set(p, new Set()).get(p)!).add(code);
    const byCode = new Map(units.map((u) => [lmsCode(u)!, u]));
    const missing = units.filter((u) => !(lmsCode(u)! in input.siblings)).map((u) => lmsCode(u)!);
    if (missing.length > 0) warnings.push(`no section paper read for ${missing.join(', ')}`);
    for (const p of new Set(input.itemPats)) {
      const codes = patToCodes.get(p);
      const u = codes && codes.size === 1 ? byCode.get([...codes][0]!) : undefined;
      if (u?.printed.minor) {
        const full = u.printed.minor;
        badgeByPat[p] = [...full].length <= BADGE_MAX_CHARS ? full : `${[...full].slice(0, BADGE_MAX_CHARS - 1).join('')}…`;
      }
    }
    unbadgedItems = input.itemPats.filter((p) => badgeByPat[p] === undefined).length;
    if (unbadgedItems > 0) warnings.push(`${unbadgedItems} item(s) have a pattern in no or in several 소단원: no badge`);
  } else {
    const u = units.find((x) => lmsCode(x) === `${parsed.majorNo}-${parsed.minorNo}`);
    if (!u || !u.printed.middle || !u.printed.minor) refuse('no_data', 'book_labels_unit_unknown', ['--book-labels'], `${book.book} has no 소단원 ${parsed.majorNo}-${parsed.minorNo}.`);
    subTitle = fit([`${u.printed.major} > ${u.printed.middle} > ${u.printed.minor}`, `${u.printed.middle} > ${u.printed.minor}`, u.printed.minor], SUB_TITLE_MAX_CHARS);
  }
  if (!subTitle) refuse('invalid_input', 'book_labels_too_long', ['sub_title'], `The unit labels are longer than ${SUB_TITLE_MAX_CHARS} characters.`);
  return { book: book.book, title, subTitle, badgeByPat, unbadgedItems, warnings };
}

export interface SiblingScanDeps {
  /** Reads one LMS paper (`edu-ops paper` data); throws when the paper does not exist or cannot be read. */
  fetchPaper: (paperNo: string) => Promise<Record<string, unknown>>;
}

/**
 * Reads the papers that precede `paperNo` (the unit total comes last in the block of its unit) and collects, per 소단원 code
 * of this unit, the `pat_no`s of its section papers. Stops when every 소단원 of the unit has a paper and `quietReads` further
 * reads found none, when a unit total of an earlier unit of the same book is met after coverage, or after `maxReads`.
 */
export async function scanSiblingPapers(
  paperNo: string,
  parsed: ParsedLabelHeader,
  book: StructureBookLike,
  deps: SiblingScanDeps,
  limits: { maxReads?: number; quietReads?: number } = {},
): Promise<{ siblings: SiblingPatMap; reads: number; unreadable: number }> {
  const maxReads = limits.maxReads ?? 260;
  const quietReads = limits.quietReads ?? 20;
  const codes = new Set(unitsOfMajor(book, parsed.majorNo).map((u) => lmsCode(u)!));
  const siblings: SiblingPatMap = {};
  let reads = 0;
  let unreadable = 0;
  let quiet = 0;
  const start = Number(paperNo);
  for (let n = start - 1; n > 0 && reads < maxReads; n--) {
    reads++;
    let rec: Record<string, unknown>;
    try {
      rec = await deps.fetchPaper(String(n));
    } catch {
      unreadable++;
      if (Object.keys(siblings).length === codes.size) quiet++;
      if (quiet >= quietReads) break;
      continue;
    }
    const header = (rec.header ?? {}) as LabelHeader;
    const p = parseLabelHeader(header);
    const sameBook = p && p.brand === parsed.brand && p.schoolLevel === parsed.schoolLevel && p.grade === parsed.grade;
    if (sameBook && p.kind === 'section' && p.majorNo === parsed.majorNo && codes.has(`${p.majorNo}-${p.minorNo}`)) {
      const code = `${p.majorNo}-${p.minorNo}`;
      const pats = (Array.isArray(rec.examList) ? rec.examList : []).map((e) => String((e as { pat_no?: unknown }).pat_no ?? '')).filter((x) => x !== '');
      siblings[code] = [...new Set([...(siblings[code] ?? []), ...pats])];
      quiet = 0;
      continue;
    }
    const covered = Object.keys(siblings).length === codes.size;
    if (covered && sameBook && p.kind === 'unit_total' && Number(p.majorNo) < Number(parsed.majorNo)) break;
    if (covered) quiet++;
    if (quiet >= quietReads) break;
  }
  return { siblings, reads, unreadable };
}

/** Bumped when the label format of `buildPaperLabelPlan` changes: part of the plan cache key. */
export const PAPER_LABELS_VERSION = 'v1';
/** An LMS number with no paper stays "absent" for this long before it is read again (a block can be registered later). */
export const ABSENT_PAPER_TTL_MS = 7 * 24 * 3600 * 1000;

export interface PaperLabelsDeps {
  now(): number;
  getJson(key: string): { payload: unknown; syncedAtMs: number } | null;
  putJson(key: string, kind: 'paper_labels' | 'paper_absent', scopeKey: string, payload: unknown): void;
  /** One LMS paper (`edu-ops paper` data): from the cache when held, else read once. Throws `paper_not_found` when it does not exist. */
  readPaper(paperNo: string): Promise<{ data: Record<string, unknown>; live: boolean }>;
}

export interface PaperLabelsResult {
  paperNo: string;
  book: string;
  title: string;
  subTitle: string;
  badgeByPat: Record<string, string>;
  unbadgedItems: number;
  warnings: string[];
  planCache: { status: 'hit' | 'miss' | 'stored' | 'not_stored'; key: string };
  scan: { reads: number; cached: number; live: number; absentSkipped: number; transient: number };
}

/**
 * The labels of one book-linked paper, cached per paper. The plan derives only from the immutable paper, the immutable section
 * papers of its unit and the pinned textbook structure, so it is stored under a key that carries the structure's sha256 and the
 * label format version: a new structure file or a new format is a new key, and no student data is involved. A scan that read every
 * 소단원 of the unit without a transient failure is stored; a partial one is not. Numbers with no paper are remembered
 * (`ABSENT_PAPER_TTL_MS`) so a repeated scan of a mixed block does not ask the LMS again.
 */
export async function computePaperLabels(
  input: { paperNo: string; bookName?: string; structures: readonly StructureBookLike[]; structureSha256: string; fresh?: boolean; cacheOnly?: boolean },
  deps: PaperLabelsDeps,
): Promise<PaperLabelsResult> {
  const target = await deps.readPaper(input.paperNo);
  const header = (target.data.header ?? {}) as LabelHeader;
  const parsed = parseLabelHeader(header);
  if (!parsed) {
    refuse(
      'invalid_input',
      'book_labels_not_book_paper',
      ['--book-labels'],
      'The paper header is not a book-linked paper ("[<brand>] <unit> ... 대단원 총괄" or "[<brand>] <unit>-<section> ..."); keep its own labels or label it with --title/--sub-title.',
    );
  }
  const book = resolveLabelBook(input.structures, parsed, input.bookName);
  const key = `paperlabels:${input.paperNo}:${PAPER_LABELS_VERSION}:${input.structureSha256.slice(0, 16)}:${book.book}`;
  const empty = { reads: 0, cached: 0, live: 0, absentSkipped: 0, transient: 0 };
  if (!input.fresh) {
    const hit = deps.getJson(key);
    if (hit) return { ...(hit.payload as Omit<PaperLabelsResult, 'planCache' | 'scan'>), planCache: { status: 'hit', key }, scan: empty } as PaperLabelsResult;
  }
  const itemPats = (Array.isArray(target.data.examList) ? (target.data.examList as Record<string, unknown>[]) : []).map((e) => String(e.pat_no ?? ''));
  const counters = { ...empty };
  let siblings: SiblingPatMap = {};
  if (parsed.kind === 'unit_total') {
    const scan = await scanSiblingPapers(
      input.paperNo,
      parsed,
      book,
      {
        fetchPaper: async (n) => {
          // --fresh re-reads the target and recomputes the plan; a number known to be absent still waits for its TTL.
          const absent = deps.getJson(`paperabsent:${n}`);
          if (absent && deps.now() - absent.syncedAtMs < ABSENT_PAPER_TTL_MS) {
            counters.absentSkipped++;
            throw new Error('paper_absent_cached');
          }
          try {
            const r = await deps.readPaper(n);
            if (r.live) counters.live++;
            else counters.cached++;
            return r.data;
          } catch (err) {
            if (err instanceof EduOpsError && err.reasonCode === 'paper_not_found') deps.putJson(`paperabsent:${n}`, 'paper_absent', `paper_${n}`, { absent: true });
            else counters.transient++;
            throw err;
          }
        },
      },
    );
    siblings = scan.siblings;
    counters.reads = scan.reads;
  }
  const plan = buildPaperLabelPlan({ parsed, book, itemPats, siblings });
  const complete = counters.transient === 0 && !input.cacheOnly && !plan.warnings.some((w) => w.startsWith('no section paper read'));
  const body = { paperNo: input.paperNo, book: plan.book, title: plan.title, subTitle: plan.subTitle, badgeByPat: plan.badgeByPat, unbadgedItems: plan.unbadgedItems, warnings: plan.warnings };
  if (complete) deps.putJson(key, 'paper_labels', `paperlabels_${input.paperNo}`, body);
  return { ...body, planCache: { status: complete ? 'stored' : 'not_stored', key }, scan: counters };
}
