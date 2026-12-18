import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  executeWithOwnerSession,
  runInRequestMode,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { clinicWireObjects, type ClinicMode, type CustomPattern } from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts';
import { GatedWriteRefusal } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import { paperPrintItem, type PaperPrintCase } from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';
import { ClinicPaperService, type ClinicPaperBackend } from './clinic-service.ts';
import { runCli as runPdfRouterCli, type CliDeps as PdfCliDeps } from '../../edu-ops-pdf/src/index.ts';
import {
  CLINIC_ATTEMPT_ID_RE,
  CLINIC_MULTIPLY_X1_RULE,
  DEFAULT_CLINIC_REPRINT_ROOT,
  deriveSectionLabel,
  loadClinicReprintReadOnly,
  previewClinicCountFromAttempt,
  stripStudentSuffix,
} from './paper-merge.ts';
import { buildPdfForwardArgv, runPdfMerge } from './pdf.ts';
import { DEFAULT_PRINT_OPTIONS, stableJson } from './print.ts';
import { readAssessments, readDailyRecord, readPaper, readPrestudy, type ReaderRuntime } from './readers.ts';
import { loadPrincipalFromEnv } from './runner.ts';
import { EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError, redactSensitive, refuse } from './types.ts';

/**
 * `edu-ops lesson plan|apply` (specs/edu-ops/lesson-and-print.md R1..R4): the one-student lesson run as deterministic commands.
 * plan (read-only, S0-S3 and S7): the previous lesson and its homework verbatim, prestudy waiting for the teacher's check, item-level
 * results of every attempt, clinic candidates (distinct wrong pat_no per section, newest first, sections already clinicked marked),
 * and the DT/ZT section papers not yet taken (found from paper headers, Tier 0 cache first, never a blind scan). It emits gate G1
 * (the clinic saves) and G2 (the print list), each with its planSha256.
 * apply --gate G1 --approve <sha>: per clinic a fresh review then the save of the repo's gated clinic write path
 * (src/clinic-service.ts ClinicPaperService: review token, ledger, approval, read-only readback; printPdf false), then one merged clinic
 * paper with section labels (student + answer) and every DT/ZT paper kept per paper as its original student_paper and
 * answer_paper. The PDFs are listed for G2; printing is its own gate (`edu-ops print plan`).
 */

export const LESSON_PLAN_SCHEMA = 'edu-ops.lesson-plan/1' as const;
export const LESSON_STAGE_SCHEMA = 'edu-ops.lesson-stage/1' as const;
export const LESSON_G1_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_GATED_LEDGER_PATH = '/var/lib/academy-gated-writes/ledger.jsonl' as const;
export const DEFAULT_CLINIC_EVIDENCE_ROOT = '/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/http-ack' as const;
export const DEFAULT_CLINIC_WINDOW_DAYS = 14;
export const DEFAULT_DT_MAX_READS = 16;
const CLINIC_TOOL = 'academy_clinic_paper';

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) : []) as Record<string, unknown>[];
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const KEY = /^[1-9][0-9]{0,15}$/;

export function seoulDate(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
}
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

// ---- attempt titles -------------------------------------------------------------------------------------

export type AttemptFamily = 'dt_zt' | 'book_section' | 'grand_unit' | 'unit_test' | 'workbook' | 'certification' | 'other';
export interface ParsedTitle {
  family: AttemptFamily;
  kind: string | null;
  book: string | null;
  sem: number | null;
  unit: number | null;
  section: number | null;
  variant: 'basic' | '발전' | '심화' | null;
}

const variantOf = (tag: string | undefined): ParsedTitle['variant'] => (tag === '발전' ? '발전' : tag === '심화' ? '심화' : 'basic');
const FAMILY_TAGS: Record<string, AttemptFamily> = {
  'DT/ZT': 'dt_zt',
  대단원총괄평가: 'grand_unit',
  '대단원 총괄평가': 'grand_unit',
  단원평가: 'unit_test',
  강아워크북평가: 'workbook',
  학력인증평가: 'certification',
};

/** Reads the family, book, unit, section and DT variant from an attempt title (`[kind] [book] u-s ...` or `[DT/ZT] [발전] m-u-s ...`). */
export function parseAttemptTitle(rawTitle: string): ParsedTitle {
  const title = rawTitle.trim();
  const none: ParsedTitle = { family: 'other', kind: null, book: null, sem: null, unit: null, section: null, variant: null };
  const dt = /^\[DT\/ZT\]\s*(?:\[(발전|기본|심화)\]\s*)?(\d+)-(\d+)-(\d+)/i.exec(title);
  if (dt) return { family: 'dt_zt', kind: 'DT/ZT', book: null, sem: Number(dt[2]), unit: Number(dt[3]), section: Number(dt[4]), variant: variantOf(dt[1]) };
  const tag = /^\[([^\]]+)\]\s*(.*)$/.exec(title);
  if (!tag) return none;
  const kind = tag[1]!.trim();
  const fixed = FAMILY_TAGS[kind];
  if (fixed) return { ...none, family: fixed, kind };
  const book = /^\[([^\]]+)\]\s*(\d+)-(\d+)(?![-\d])/.exec(tag[2]!.trim());
  if (book) return { ...none, family: 'book_section', kind, book: book[1]!.trim(), unit: Number(book[2]), section: Number(book[3]) };
  return { ...none, kind };
}

/** A DT/ZT paper header (`sub_title` `[발전] 1-6-4 ...` of an `examset_type` DT/ZT paper), or null for any other paper. */
export function parseDtHeader(header: Record<string, unknown>): { sem: number; unit: number; section: number; variant: 'basic' | '발전' | '심화' } | null {
  const kind = `${str(header.examset_type)} ${str(header.examset_title)}`;
  if (!/DT\s*\/\s*ZT/i.test(kind)) return null;
  const m = /^(?:\[(발전|기본|심화)\]\s*)?(\d+)-(\d+)-(\d+)/.exec(str(header.sub_title).trim());
  if (!m) return null;
  return { sem: Number(m[2]), unit: Number(m[3]), section: Number(m[4]), variant: variantOf(m[1]) as 'basic' | '발전' | '심화' };
}

// ---- S2/S3 sections and clinic candidates ----------------------------------------------------------------

export interface LessonSection {
  testingNo: string;
  paperNo: string | null;
  title: string;
  label: string;
  family: AttemptFamily;
  takenDate: string;
  score: number | null;
  itemCount: number | null;
  wrongOrdinals: number[];
  wrongPatNos: string[];
  predictedItems: number | null;
  itemsObserved: boolean;
  clinicked: { at: string; attemptId: string | null; source: 'ledger' | 'reprint' } | null;
}

export function sectionsFromAssessments(results: readonly Record<string, unknown>[], clinicked: ReadonlyMap<string, LessonSection['clinicked']>): LessonSection[] {
  const out: LessonSection[] = [];
  for (const r of results) {
    const testingNo = str(r.testing_no ?? r.testingNo);
    if (!KEY.test(testingNo)) continue;
    const title = stripStudentSuffix(str(r.paper_title ?? r.testingName));
    const items = arr(r.items);
    const wrong = items.filter((i) => i.result === 'X');
    const wrongOrdinals = items.length
      ? wrong.map((i) => Number(i.ordinal)).filter(Number.isInteger)
      : str(r.wrong_ordinals).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    const preview = items.length
      ? previewClinicCountFromAttempt(testingNo, items.map((i) => ({ result: str(i.result), patNo: str(i.patNo) || null, patName: str(i.patName) || null })))
      : null;
    const pats = [...new Set(wrong.map((i) => str(i.patNo)).filter(Boolean))];
    out.push({
      testingNo,
      paperNo: KEY.test(str(r.paper_no ?? r.paperNo)) ? str(r.paper_no ?? r.paperNo) : null,
      title,
      label: deriveSectionLabel({ testingName: title }),
      family: parseAttemptTitle(title).family,
      takenDate: str(r.taken_date ?? r.takenDate),
      score: typeof r.score === 'number' ? r.score : null,
      itemCount: typeof r.item_count === 'number' ? r.item_count : items.length || null,
      wrongOrdinals,
      wrongPatNos: pats,
      predictedItems: preview ? preview.expectedSimilarItems : null,
      itemsObserved: items.length > 0,
      clinicked: clinicked.get(testingNo) ?? null,
    });
  }
  // Newest first: taken date, then testing number.
  return out.sort((a, b) => (a.takenDate === b.takenDate ? Number(b.testingNo) - Number(a.testingNo) : a.takenDate < b.takenDate ? 1 : -1));
}

export interface ClinicSelection {
  candidates: LessonSection[];
  selected: LessonSection[];
  rule: string;
}

/**
 * Clinic candidates: attempts since `since` with at least one wrong item, newest first. Selected: the candidates not yet clinicked;
 * with `range` [min, max] whole sections are taken newest first while the total is under min, never past max (a section is never split).
 */
export function selectClinics(
  sections: readonly LessonSection[],
  since: string,
  range?: { min: number; max: number },
  opts?: { excludeDtClinics?: boolean },
): ClinicSelection {
  const candidates = sections.filter(
    (s) => s.takenDate >= since && s.wrongOrdinals.length > 0 && (!opts?.excludeDtClinics || s.family !== 'dt_zt'),
  );
  const open = candidates.filter((s) => !s.clinicked);
  let selected: LessonSection[];
  if (!range) selected = open;
  else {
    selected = [];
    let total = 0;
    for (const s of open) {
      if (total >= range.min) break;
      const n = s.predictedItems ?? s.wrongOrdinals.length;
      if (total + n > range.max) break;
      selected.push(s);
      total += n;
    }
  }
  return {
    candidates,
    selected,
    rule: `${CLINIC_MULTIPLY_X1_RULE} Candidates: attempts since ${since} with wrong items${opts?.excludeDtClinics ? ' (excluding DT/ZT)' : ''}, newest first; clinicked sections are listed but not selected${range ? `; whole sections newest first up to ${range.min}-${range.max} items` : ''}.`,
  };
}

/** Clinicked sections of a student: persisted clinic attempts of the gated-write ledger and saved clinic reprints (both read only). */
export function readClinicked(studentKey: string, ledgerPath: string | null, reprintRoot: string | null): Map<string, LessonSection['clinicked']> {
  const out = new Map<string, LessonSection['clinicked']>();
  if (ledgerPath && existsSync(ledgerPath)) {
    let text = '';
    try {
      text = readFileSync(ledgerPath, 'utf8');
    } catch {
      text = '';
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r: Record<string, unknown>;
      try {
        r = rec(JSON.parse(line));
      } catch {
        continue;
      }
      if (r.kind !== 'attempt' || r.tool !== CLINIC_TOOL || r.step !== 'reconciled' || r.state !== 'persisted' || r.studentKey !== studentKey) continue;
      const scope = str(r.scopeKey);
      if (!scope.startsWith('clinic:')) continue;
      const tno = scope.slice(7);
      const at = str(r.at);
      const prior = out.get(tno);
      if (!prior || prior.at < at) out.set(tno, { at, attemptId: str(r.attemptId) || null, source: 'ledger' });
    }
  }
  if (reprintRoot && existsSync(reprintRoot)) {
    let names: string[] = [];
    try {
      names = readdirSync(reprintRoot);
    } catch {
      names = [];
    }
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!CLINIC_ATTEMPT_ID_RE.test(id)) continue;
      try {
        const e = loadClinicReprintReadOnly(reprintRoot, id);
        if (e.kind !== 'clinic' || e.studentKey !== studentKey || !e.scopeKey.startsWith('clinic:')) continue;
        const tno = e.scopeKey.slice(7);
        if (!out.has(tno)) out.set(tno, { at: e.savedAt, attemptId: e.attemptId, source: 'reprint' });
      } catch {
        continue;
      }
    }
  }
  return out;
}

// ---- S7 DT/ZT papers not yet taken ------------------------------------------------------------------------

export interface DtTarget {
  section: number;
  variant: 'basic' | '발전';
}
export interface DtSearchPlan {
  status: 'planned' | 'no_anchor';
  sem: number | null;
  unit: number | null;
  targets: DtTarget[];
  taken: Array<{ section: number; variant: string; paperNo: string | null; testingNo: string }>;
  /** First paperNo of the forward read (after the newest taken DT paper of the unit, or of the unit before). */
  startPaperNo: number | null;
  /** The `[발전]` twin of a taken basic paper sits one or two paperNos after it. */
  twinProbes: number[];
}

/**
 * The DT/ZT papers the student still owes in the current unit: the unit of the newest book section attempt whose unit (or the
 * unit before) has DT/ZT history; targets are basic and `[발전]` of every section of that unit the book attempts or DT history
 * reach, minus the papers already taken. The search starts after the newest taken DT paper (never a scan from zero).
 */
export function planDtSearch(results: readonly Record<string, unknown>[]): DtSearchPlan {
  const parsed = results.map((r) => ({ r, t: parseAttemptTitle(stripStudentSuffix(str(r.paper_title ?? r.testingName))) }));
  const dts = parsed.filter((p) => p.t.family === 'dt_zt');
  const books = parsed
    .filter((p) => p.t.family === 'book_section' && p.t.unit !== null)
    .sort((a, b) => (str(a.r.taken_date) < str(b.r.taken_date) ? 1 : str(a.r.taken_date) > str(b.r.taken_date) ? -1 : Number(str(b.r.testing_no)) - Number(str(a.r.testing_no))));
  const empty: DtSearchPlan = { status: 'no_anchor', sem: null, unit: null, targets: [], taken: [], startPaperNo: null, twinProbes: [] };
  for (const b of books) {
    const unit = b.t.unit!;
    const same = dts.filter((d) => d.t.unit === unit);
    const prev = dts.filter((d) => d.t.unit === unit - 1);
    const anchorSet = same.length ? same : prev;
    if (!anchorSet.length) continue;
    // The series of the newest DT paper of that unit (or the unit before).
    const newest = [...anchorSet].sort((x, y) => Number(str(y.r.paper_no)) - Number(str(x.r.paper_no)))[0]!;
    const sem = newest.t.sem!;
    const book = b.t.book;
    const sections = new Set<number>();
    for (const x of books) if (x.t.book === book && x.t.unit === unit && x.t.section !== null) sections.add(x.t.section);
    for (const d of same) if (d.t.sem === sem && d.t.section !== null) sections.add(d.t.section);
    const takenRows = same.filter((d) => d.t.sem === sem).map((d) => ({ section: d.t.section!, variant: d.t.variant ?? 'basic', paperNo: KEY.test(str(d.r.paper_no)) ? str(d.r.paper_no) : null, testingNo: str(d.r.testing_no) }));
    const takenKey = new Set(takenRows.map((t) => `${t.section}:${t.variant}`));
    const targets: DtTarget[] = [];
    for (const s of [...sections].sort((x, y) => x - y)) {
      for (const v of ['basic', '발전'] as const) if (!takenKey.has(`${s}:${v}`)) targets.push({ section: s, variant: v });
    }
    const newestPaper = Number(str(newest.r.paper_no));
    const startPaperNo = Number.isSafeInteger(newestPaper) && newestPaper > 0 ? newestPaper + 1 : null;
    const twinProbes: number[] = [];
    for (const t of takenRows) {
      const p = Number(t.paperNo);
      if (t.variant === 'basic' && !takenKey.has(`${t.section}:발전`) && Number.isSafeInteger(p) && startPaperNo !== null && p + 2 < startPaperNo) twinProbes.push(p + 1, p + 2);
    }
    return { status: 'planned', sem, unit, targets, taken: takenRows, startPaperNo, twinProbes: [...new Set(twinProbes)].sort((x, y) => x - y) };
  }
  return empty;
}

export interface DtPaper {
  paperNo: string;
  paperCode: string | null;
  section: string;
  variant: 'basic' | '발전' | '심화';
  subTitle: string;
  examsetTitle: string;
  itemCount: number;
}
export interface DtDiscovery {
  status: DtSearchPlan['status'] | 'searched';
  sem: number | null;
  unit: number | null;
  papers: DtPaper[];
  notFound: string[];
  reads: number;
  readPaperNos: number[];
}

/** Reads paper headers (cache first) from the twin probes, then forward from the start paperNo, until every target is found, the next unit begins, or `maxReads` headers were read. */
export async function discoverDtPapers(
  search: DtSearchPlan,
  readHeader: (paperNo: number) => Promise<Record<string, unknown> | null>,
  maxReads = DEFAULT_DT_MAX_READS,
): Promise<DtDiscovery> {
  const out: DtDiscovery = { status: search.status, sem: search.sem, unit: search.unit, papers: [], notFound: [], reads: 0, readPaperNos: [] };
  if (search.status !== 'planned' || search.startPaperNo === null || search.targets.length === 0) {
    out.notFound = search.targets.map((t) => `${search.sem}-${search.unit}-${t.section} ${t.variant}`);
    return out;
  }
  out.status = 'searched';
  const want = new Map(search.targets.map((t) => [`${t.section}:${t.variant}`, t]));
  const visit = async (n: number): Promise<'stop' | 'go'> => {
    out.reads++;
    out.readPaperNos.push(n);
    const paper = await readHeader(n);
    if (!paper) return 'go';
    const header = rec(paper.header);
    const dt = parseDtHeader(header);
    if (!dt) return 'go';
    if (dt.sem !== search.sem || dt.unit > search.unit!) return 'stop';
    if (dt.unit !== search.unit) return 'go';
    const key = `${dt.section}:${dt.variant}`;
    if (want.has(key)) {
      want.delete(key);
      out.papers.push({
        paperNo: String(n),
        paperCode: str(paper.paperCode) || str(header.test_code) || null,
        section: `${dt.sem}-${dt.unit}-${dt.section}`,
        variant: dt.variant,
        subTitle: str(header.sub_title),
        examsetTitle: str(header.examset_title),
        itemCount: arr(paper.examList).length,
      });
    }
    return want.size === 0 ? 'stop' : 'go';
  };
  for (const n of search.twinProbes) {
    if (out.reads >= maxReads || want.size === 0) break;
    await visit(n);
  }
  for (let n = search.startPaperNo; out.reads < maxReads && want.size > 0; n++) {
    if ((await visit(n)) === 'stop') break;
  }
  out.notFound = [...want.values()].map((t) => `${search.sem}-${search.unit}-${t.section} ${t.variant}`);
  out.papers.sort((a, b) => Number(a.paperNo) - Number(b.paperNo));
  return out;
}

// ---- gates --------------------------------------------------------------------------------------------

export interface ClinicGateChange {
  kind: 'clinic';
  studentKey: string;
  testingNo: string;
  clinicMode: ClinicMode;
  createSimilar?: boolean;
  similarCount?: number;
  createAdvance?: boolean;
  advanceCount?: number;
  patList?: CustomPattern[];
}

export interface ClinicGateEntry {
  testingNo: string;
  paperNo: string | null;
  label: string;
  takenDate: string;
  wrongOrdinals: number[];
  predictedItems: number | null;
  change: ClinicGateChange;
}

/** G1 approval hash; the plan's createdAt makes every plan its own single-use approval (and fixes the "saved after the plan" line). */
export function g1Sha256(studentKey: string, date: string, clinics: readonly ClinicGateEntry[], createdAt: string): string {
  return sha256Hex(stableJson({ gate: 'G1', schema: LESSON_PLAN_SCHEMA, studentKey, date, createdAt, changes: clinics.map((c) => c.change) }));
}
export interface PrintGateDoc {
  role: 'clinic_merged' | 'dt_original';
  variant: 'student' | 'answer';
  sources?: string[];
  paperNo?: string;
  paperCode?: string | null;
  printCase?: PaperPrintCase;
  label: string;
}
export function g2Sha256(studentKey: string, date: string, docs: readonly PrintGateDoc[], options: Record<string, unknown>): string {
  return sha256Hex(stableJson({ gate: 'G2', schema: LESSON_PLAN_SCHEMA, studentKey, date, docs, options }));
}

export interface LessonPlan {
  schema: typeof LESSON_PLAN_SCHEMA;
  createdAt: string;
  date: string;
  student: { studentKey: string };
  s0: Record<string, unknown>;
  s1: Record<string, unknown>;
  s2: { sections: LessonSection[] };
  s3: { candidates: string[]; selected: string[]; rule: string; since: string; predictedTotal: number };
  s7: DtDiscovery;
  gates: {
    G1: { kind: 'clinic_save'; clinics: ClinicGateEntry[]; planSha256: string; expiresAt: string; approve: string };
    G2: { kind: 'print_list'; docs: PrintGateDoc[]; options: typeof DEFAULT_PRINT_OPTIONS; planSha256: string; note: string };
    /** The DailyRecord gate after G2 (specs/edu-ops/dailyrecord-g3.md): its own draft and approval, never chained to G1 or G2. */
    G3?: { kind: 'dailyrecord'; draft: string; note: string };
  };
  lmsCalls: number;
  unavailable?: string[];
}

export interface LessonPlanParts {
  date: string;
  nowMs: number;
  studentKey: string;
  previousLesson: Record<string, unknown> | null;
  todayRecords: Record<string, unknown>[];
  prestudyWaiting: Record<string, unknown>[];
  sections: LessonSection[];
  since: string;
  range?: { min: number; max: number };
  clinicMode?: 'multiply' | 'divide';
  clinicCount?: number;
  excludeDtClinics?: boolean;
  dt: DtDiscovery;
  lmsCalls: number;
  /** Reads the cache could not answer in an offline (--cache-only) plan. */
  unavailable?: string[];
}

/** Gate G3 of the plan: the DailyRecord draft command that follows G2. It is a pointer, not a change set: G3 is approved on its own draft. */
export function g3Gate(studentKey: string, date: string): { kind: 'dailyrecord'; draft: string; note: string } {
  return {
    kind: 'dailyrecord',
    draft: `edu-ops dailyrecord draft ${studentKey} --date ${date} --teacher-notes <notes file> --out <draft file>`,
    note: 'After G2: collect the teacher\'s words into the notes file, draft (0 writes), show the diff, then dailyrecord apply --approve <its planSha256>; G4 (alimtalk plan) follows. No gate runs another gate\'s writes.',
  };
}

/** Pure: builds the plan and its two gate hashes from what the reads found. */
export function buildLessonPlan(p: LessonPlanParts): LessonPlan {
  const mode: 'multiply' | 'divide' = p.clinicMode ?? 'multiply';
  const count = p.clinicCount ?? (mode === 'divide' ? 10 : 1);
  if (mode === 'multiply' && (!Number.isSafeInteger(count) || count < 1 || count > 20)) {
    refuse('invalid_input', 'clinic_count_invalid', ['--clinic-count'], 'For --clinic-mode multiply, --clinic-count must be an integer 1..20.');
  }
  if (mode === 'divide' && (!Number.isSafeInteger(count) || count < 1 || count > 100)) {
    refuse('invalid_input', 'clinic_count_invalid', ['--clinic-count'], 'For --clinic-mode divide, --clinic-count must be an integer 1..100.');
  }
  const adjustedSections =
    mode === 'multiply' && count === 1
      ? p.sections
      : p.sections.map((s) => ({
          ...s,
          predictedItems:
            mode === 'divide'
              ? s.wrongOrdinals.length > 0
                ? count
                : 0
              : s.predictedItems !== null
                ? s.predictedItems * count
                : null,
        }));
  const sel = selectClinics(adjustedSections, p.since, p.range, { excludeDtClinics: p.excludeDtClinics });
  const clinics: ClinicGateEntry[] = sel.selected.map((s) => ({
    testingNo: s.testingNo,
    paperNo: s.paperNo,
    label: s.label,
    takenDate: s.takenDate,
    wrongOrdinals: s.wrongOrdinals,
    predictedItems: s.predictedItems,
    change: { kind: 'clinic', studentKey: p.studentKey, testingNo: s.testingNo, clinicMode: mode, createSimilar: true, similarCount: count },
  }));
  const createdAt = new Date(p.nowMs).toISOString();
  const g1 = g1Sha256(p.studentKey, p.date, clinics, createdAt);
  const docs: PrintGateDoc[] = [];
  if (clinics.length) {
    const sources = clinics.map((c) => c.testingNo);
    const label = clinics.map((c) => c.label).join(', ');
    docs.push({ role: 'clinic_merged', variant: 'student', sources, label }, { role: 'clinic_merged', variant: 'answer', sources, label });
  }
  for (const d of p.dt.papers) {
    const label = `DT/ZT ${d.variant === 'basic' ? '' : `${d.variant} `}${d.section}`;
    docs.push({ role: 'dt_original', variant: 'student', paperNo: d.paperNo, paperCode: d.paperCode, printCase: 'student_paper', label });
    docs.push({ role: 'dt_original', variant: 'answer', paperNo: d.paperNo, paperCode: d.paperCode, printCase: 'answer_paper', label });
  }
  const options = { ...DEFAULT_PRINT_OPTIONS };
  return {
    schema: LESSON_PLAN_SCHEMA,
    createdAt,
    date: p.date,
    student: { studentKey: p.studentKey },
    s0: { previousLesson: p.previousLesson, today: p.todayRecords },
    s1: { waiting: p.prestudyWaiting, waitingCount: p.prestudyWaiting.length, meaning: 'waiting = uploaded, teacher score not entered yet (검사 대기)' },
    s2: { sections: p.sections },
    s3: {
      candidates: sel.candidates.map((c) => c.testingNo),
      selected: sel.selected.map((c) => c.testingNo),
      rule: sel.rule,
      since: p.since,
      predictedTotal: sel.selected.reduce((s, c) => s + (c.predictedItems ?? 0), 0),
    },
    s7: p.dt,
    gates: {
      G1: {
        kind: 'clinic_save',
        clinics,
        planSha256: g1,
        expiresAt: new Date(p.nowMs + LESSON_G1_TTL_MS).toISOString(),
        approve: `edu-ops lesson apply --plan <this file> --gate G1 --approve ${g1}`,
      },
      G2: {
        kind: 'print_list',
        docs,
        options,
        planSha256: g2Sha256(p.studentKey, p.date, docs, options),
        note: 'G2 names what lesson apply renders; the print approval binds the rendered bytes: edu-ops print plan --file <pdf>... then print apply --approve <its planSha256>.',
      },
      G3: g3Gate(p.studentKey, p.date),
    },
    lmsCalls: p.lmsCalls,
    ...(p.unavailable && p.unavailable.length ? { unavailable: p.unavailable } : {}),
  };
}

// ---- reads (plan) --------------------------------------------------------------------------------------

const lessonFields = (row: Record<string, unknown>): Record<string, string> => {
  const f: Record<string, string> = {};
  for (const x of arr(row.fields)) f[str(x.field)] = str(x.value);
  return f;
};

export interface LessonPlanInput {
  studentKey?: string;
  studentName?: string;
  date?: string;
  since?: string;
  range?: { min: number; max: number };
  clinicMode?: 'multiply' | 'divide';
  clinicCount?: number;
  excludeDtClinics?: boolean;
  dtMaxReads?: number;
  ledgerPath?: string | null;
  reprintRoot?: string | null;
}

/** The reads of the plan; tests pass synthetic ones. */
export interface LessonReaders {
  readAssessments: typeof readAssessments;
  readDailyRecord: typeof readDailyRecord;
  readPrestudy: typeof readPrestudy;
  readPaper: typeof readPaper;
}
const DEFAULT_READERS: LessonReaders = { readAssessments, readDailyRecord, readPrestudy, readPaper };

export async function runLessonPlan(rt: ReaderRuntime, input: LessonPlanInput, readers: LessonReaders = DEFAULT_READERS): Promise<LessonPlan> {
  const nowMs = rt.cache.nowMs();
  const date = input.date ?? seoulDate(nowMs);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) refuse('invalid_input', 'date_invalid', ['--date'], 'Use --date YYYY-MM-DD.');
  let lmsCalls = 0;
  // S2: every attempt of the window with its items (attempt-items code: one canonical item shape across families).
  const assess = await readers.readAssessments(rt, { studentKey: input.studentKey, studentName: input.studentName, endDate: date, includeItems: true });
  lmsCalls += assess.cache.lmsCalls;
  const student = rec(assess.data.student);
  const studentKey = str(student.studentKey);
  if (!KEY.test(studentKey)) refuse('no_data', 'student_not_found', ['assessments'], 'The student could not be resolved.');
  const results = arr(assess.data.results);

  // S0: the previous lesson (Tier 1 rows first; else one DailyRecord read of the 13 days before) and today's rows.
  let previousLesson: Record<string, unknown> | null = null;
  const hasContent = (f: { progress?: string; homework?: string; lesson_memo?: string; lessonMemo?: string }) =>
    Boolean((f.progress ?? '').trim() || (f.homework ?? '').trim() || (f.lesson_memo ?? f.lessonMemo ?? '').trim());
  const cachedRows = rt.cache.queryLessonRecordsBefore(studentKey, date).filter((r) => hasContent(r));
  const pastDates = Array.from({ length: 13 }, (_, i) => addDays(date, -(13 - i)));
  const drDates = cachedRows.length ? [date] : [...pastDates, date];
  // An offline plan (--cache-only) says which reads the cache could not answer instead of failing.
  const unavailable: string[] = [];
  const offline = async <T>(name: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (error) {
      const code = error instanceof EduOpsError ? error.reasonCode : '';
      if (rt.cacheOnly && (code === 'cache_miss' || code === 'cache_stale_or_missing')) {
        unavailable.push(`${name}:${code}`);
        return null;
      }
      throw error;
    }
  };
  const dr = await offline('dailyrecord', () => readers.readDailyRecord(rt, { studentKey, dates: drDates }));
  lmsCalls += dr?.cache.lmsCalls ?? 0;
  const records = arr(dr?.data.records);
  if (cachedRows.length) {
    const r = cachedRows[0]!;
    previousLesson = { date: r.lesson_date, recordKey: r.record_key, courseKey: r.course_id, homework: r.homework, progress: r.progress, lessonMemo: r.lesson_memo, source: 'cache_tier1' };
  } else {
    const past = records.filter((r) => r.recordStatus === 'observed' && str(r.lessonDate) < date).map((r) => ({ r, f: lessonFields(r) })).filter((x) => hasContent(x.f));
    const last = past.sort((a, b) => (str(a.r.lessonDate) < str(b.r.lessonDate) ? 1 : -1))[0];
    if (last) previousLesson = { date: str(last.r.lessonDate), recordKey: last.r.recordKey ?? null, courseKey: last.r.courseKey ?? null, homework: last.f.homework ?? '', progress: last.f.progress ?? '', lessonMemo: last.f.lessonMemo ?? '', source: 'dailyrecord_get' };
  }
  const todayRecords = records
    .filter((r) => str(r.lessonDate) === date)
    .map((r) => ({ recordStatus: r.recordStatus, recordKey: r.recordKey ?? null, courseKey: r.courseKey ?? null, reportState: r.reportState ?? null, empty: !hasContent(lessonFields(r)) }));

  // S1: prestudy uploads waiting for the teacher's score.
  const pre = await offline('prestudy', () => readers.readPrestudy(rt, { studentKey }));
  lmsCalls += pre?.cache.lmsCalls ?? 0;
  const waiting = arr(pre?.data.waiting).map((w) => ({ prestudyKey: str(w.prestudyKey), unit: str(w.sunitName), createdAt: str(w.createDatetime) }));

  // S3: sections already clinicked (ledger + reprint cache), candidates newest first.
  const clinicked = readClinicked(
    studentKey,
    input.ledgerPath === undefined ? DEFAULT_GATED_LEDGER_PATH : input.ledgerPath,
    input.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : input.reprintRoot,
  );
  const sections = sectionsFromAssessments(results, clinicked);

  // S7: DT/ZT papers not yet taken, headers cache first; an absent paperNo is remembered (Tier 0) so it is never read twice.
  const search = planDtSearch(results);
  const readHeader = async (n: number): Promise<Record<string, unknown> | null> => {
    const absentKey = `lesson:paper-absent:${n}`;
    if (rt.cache.getEnvelope(absentKey)) return null;
    try {
      const res = await readers.readPaper(rt, { paperNo: String(n), printCase: 'student_paper' });
      lmsCalls += res.cache.lmsCalls;
      return res.data;
    } catch (error) {
      const code = error instanceof EduOpsError ? error.reasonCode : '';
      if (code === 'paper_not_found') {
        rt.cache.putEnvelope({ cacheKey: absentKey, tier: 'tier0_immutable', entityKind: 'paper_absent', scopeKey: `paper_${n}`, payload: { paperNo: String(n) } });
        return null;
      }
      if (code === 'cache_miss') return null;
      throw error;
    }
  };
  const dt = await discoverDtPapers(search, readHeader, input.dtMaxReads ?? DEFAULT_DT_MAX_READS);

  return buildLessonPlan({
    date,
    nowMs,
    studentKey,
    previousLesson,
    todayRecords,
    prestudyWaiting: waiting,
    sections,
    since: input.since ?? addDays(date, -DEFAULT_CLINIC_WINDOW_DAYS),
    range: input.range,
    excludeDtClinics: input.excludeDtClinics,
    clinicMode: input.clinicMode,
    clinicCount: input.clinicCount,
    dt,
    lmsCalls,
    unavailable,
  });
}

// ---- files ----------------------------------------------------------------------------------------------

/** Writes a new file (exclusive create, no symlink, 0600) and syncs it; an existing path refuses `output_exists`. */
export function writeNewFile(path: string, text: string): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') refuse('invalid_input', 'output_exists', [path], 'Refused to overwrite an existing file; pass a new path.');
    return refuse('invalid_input', 'output_path_invalid', [path], 'Cannot create the output file.');
  }
  try {
    const body = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < body.length) off += writeSync(fd, body, off, body.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function loadLessonPlan(path: string): LessonPlan {
  let plan: LessonPlan;
  try {
    plan = JSON.parse(readFileSync(path, 'utf8')) as LessonPlan;
  } catch {
    return refuse('invalid_input', 'lesson_plan_invalid', [path], 'The plan file cannot be read as JSON.');
  }
  if (plan?.schema !== LESSON_PLAN_SCHEMA || !plan.gates?.G1 || !Array.isArray(plan.gates.G1.clinics) || !KEY.test(str(plan.student?.studentKey))) {
    refuse('invalid_input', 'lesson_plan_invalid', [path], 'Not an edu-ops lesson plan.');
  }
  return plan;
}

/** Verifies the G1 approval and answers the clinics to save (`--only` takes a subset of the approved list, never more). */
export function approvedClinics(plan: LessonPlan, gate: string, approve: string, only: readonly string[] | undefined, nowMs: number): ClinicGateEntry[] {
  if (gate !== 'G1') refuse('invalid_input', 'lesson_gate_invalid', ['--gate'], 'lesson apply runs gate G1 (clinic saves); G2 is approved with edu-ops print plan/apply.');
  if (!/^[a-f0-9]{64}$/.test(approve)) refuse('invalid_input', 'user_approval_required', ['--approve'], 'Pass --approve <G1 planSha256> as the teacher approved it.');
  const g1 = g1Sha256(plan.student.studentKey, plan.date, plan.gates.G1.clinics, plan.createdAt);
  if (g1 !== plan.gates.G1.planSha256 || approve !== g1) refuse('invalid_input', 'approval_plan_mismatch', ['--approve', '--plan'], 'The approved sha does not match the plan G1; plan again and ask again.');
  if (nowMs > Date.parse(plan.gates.G1.expiresAt)) refuse('invalid_input', 'approval_expired', ['--plan'], 'The G1 approval is older than 60 minutes; plan again and ask again.');
  for (const c of plan.gates.G1.clinics) {
    if (c.change.kind !== 'clinic' || c.change.studentKey !== plan.student.studentKey || c.change.testingNo !== c.testingNo) {
      refuse('invalid_input', 'lesson_plan_invalid', ['G1'], 'A G1 change does not match the student or testingNo of its section.');
    }
    try {
      clinicWireObjects({
        clinicMode: c.change.clinicMode,
        createSimilar: c.change.createSimilar,
        similarCount: c.change.similarCount,
        createAdvance: c.change.createAdvance,
        advanceCount: c.change.advanceCount,
        patList: c.change.patList,
      });
    } catch {
      refuse('invalid_input', 'lesson_plan_invalid', ['G1'], 'A G1 clinic change has an invalid mode, count, or pattern list.');
    }
  }
  if (!only) return plan.gates.G1.clinics;
  const pick = new Set(only);
  for (const t of pick) if (!plan.gates.G1.clinics.some((c) => c.testingNo === t)) refuse('invalid_input', 'lesson_only_not_approved', ['--only', t], 'Every --only testingNo must be in the approved G1 list.');
  return plan.gates.G1.clinics.filter((c) => pick.has(c.testingNo));
}

// ---- apply: LMS part (clinic saves, DT print sources) ---------------------------------------------------

export interface ClinicOutcome {
  testingNo: string;
  label: string;
  status: 'saved' | 'already_saved' | 'refused' | 'unverified' | 'skipped';
  reasonCode?: string;
  attemptId?: string | null;
  confirmedItems?: number | null;
  predictedItems: number | null;
}
export interface DtSource {
  paperNo: string;
  paperCode: string | null;
  label: string;
  printCase: PaperPrintCase;
  record: Record<string, unknown>;
}
export interface LessonStage {
  schema: typeof LESSON_STAGE_SCHEMA;
  planG1: string;
  studentKey: string;
  date: string;
  clinics: ClinicOutcome[];
  dtSources: DtSource[];
  dtErrors: Array<{ paperNo: string; printCase: PaperPrintCase; reasonCode: string }>;
  uncertain: boolean;
  lmsWrites: number;
  lmsReads: number;
  /** The single-use G1 approval: consumed by this run, or a replay of the run that consumed it (0 LMS requests). */
  approval?: { planSha256: string; consumedAt: string; replay: boolean; firstRunLmsWrites?: number };
}

export interface ClinicServiceOptions {
  ledgerPath?: string | null;
  reprintRoot?: string | null;
  evidenceRoot?: string | null;
  /** Tests only: a synthetic clinic port in place of the LMS client. */
  backend?: ClinicPaperBackend;
  now?: () => number;
  /** Where consumed G1 approvals are recorded (`<store>/edu-ops-lesson/approvals`); null keeps no record (unit tests only). */
  approvalsDir?: string | null;
}

// ---- single-use G1 approval ---------------------------------------------------------------------------

export const LESSON_APPROVAL_SCHEMA = 'edu-ops.lesson-approval/1' as const;
interface ApprovalRecord {
  schema: typeof LESSON_APPROVAL_SCHEMA;
  planSha256: string;
  studentKey: string;
  date: string;
  consumedAt: string;
  status: 'started' | 'done' | 'failed';
  only: string[];
  stage?: LessonStage;
  error?: string;
}
export const lessonApprovalsDir = (storeDir: string): string => join(storeDir, 'edu-ops-lesson', 'approvals');

function writeApprovalRecord(path: string, record: ApprovalRecord): void {
  const tmp = `${path}.${process.pid}-${Math.random().toString(16).slice(2, 10)}.tmp`;
  writeNewFile(tmp, JSON.stringify(record) + '\n');
  renameSync(tmp, path);
}

/** Claims the approval (O_EXCL, durable before any LMS request) or answers the record of the run that already consumed it. */
function claimApproval(dir: string, plan: LessonPlan, clinics: readonly ClinicGateEntry[], nowIso: string): { path: string; prior: ApprovalRecord | null } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${plan.gates.G1.planSha256}.json`);
  const record = baseRecord(plan, clinics, nowIso);
  try {
    writeNewFile(path, JSON.stringify(record) + '\n');
    return { path, prior: null };
  } catch (error) {
    if (!(error instanceof EduOpsError && error.reasonCode === 'output_exists')) throw error;
  }
  let prior: ApprovalRecord | null = null;
  try {
    prior = JSON.parse(readFileSync(path, 'utf8')) as ApprovalRecord;
  } catch {
    prior = null;
  }
  return { path, prior: prior ?? ({ ...record, status: 'started', consumedAt: '' } as ApprovalRecord) };
}

/** Runs `fn` with the repo's gated clinic write service on one fresh write-mode LMS session (the account lock is the worker's). */
async function withClinicService<T>(rt: ReaderRuntime, opts: ClinicServiceOptions, fn: (svc: ClinicPaperService) => Promise<T>): Promise<T> {
  const ledgerPath = opts.ledgerPath === undefined ? DEFAULT_GATED_LEDGER_PATH : opts.ledgerPath;
  const options = {
    reprintRoot: opts.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : opts.reprintRoot,
    evidenceRoot: opts.evidenceRoot === undefined ? DEFAULT_CLINIC_EVIDENCE_ROOT : opts.evidenceRoot,
    ...(opts.now ? { now: opts.now } : {}),
  };
  if (opts.backend) return fn(new ClinicPaperService(opts.backend, ledgerPath, options));
  return runInRequestMode('write', () =>
    executeWithOwnerSession({
      mode: 'write',
      principal: rt.principal,
      credential: rt.credential,
      transport: rt.transport ?? fetch,
      sessionCache: null,
      noSessionCache: true,
      run: async (client) => {
        if (!client.exportSessionCookie()) throw new GatedWriteRefusal('authentication_required');
        const backend: ClinicPaperBackend = {
          readClinicWirePage: (path) => client.readClinicWirePage(path),
          postTestpageSelectEx: (fields, onRaw) => (onRaw ? client.postTestpageSelectEx(fields, onRaw) : client.postTestpageSelectEx(fields)),
        };
        return fn(new ClinicPaperService(backend, ledgerPath, options));
      },
    }),
  );
}

export const reprintSimilarCount = (reprintRoot: string | null, attemptId: string | null): number | null => {
  if (!reprintRoot || !attemptId) return null;
  try {
    const e = loadClinicReprintReadOnly(reprintRoot, attemptId);
    return e.printList.filter((p) => p.paper_type === 'similar' || p.paper_type === 'advance').reduce((s, p) => s + (Array.isArray(p.exam_list) ? p.exam_list.length : 0), 0);
  } catch {
    return null;
  }
};

/**
 * The LMS part of G1: per approved clinic, a fresh review (read-only, token in the ledger), a check that the reviewed change is
 * exactly the approved change (its mode and counts are bound in the G1 hash), then the save (userApproved true, printPdf false) and its read-only readback. The
 * confirmed item count is read back from the saved reprint entry. An unverified save stops every later save. Then the DT/ZT
 * print sources (student_paper and answer_paper of each planned paper; Tier 0 cache first).
 */
export async function applyLessonLms(rt: ReaderRuntime, plan: LessonPlan, clinics: readonly ClinicGateEntry[], opts: ClinicServiceOptions = {}): Promise<LessonStage> {
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  // A G1 approval is single-use: claimed durably before any LMS request; a second apply of the same sha answers the
  // outcome the first run recorded, with no LMS request at all.
  let claim: { path: string; prior: ApprovalRecord | null } | null = null;
  if (opts.approvalsDir) {
    claim = claimApproval(opts.approvalsDir, plan, clinics, nowIso);
    const prior = claim.prior;
    if (prior) {
      if (prior.status === 'done' && prior.stage && prior.stage.planG1 === plan.gates.G1.planSha256) {
        return {
          ...prior.stage,
          lmsWrites: 0,
          lmsReads: 0,
          approval: { planSha256: plan.gates.G1.planSha256, consumedAt: prior.consumedAt, replay: true, firstRunLmsWrites: prior.stage.lmsWrites },
        };
      }
      return refuse(
        'invalid_input',
        'approval_already_used',
        ['--approve', claim.path, `status:${prior.status}`],
        'This G1 approval was already used by a run that did not finish; nothing was sent now. Plan again (the plan lists what the ledger shows saved) and ask again.',
      );
    }
  }
  const stage: LessonStage = {
    schema: LESSON_STAGE_SCHEMA,
    planG1: plan.gates.G1.planSha256,
    studentKey: plan.student.studentKey,
    date: plan.date,
    clinics: [],
    dtSources: [],
    dtErrors: [],
    uncertain: false,
    lmsWrites: 0,
    lmsReads: 0,
    ...(claim ? { approval: { planSha256: plan.gates.G1.planSha256, consumedAt: nowIso, replay: false } } : {}),
  };
  const reprintRoot = opts.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : opts.reprintRoot;
  const ledgerPath = opts.ledgerPath === undefined ? DEFAULT_GATED_LEDGER_PATH : opts.ledgerPath;
  const planCreatedMs = Date.parse(plan.createdAt);
  // A clinic of this scope (clinic:<testingNo>) the ledger shows reconciled persisted, or the reprint cache holds, for this
  // student since the plan was made (another plan of the same sections, or a run whose approval record is gone). The
  // service's own review only sees attempts still open, so this is read before every review and save (both read only).
  const savedAfterPlan = (c: ClinicGateEntry) => {
    const prior = readClinicked(plan.student.studentKey, ledgerPath, reprintRoot).get(c.testingNo);
    return prior && (!Number.isFinite(planCreatedMs) || !(Date.parse(prior.at) < planCreatedMs)) ? prior : null;
  };
  const alreadySaved = (c: ClinicGateEntry, prior: NonNullable<LessonSection['clinicked']>): ClinicOutcome => ({
    testingNo: c.testingNo,
    label: c.label,
    predictedItems: c.predictedItems,
    status: 'already_saved',
    reasonCode: `clinic_saved_after_plan_${prior.source}`,
    attemptId: prior.attemptId,
    confirmedItems: reprintSimilarCount(reprintRoot, prior.attemptId),
  });
  let dispatched = false;
  try {
    // Every section already saved: no LMS session at all.
    if (clinics.length && clinics.every((c) => savedAfterPlan(c))) {
      for (const c of clinics) stage.clinics.push(alreadySaved(c, savedAfterPlan(c)!));
    } else if (clinics.length) {
      await withClinicService(rt, opts, async (svc) => {
        for (const c of clinics) {
          const base = { testingNo: c.testingNo, label: c.label, predictedItems: c.predictedItems };
          if (stage.uncertain) {
            stage.clinics.push({ ...base, status: 'skipped', reasonCode: 'earlier_save_unverified' });
            continue;
          }
          const prior = savedAfterPlan(c);
          if (prior) {
            stage.clinics.push(alreadySaved(c, prior));
            continue;
          }
          const review = rec(await svc.review({ ...c.change }));
          if (review.status === 'persisted') {
            stage.clinics.push({ ...base, status: 'already_saved', attemptId: str(review.attemptId) || null, confirmedItems: reprintSimilarCount(reprintRoot, str(review.attemptId) || null) });
            continue;
          }
          if (review.status !== 'reviewed') {
            stage.clinics.push({ ...base, status: 'refused', reasonCode: str(review.reasonCode ?? review.code) || 'clinic_review_refused' });
            continue;
          }
          const expected = {
            kind: 'clinic',
            studentKey: c.change.studentKey,
            testingNo: c.change.testingNo,
            ...clinicWireObjects({
              clinicMode: c.change.clinicMode,
              createSimilar: c.change.createSimilar,
              similarCount: c.change.similarCount,
              createAdvance: c.change.createAdvance,
              advanceCount: c.change.advanceCount,
              patList: c.change.patList,
            }),
          };
          if (stableJson(review.change) !== stableJson(expected)) {
            stage.clinics.push({ ...base, status: 'refused', reasonCode: 'reviewed_change_differs_from_approved' });
            continue;
          }
          let saved: Record<string, unknown>;
          dispatched = true;
          try {
            saved = rec(await svc.save({ reviewToken: review.reviewToken, userApproved: true, change: review.change, printPdf: false }));
          } catch {
            // The write may have left: the effect is unknown; the ledger keeps the attempt open (reconcile by review).
            stage.uncertain = true;
            stage.clinics.push({ ...base, status: 'unverified', reasonCode: 'clinic_save_effect_unknown' });
            continue;
          }
          if (saved.status === 'saved') {
            stage.lmsWrites++;
            const attemptId = str(saved.attemptId) || null;
            stage.clinics.push({ ...base, status: 'saved', attemptId, confirmedItems: reprintSimilarCount(reprintRoot, attemptId) });
          } else if (saved.status === 'unverified') {
            stage.uncertain = true;
            stage.clinics.push({ ...base, status: 'unverified', reasonCode: str(saved.reasonCode) || 'clinic_response_unverified', attemptId: str(saved.attemptId) || null });
          } else {
            stage.clinics.push({ ...base, status: 'refused', reasonCode: str(saved.reasonCode ?? saved.code) || 'clinic_save_refused' });
          }
        }
      });
    }
    // After an unverified save nothing more is read or rendered; a failed paper read never hides the saves above.
    for (const d of stage.uncertain ? [] : (plan.s7.papers ?? [])) {
      for (const printCase of ['student_paper', 'answer_paper'] as const) {
        let res: Awaited<ReturnType<typeof readPaper>>;
        try {
          res = await readPaper(rt, { paperNo: d.paperNo, printCase });
        } catch (error) {
          stage.dtErrors.push({ paperNo: d.paperNo, printCase, reasonCode: error instanceof EduOpsError ? error.reasonCode : error instanceof Error ? error.message : 'paper_read_failed' });
          continue;
        }
        stage.lmsReads += res.cache.lmsCalls;
        stage.dtSources.push({ paperNo: d.paperNo, paperCode: d.paperCode, label: `DT/ZT ${d.variant === 'basic' ? '' : `${d.variant} `}${d.section}`, printCase, record: res.data });
      }
    }
  } catch (error) {
    if (claim) {
      if (!dispatched) {
        // No save left this run: the approval stays usable (a login or lock failure is retried with the same sha).
        try {
          unlinkSync(claim.path);
        } catch {
          // already gone
        }
      } else {
        writeApprovalRecord(claim.path, { ...baseRecord(plan, clinics, nowIso), status: 'failed', stage, error: error instanceof EduOpsError ? error.reasonCode : 'exception' });
      }
    }
    throw error;
  }
  if (claim) writeApprovalRecord(claim.path, { ...baseRecord(plan, clinics, nowIso), status: 'done', stage });
  return stage;
}

const baseRecord = (plan: LessonPlan, clinics: readonly ClinicGateEntry[], nowIso: string): ApprovalRecord => ({
  schema: LESSON_APPROVAL_SCHEMA,
  planSha256: plan.gates.G1.planSha256,
  studentKey: plan.student.studentKey,
  date: plan.date,
  consumedAt: nowIso,
  status: 'started',
  only: clinics.map((c) => c.testingNo),
});

// ---- apply: render part (PC, no LMS) ------------------------------------------------------------------

export interface LessonOutput {
  role: 'clinic_merged' | 'dt_original';
  variant: 'student' | 'answer';
  path: string;
  sha256?: unknown;
  pages?: unknown;
  bytes?: unknown;
  label: string;
  paperNo?: string;
}

export interface RenderOptions {
  outDir: string;
  env?: NodeJS.ProcessEnv;
  pdfDeps?: PdfCliDeps;
  routerFlags?: Record<string, string | boolean>;
  reprintRoot?: string | null;
  dispose?: string;
  allowHostPrincipalDefault?: boolean;
}

/**
 * Renders what the LMS part produced: one merged clinic paper (section labels; student + answer) from the saved clinic reprints in
 * G1 order, and every DT/ZT paper per paper as its original student_paper and answer_paper print item (never merged).
 */
export async function renderLessonOutputs(stage: LessonStage, opts: RenderOptions): Promise<LessonOutput[]> {
  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const outputs: LessonOutput[] = [];
  const env = opts.env ?? process.env;
  const saved = stage.clinics.filter((c) => c.status === 'saved' || c.status === 'already_saved');
  if (saved.length) {
    const specs = saved.map((c) => ({ kind: 'clinic_scope' as const, value: c.testingNo }));
    const student = join(outDir, `clinic-${stage.date}-student.pdf`);
    const answer = join(outDir, `clinic-${stage.date}-answer.pdf`);
    const res = await runPdfMerge(
      specs,
      {
        variant: 'both',
        output: student,
        'answer-output': answer,
        'student-key': stage.studentKey,
        dispose: opts.dispose ?? 'd4',
        ...(opts.reprintRoot ? { 'reprint-dir': opts.reprintRoot } : {}),
        ...(opts.routerFlags ?? {}),
      },
      { ...(opts.env !== undefined ? { env: opts.env } : {}), pdfDeps: opts.pdfDeps, allowHostPrincipalDefault: opts.allowHostPrincipalDefault ?? true },
    );
    const label = saved.map((c) => c.label).join(', ');
    for (const p of arr(res.pdfs)) {
      outputs.push({ role: 'clinic_merged', variant: p.role === 'answer' ? 'answer' : 'student', path: str(p.outputPath), sha256: p.sha256, pages: p.pages, bytes: p.bytes, label });
    }
  }
  if (stage.dtSources.length) {
    const principal = loadPrincipalFromEnv(env);
    const schoolKey = principal?.collegeKey;
    const teacherKey = principal?.teacherKey;
    if (!schoolKey || !teacherKey) refuse('invalid_input', 'invalid_arguments', ['school-key', 'teacher-key'], 'Configure EDU_OPS_COLLEGE_KEY / EDU_OPS_TEACHER_KEY (or the owner identity) for paper rendering.');
    for (const d of stage.dtSources) {
      const header = rec(d.record.header);
      const isAnswer = d.printCase === 'answer_paper';
      const normalizedHeader: Record<string, unknown> = {
        ...header,
        add_answer: header.add_answer ?? (isAnswer ? 1 : 0),
        add_explain: header.add_explain ?? (isAnswer ? 1 : 0),
        add_code: header.add_code ?? 1,
        add_difficulty: header.add_difficulty ?? 1,
        add_pat: header.add_pat ?? 1,
        exam_dispose_type: header.exam_dispose_type ?? (isAnswer ? 'line' : 'd4'),
        exam_spacer: header.exam_spacer ?? 5,
      };
      const item = paperPrintItem({ ...normalizedHeader, exam_list: arr(d.record.examList) }, d.printCase, schoolKey);
      const variant = d.printCase === 'answer_paper' ? 'answer' : 'student';
      const path = join(outDir, `dt-${(d.paperCode ?? d.paperNo).replace(/^#/, '')}-${variant}.pdf`);
      const payloadText = JSON.stringify({ item, principal: { schoolKey, teacherKey }, fromExamList: false });
      const forward = buildPdfForwardArgv('paper', { ...(opts.routerFlags ?? {}), output: path, 'school-key': schoolKey, 'teacher-key': teacherKey });
      const res = await runPdfRouterCli(forward, { ...(opts.env !== undefined ? { env: opts.env } : {}), ...opts.pdfDeps, readStdin: () => payloadText });
      if (res.exitCode !== 0) {
        const code = str(rec(res.output).reasonCode) || 'pc_executor_failed';
        throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', code, ['lesson apply', 'pdf paper', d.paperNo], 'A DT/ZT paper failed to render; the PDFs listed before it stand. Re-run lesson apply only after checking edu-ops pdf status.');
      }
      const out = rec(res.output);
      outputs.push({ role: 'dt_original', variant, path, sha256: out.sha256, pages: out.pages, bytes: out.bytes, label: d.label, paperNo: d.paperNo });
    }
  }
  return outputs;
}

export function lessonApplyAnswer(plan: LessonPlan, stage: LessonStage, outputs: LessonOutput[] | null): Record<string, unknown> {
  const files = (outputs ?? []).map((o) => o.path).filter(Boolean);
  return redactSensitive({
    status: stage.uncertain ? 'unverified' : 'applied',
    gate: 'G1',
    planSha256: plan.gates.G1.planSha256,
    ...(stage.approval ? { approval: stage.approval } : {}),
    clinics: stage.clinics,
    lmsWrites: stage.lmsWrites,
    ...(stage.dtErrors?.length ? { dtErrors: stage.dtErrors } : {}),
    outputs: outputs ?? [],
    g2: {
      planned: plan.gates.G2.docs.length,
      files,
      next: files.length
        ? `edu-ops print plan ${files.map((f) => `--file ${f}`).join(' ')}  (defaults: --sides two-sided-long-edge --color color)`
        : 'Nothing to print.',
    },
    g3: { next: g3Gate(plan.student.studentKey, plan.date).draft, note: 'G3 (DailyRecord) is its own gate: draft, teacher approval, dailyrecord apply.' },
  });
}

export function defaultLessonOutDir(planPath: string, plan: LessonPlan): string {
  return join(dirname(resolve(planPath)), `lesson-${plan.date}-${plan.student.studentKey}-${plan.gates.G1.planSha256.slice(0, 8)}`);
}

export const LESSON_EXIT = { refused: EXIT_REFUSED, unavailable: EXIT_UNAVAILABLE };
