import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AcademyHttpClient, runInRequestMode, type SourceTransport } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { journalHttpActionDigest, type JournalHttpAction } from '../../../../../apps/academy/dc-gang-a/src/lms/lessonJournalHttp.ts';
import { NativeDailyRecordBackend, nativeOwnerArtifactsRoot } from '../../academy-mcp/src/native-dailyrecord-backend.ts';
import {
  CODE_FIELDS,
  DAILYRECORD_FIELDS,
  TEXT_FIELDS,
  isCodeField,
  parseTeacherNotes,
  validateRecord,
  type CodeField,
  type DailyRecordField,
  type TeacherNotes,
  type TextField,
  type ValidationReport,
} from './dailyrecord-rules.ts';
import { brandOf, resolveStructureBook, squash, termOf, type StructureBook } from './dailyrecord-structure.ts';
import {
  DEFAULT_GATED_LEDGER_PATH,
  addDays,
  parseAttemptTitle,
  readClinicked,
  reprintSimilarCount,
  seoulDate,
  writeNewFile,
  type LessonStage,
} from './lesson.ts';
import { DEFAULT_CLINIC_REPRINT_ROOT, stripStudentSuffix } from './paper-merge.ts';
import { stableJson } from './print.ts';
import {
  createGuardedReadTransport,
  readAssessments,
  readDailyRecord,
  readPrestudy,
  readStudent,
  resolveStudentLive,
  type ReaderRuntime,
  type StudentSelector,
} from './readers.ts';
import { DEFAULT_WORKER_STORE_DIR } from './delegate.ts';
import { unresolvedOnField, type DailyRecordWorkflowStore } from '../../academy-mcp/src/dailyrecord-workflow.ts';
import { EduOpsError, KEY_DIGITS, refuse } from './types.ts';

/**
 * DailyRecord gate G3 of the one-student lesson run (specs/edu-ops/dailyrecord-g3.md): commands, not prose, so every model reaches
 * the same record.
 * draft (0 writes): fresh for-write reads of the day's record and the student's 직전 수업일 (with the LMS's own pairing of
 * previousHomeworkAssessment, as the legacy review's rows[].target), the day's server facts (attempts with items, clinics saved,
 * the lesson ledger of lesson apply, prestudy checks), canonical book and unit labels from the pinned textbook structure, the
 * teacher's words only from the notes file, code-field suggestions with their rule, every validator, the field diff and planSha256.
 * apply (G3 approval, single use): fresh re-read and drift refusal, then the legacy native save path itself
 * (academy-mcp NativeDailyRecordBackend.saveDailyRecord over AcademyHttpClient.applyJournalAction: before-state check, one write per
 * field, readback per field, first unsettled field stops the batch), a readback of all six fields, and never an automatic retry.
 */

export const DRAFT_SCHEMA = 'edu-ops.dailyrecord-draft/1' as const;
export const DRAFT_TTL_MS = 15 * 60 * 1000;
export const DAILYRECORD_APPROVAL_SCHEMA = 'edu-ops.dailyrecord-approval/1' as const;
const DR_WINDOW_DAYS = 13;
/** The longest gap between the LMS-paired date and the window that the draft reads date by date (7 reads of 14 dates). */
export const PAIRING_MAX_GAP_DAYS = 98;
const ASSESSMENT_WINDOW_DAYS = 45;

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) : []) as Record<string, unknown>[];
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

// ---- the LMS journal port ---------------------------------------------------------------------------------

export interface JournalObservation {
  target: { recordKey: string; courseKey: string; membershipKey: string };
  /** The LMS's own previous record of this row: the record previousHomeworkAssessment is saved to (legacy rows[].target). */
  previous: { lessonDate: string; recordKey: string } | null;
  fields: Record<DailyRecordField, string | null>;
  wireDigest: string;
  observedAt: string;
}
export interface JournalFieldResult {
  field: DailyRecordField;
  status: 'persisted' | 'noop' | 'not_persisted' | 'conflict' | 'unresolved' | 'not_attempted' | 'before_drift';
  dispatched: boolean;
  transport?: 'returned' | 'uncertain' | 'not_invoked';
}
export interface JournalApproval {
  consumeApproval(action: JournalHttpAction): Promise<{ status: 'verified'; actionDigest: string } | { status: 'rejected' }>;
}
export interface JournalSession {
  resolveStudent(sel: StudentSelector): Promise<{ studentKey: string; studentName: string | null }>;
  read(studentKey: string, studentName: string, date: string): Promise<JournalObservation>;
  save(studentKey: string, studentName: string, date: string, patches: { field: DailyRecordField; value: string; before: string; wireDigest: string }[], approval: JournalApproval): Promise<JournalFieldResult[]>;
}
export type JournalOpener = <T>(rt: ReaderRuntime, mode: 'read' | 'write', fn: (s: JournalSession) => Promise<T>) => Promise<{ value: T; lmsCalls: number }>;

/** The source port the legacy backend reads and writes through: AcademyHttpClient, or a synthetic one in tests. */
export type JournalSourcePort = ConstructorParameters<typeof NativeDailyRecordBackend>[0];

/** One session over one backend (one login): the legacy native backend's read and save, unchanged. */
export function journalSessionOver(
  client: JournalSourcePort,
  rt: ReaderRuntime,
  resolve: (sel: StudentSelector) => Promise<{ studentKey: string; studentName: string | null }>,
): JournalSession {
  const backend = new NativeDailyRecordBackend(
    client,
    { teacherId: rt.principal.teacherKey, teacherLabel: rt.principal.teacherLabel, collegeKey: rt.principal.collegeKey, students: [], sourceBundleSha256: '0'.repeat(64) },
    rt.credential,
  );
  const scope = (studentKey: string, date: string) => ({ sourceNamespace: 'academy.lms.dayrecord' as const, teacherId: rt.principal.teacherKey, studentId: studentKey, lessonDate: date });
  return {
    async resolveStudent(sel) {
      await backend.authenticateOwner();
      return resolve(sel);
    },
    async read(studentKey, studentName, date) {
      const res = await backend.readDailyRecord(scope(studentKey, date), undefined, { displayName: studentName });
      const o = res.observation;
      const fields = Object.fromEntries(
        DAILYRECORD_FIELDS.map((f) => {
          const x = o.fields[f] as { state: string; value?: string } | undefined;
          return [f, x && x.state === 'known' && typeof x.value === 'string' ? x.value : null];
        }),
      ) as Record<DailyRecordField, string | null>;
      return {
        target: { recordKey: o.target.recordId, courseKey: o.target.courseId, membershipKey: o.target.membershipId },
        previous: o.previousTarget ? { lessonDate: o.previousTarget.lessonDate, recordKey: o.previousTarget.recordId } : null,
        fields,
        wireDigest: o.wireDigest,
        observedAt: o.observedAt,
      };
    },
    async save(studentKey, studentName, date, patches, approval) {
      return (await backend.saveDailyRecord(scope(studentKey, date), patches, approval, { displayName: studentName })) as JournalFieldResult[];
    },
  };
}

/** The production opener: one AcademyHttpClient (guarded read transport in read mode), one login, closed after. */
export const openLmsJournal: JournalOpener = async (rt, mode, fn) => {
  let count = 0;
  const base: SourceTransport = rt.transport ?? fetch;
  const guarded = createGuardedReadTransport(base);
  const transport: SourceTransport = mode === 'read' ? guarded.transport : async (url, init) => (count++, base(url, init));
  const client = new AcademyHttpClient(rt.principal, transport);
  const run = async () => {
    try {
      return await fn(journalSessionOver(client as unknown as JournalSourcePort, rt, (sel) => resolveStudentLive(client, rt.principal, sel)));
    } finally {
      client.close();
    }
  };
  const value = await runInRequestMode(mode, run);
  return { value, lmsCalls: mode === 'read' ? guarded.getCount() : count };
};

// ---- the previous lesson (직전 수업일) ------------------------------------------------------------------------

export interface PreviousLesson {
  date: string;
  recordKey: string | null;
  attendance: string;
  homework: string;
  progress: string;
  lessonMemo: string;
}
const fieldsOf = (row: Record<string, unknown>): Record<string, string> => {
  const f: Record<string, string> = {};
  for (const x of arr(row.fields)) f[str(x.field)] = str(x.value);
  return f;
};

/**
 * The student's 직전 수업일 (academy-lesson-day "Previous lesson"): the latest record before the date whose attendance is Y or L,
 * or, attendance unset, that holds lesson text. N and empty records are skipped; a makeup lesson is a record like any other.
 */
export function findPreviousLesson(records: readonly Record<string, unknown>[], date: string): PreviousLesson | null {
  const rows = records
    .filter((r) => r.recordStatus === 'observed' && str(r.lessonDate) < date)
    .map((r) => ({ r, f: fieldsOf(r) }))
    .filter(({ f }) => {
      const att = (f.attendance ?? '').trim();
      if (att === 'Y' || att === 'L') return true;
      if (att === 'N') return false;
      return Boolean((f.progress ?? '').trim() || (f.homework ?? '').trim() || (f.lessonMemo ?? '').trim());
    })
    .sort((a, b) => (str(a.r.lessonDate) < str(b.r.lessonDate) ? 1 : str(a.r.lessonDate) > str(b.r.lessonDate) ? -1 : 0));
  const top = rows[0];
  if (!top) return null;
  return {
    date: str(top.r.lessonDate),
    recordKey: str(top.r.recordKey) || null,
    attendance: (top.f.attendance ?? '').trim(),
    homework: top.f.homework ?? '',
    progress: top.f.progress ?? '',
    lessonMemo: top.f.lessonMemo ?? '',
  };
}

export type PairingStatus = 'match' | 'mismatch' | 'first_lesson' | 'unconfirmed';
export interface Pairing {
  status: PairingStatus;
  lms: { lessonDate: string; recordKey: string } | null;
  computed: { date: string; recordKey: string | null } | null;
}
/** Compares the LMS's previous record of the row with the 직전 수업일; anything but match refuses previousHomeworkAssessment. */
export function comparePairing(lms: JournalObservation['previous'], computed: PreviousLesson | null): Pairing {
  const c = computed ? { date: computed.date, recordKey: computed.recordKey } : null;
  if (!lms) return { status: 'first_lesson', lms: null, computed: c };
  if (!computed) return { status: 'unconfirmed', lms, computed: null };
  // Match only when the date and the record both agree: an independent read without a record key confirms nothing.
  const same = computed.date === lms.lessonDate && computed.recordKey !== null && computed.recordKey === lms.recordKey;
  return { status: same ? 'match' : 'mismatch', lms, computed: c };
}

// ---- composition --------------------------------------------------------------------------------------------

export interface DraftAttempt {
  testingNo: string;
  title: string;
  takenDate: string;
  score: number | null;
  itemCount: number | null;
  wrongOrdinals: number[];
}
export interface DraftClinic {
  testingNo: string;
  savedAt: string;
  attemptId: string | null;
  confirmedItems: number | null;
  source: 'lesson_apply' | 'ledger' | 'reprint';
}
export interface DraftGivenDt {
  section: string;
  variant: 'basic' | '발전' | '심화';
  paperNo: string;
  paperCode: string | null;
}
export interface DraftFacts {
  date: string;
  books: StructureBook[];
  unresolvedCourses: string[];
  attempts: DraftAttempt[];
  clinics: DraftClinic[];
  givenDt: DraftGivenDt[];
  prestudyChecked: { unit: string }[];
}
export interface ComposedLine {
  text: string;
  kind: 'book_section' | 'dailytest' | 'grand_unit' | 'clinic' | 'dt_given' | 'prestudy';
  sources: string[];
}
export interface NeedsTeacher {
  code: string;
  field?: DailyRecordField;
  detail: string;
  sources?: string[];
}
export interface Composition {
  progress: ComposedLine[];
  given: ComposedLine[];
  needsTeacher: NeedsTeacher[];
  unmapped: { testingNo: string; title: string; family: string; reason: string }[];
}

const display = (b: StructureBook): string | null => b.bookDisplay?.text ?? null;
const variantWord = (v: string): string => (v === 'basic' || v === '기본' ? '기본' : v);
const scoreText = (n: number | null): string => (n === null ? '' : Number.isInteger(n) ? n + '점' : n.toFixed(1).replace(/\.0$/, '') + '점');

type UnitHit = { book: StructureBook; label: string; titleMatch: boolean };
/** One (book, label) among the hits; with requireTitle only hits whose catalog title is the attempt's unit title count. */
function uniqueHit(hits: UnitHit[], requireTitle: boolean): UnitHit | null {
  const pick = requireTitle ? hits.filter((h) => h.titleMatch) : hits.some((h) => h.titleMatch) ? hits.filter((h) => h.titleMatch) : hits;
  const keys = new Map(pick.map((h) => [h.book.book + '|' + h.label, h]));
  return keys.size === 1 ? [...keys.values()][0]! : null;
}
/** The attempt's unit title is the catalog's title (whitespace and NFKC width aside: 1cm² is 1 cm²). */
const titleMatches = (attemptTitle: string, name: string | undefined): boolean => Boolean(name && attemptTitle && squash(attemptTitle) === squash(name));

/** A book-section attempt (brand, LMS code u-s, unit title) to one (book, record label) of the student's books, or null. */
export function resolveSectionLabel(books: readonly StructureBook[], brand: string, code: string, title: string): UnitHit | null {
  const hits: UnitHit[] = [];
  for (const b of books) {
    if (brandOf(b.book) !== brand || !display(b)) continue;
    for (const u of b.units) {
      if (u.codes?.lms?.code !== code) continue;
      const group = u.recordUnit === 'middle';
      const label = group ? u.recordLabel?.groupText : u.recordLabel?.text;
      if (!label) continue;
      const name = group ? (u.middle?.title ?? u.names?.[1]) : (u.minor?.title ?? u.names?.[u.names.length - 1]);
      hits.push({ book: b, label, titleMatch: titleMatches(title, name) });
    }
  }
  // The book and the LMS code alone never name a unit: the unit title must be the catalog's (R1).
  return uniqueHit(hits, true);
}

/** A DT/ZT section code (sem-unit-section) to one Gauss (book, record label): codes.dailyTest of the structure (M5, M7). */
export function resolveDailyTestLabel(books: readonly StructureBook[], sem: number, unit: number, section: number, title: string): UnitHit | null {
  const full = sem + '-' + unit + '-' + section;
  const short = unit + '-' + section;
  const hits: UnitHit[] = [];
  for (const b of books) {
    if (brandOf(b.book) !== '가우스' || !display(b)) continue;
    for (const u of b.units) {
      const dt = u.codes?.dailyTest?.code;
      if (!dt || !(dt === full || (dt === short && termOf(b.book) === sem))) continue;
      const label = u.recordLabel?.text;
      if (!label) continue;
      hits.push({ book: b, label, titleMatch: titleMatches(title, u.minor?.title ?? u.names?.[u.names.length - 1]) });
    }
  }
  // An attempt carries its unit title, which must be the catalog's; a printed paper of lesson apply is named by its code alone.
  return uniqueHit(hits, title !== '');
}

/** A chapter assessment of the book ([대단원총괄평가] [brand] N단원 title) to one book. */
export function resolveChapterBook(books: readonly StructureBook[], brand: string, chapter: string, title: string): StructureBook | null {
  const hits = books.filter((b) => brandOf(b.book) === brand && display(b) && b.chapters.some((c) => c.no === chapter));
  const titled = hits.filter((b) => b.chapters.some((c) => c.no === chapter && c.title && squash(title).includes(squash(c.title))));
  return titled.length === 1 ? titled[0]! : null;
}

/**
 * A chapter assessment title names its chapter as "N단원 <title>" or as "N <title> 대단원 총괄" (both forms are on the LMS,
 * e.g. "[대단원총괄평가] [가우스] 6단원 다각형의 둘레와 넓이" and "[대단원총괄평가] [가우스] 2 정수와 유리수 대단원 총괄").
 */
export function parseGrandUnitTitle(title: string): { brand: string; chapter: string; rest: string } | null {
  const m = /^\[[^\]]+\]\s*\[([^\]]+)\]\s*(\d+)(?:단원)?(?:\s+(.*))?$/.exec(title.trim());
  return m ? { brand: m[1]!.trim(), chapter: m[2]!, rest: (m[3] ?? '').trim() } : null;
}

const restOfTitle = (title: string): string => title.replace(/^\[[^\]]+\]\s*(\[[^\]]+\]\s*)?(\d+-\d+(-\d+)?|\d+단원)?\s*/, '').trim();

/**
 * The lines the server facts give (writing-rules.md M5, M7, M8, M9, M12, T2), in the order the work was done:
 * book sections of one unit on one line ("<sections joined by ·> 풀이 완료"), DailyTest levels of one unit on one line with their
 * scores, the book's chapter assessment with its score; the materials given this lesson (the day's similar clinics with the
 * confirmed item count, the DT/ZT papers printed by lesson apply) as separate lines whose field the teacher picks ([given]).
 */
export function composeFromFacts(f: DraftFacts): Composition {
  const needsTeacher: NeedsTeacher[] = [];
  const unmapped: Composition['unmapped'] = [];
  // One unit, one line (M12): the sections of a unit ("<sections joined by ·> 풀이 완료") and its DailyTest levels with their scores
  // ("DailyTest 기본 100점·발전 75점", M7) share the unit's line, in the order the work was done, separated by ", ".
  type Group = { key: string; first: number; kind: ComposedLine['kind']; head: string; sections: string[]; dt: string[]; order: ('s' | 'd')[]; sources: string[]; tail: string };
  const groups = new Map<string, Group>();
  const groupFor = (key: string, first: number, kind: ComposedLine['kind'], head: string): Group => {
    const g = groups.get(key) ?? { key, first, kind, head, sections: [], dt: [], order: [], sources: [], tail: '' };
    groups.set(key, g);
    return g;
  };
  const today = f.attempts.filter((a) => a.takenDate === f.date).sort((a, b) => Number(a.testingNo) - Number(b.testingNo));
  for (const a of today) {
    const p = parseAttemptTitle(a.title);
    const rest = restOfTitle(a.title);
    if (p.family === 'book_section' && p.book && p.unit !== null && p.section !== null && p.kind) {
      const hit = resolveSectionLabel(f.books, p.book, p.unit + '-' + p.section, rest);
      if (!hit) {
        unmapped.push({ testingNo: a.testingNo, title: a.title, family: p.family, reason: 'unit_label_unresolved' });
        continue;
      }
      const g = groupFor('u|' + hit.book.book + '|' + hit.label, Number(a.testingNo), 'book_section', display(hit.book) + ', ' + hit.label);
      if (!g.order.includes('s')) g.order.push('s');
      if (!g.sections.includes(p.kind)) g.sections.push(p.kind);
      g.sources.push('attempt:' + a.testingNo);
      continue;
    }
    if (p.family === 'dt_zt' && p.sem !== null && p.unit !== null && p.section !== null) {
      const hit = resolveDailyTestLabel(f.books, p.sem, p.unit, p.section, rest);
      if (!hit) {
        unmapped.push({ testingNo: a.testingNo, title: a.title, family: p.family, reason: 'dailytest_label_unresolved' });
        continue;
      }
      const g = groupFor('u|' + hit.book.book + '|' + hit.label, Number(a.testingNo), 'dailytest', display(hit.book) + ', ' + hit.label);
      if (!g.order.includes('d')) g.order.push('d');
      g.dt.push(variantWord(p.variant ?? 'basic') + (a.score !== null ? ' ' + scoreText(a.score) : ''));
      g.sources.push('attempt:' + a.testingNo);
      continue;
    }
    if (p.family === 'grand_unit') {
      const m = parseGrandUnitTitle(a.title);
      const book = m ? resolveChapterBook(f.books, m.brand, m.chapter, m.rest) : null;
      if (!m || !book) {
        unmapped.push({ testingNo: a.testingNo, title: a.title, family: p.family, reason: 'chapter_book_unresolved' });
        continue;
      }
      const g = groupFor('g|' + book.book + '|' + m.chapter, Number(a.testingNo), 'grand_unit', display(book) + ', ' + m.chapter + '단원 대단원총괄평가(교재 내)');
      g.tail = a.score !== null ? ' ' + scoreText(a.score) : ' 완료';
      g.sources.push('attempt:' + a.testingNo);
      continue;
    }
    unmapped.push({ testingNo: a.testingNo, title: a.title, family: p.family, reason: 'family_not_composed' });
  }
  const progress: ComposedLine[] = [...groups.values()]
    .sort((a, b) => a.first - b.first)
    .map((g) => {
      const segs = g.order.map((o) => (o === 's' ? g.sections.join('·') + ' 풀이 완료' : 'DailyTest ' + g.dt.join('·')));
      return { text: '- ' + g.head + (segs.length ? ' ' + segs.join(', ') : g.tail), kind: g.kind, sources: g.sources };
    });
  for (const g of groups.values()) {
    if (g.dt.length && new Set(g.dt.map((x) => x.split(' ')[0])).size < g.dt.length) {
      needsTeacher.push({ code: 'dailytest_retake', detail: 'one DailyTest level was taken more than once this day; keep or drop each score', sources: g.sources });
    }
  }
  for (const p of f.prestudyChecked) progress.push({ text: '- 예습영상 ' + p.unit + ' 확인 완료', kind: 'prestudy', sources: ['prestudy'] });

  const given: ComposedLine[] = [];
  if (f.clinics.length) {
    const books: string[] = [];
    let total: number | null = 0;
    for (const c of f.clinics) {
      const a = f.attempts.find((x) => x.testingNo === c.testingNo);
      const p = a ? parseAttemptTitle(a.title) : null;
      let book: string | null = null;
      if (a && p?.family === 'book_section' && p.book && p.unit !== null && p.section !== null) book = resolveSectionLabel(f.books, p.book, p.unit + '-' + p.section, restOfTitle(a.title))?.book.book ?? null;
      else if (a && p?.family === 'dt_zt' && p.sem !== null && p.unit !== null && p.section !== null) book = resolveDailyTestLabel(f.books, p.sem, p.unit, p.section, restOfTitle(a.title))?.book.book ?? null;
      else if (a && p?.family === 'grand_unit') {
        const m = parseGrandUnitTitle(a.title);
        book = m ? resolveChapterBook(f.books, m.brand, m.chapter, m.rest)?.book ?? null : null;
      }
      if (book && !books.includes(book)) books.push(book);
      if (!book) needsTeacher.push({ code: 'clinic_book_unresolved', detail: 'the book of a clinic source attempt could not be named from the student books', sources: ['clinic:' + c.testingNo] });
      total = total === null || c.confirmedItems === null ? null : total + c.confirmedItems;
    }
    if (total === null) needsTeacher.push({ code: 'clinic_count_unconfirmed', detail: 'a clinic of the day has no confirmed item count in its reprint entry; the line names no count', sources: f.clinics.map((c) => 'clinic:' + c.testingNo) });
    given.push({ text: '- ' + (books.length ? books.join(' · ') + ', ' : '') + '유사클리닉' + (total !== null ? ' ' + total + '문항' : ''), kind: 'clinic', sources: f.clinics.map((c) => 'clinic:' + c.testingNo) });
  }
  const dtBySection = new Map<string, DraftGivenDt[]>();
  for (const d of f.givenDt) dtBySection.set(d.section, [...(dtBySection.get(d.section) ?? []), d]);
  for (const [section, papers] of dtBySection) {
    const [sem, unit, sec] = section.split('-').map(Number) as [number, number, number];
    const hit = resolveDailyTestLabel(f.books, sem, unit, sec, '');
    const levels = [...new Set(papers.map((p) => variantWord(p.variant)))].sort((a, b) => (a === '기본' ? -1 : b === '기본' ? 1 : 0));
    if (!hit) {
      needsTeacher.push({ code: 'dailytest_label_unresolved', detail: 'a DT/ZT paper given this lesson has no unique Gauss unit in the student books; it is left out', sources: papers.map((p) => 'paper:' + p.paperNo) });
      continue;
    }
    given.push({ text: '- ' + display(hit.book) + ', ' + hit.label + ' DailyTest ' + levels.join('·'), kind: 'dt_given', sources: papers.map((p) => 'paper:' + p.paperNo) });
  }
  for (const u of f.unresolvedCourses) needsTeacher.push({ code: 'course_book_unresolved', detail: 'a course of the student names no single book of the textbook structure: ' + u });
  return { progress, given, needsTeacher, unmapped };
}

/** The given-material line as the field it goes to writes it: homework ends with the task, progress with the status. */
export const givenLineFor = (line: ComposedLine, field: 'homework' | 'progress'): string => line.text + (field === 'homework' ? ' 풀이' : ' 풀이 완료');

// ---- code suggestions -------------------------------------------------------------------------------------------

export interface CodeSuggestion {
  field: CodeField;
  current: string | null;
  value: string | null;
  rule: string;
  sources: string[];
  needsTeacher: boolean;
}

export function suggestCodes(f: DraftFacts, before: Record<DailyRecordField, string | null>, previous: PreviousLesson | null, pairing: Pairing): CodeSuggestion[] {
  const out: CodeSuggestion[] = [];
  const att = (before.attendance ?? '').trim();
  const worked = f.attempts.some((a) => a.takenDate === f.date) || f.clinics.length > 0 || f.givenDt.length > 0;
  out.push(
    att === 'Y' || att === 'L' || att === 'N'
      ? { field: 'attendance', current: before.attendance, value: att, rule: 'attendance_stays_without_teacher_word', sources: ['dailyrecord:current'], needsTeacher: false }
      : { field: 'attendance', current: before.attendance, value: worked ? 'Y' : null, rule: 'present_when_the_day_has_work_teacher_says_Y_or_L', sources: worked ? ['attempts:' + f.date] : [], needsTeacher: true },
  );
  const dts = f.attempts.filter((a) => a.takenDate === f.date && parseAttemptTitle(a.title).family === 'dt_zt' && a.score !== null);
  if (!dts.length) {
    out.push({ field: 'dailyTestAssessment', current: before.dailyTestAssessment, value: '0', rule: 'no_dailytest_on_the_lesson_day_is_0', sources: [], needsTeacher: false });
  } else {
    const mean = dts.reduce((s, a) => s + (a.score ?? 0), 0) / dts.length;
    const code = String(Math.max(0, Math.min(10, Math.round(mean / 10))));
    out.push({
      field: 'dailyTestAssessment',
      current: before.dailyTestAssessment,
      value: code,
      rule: 'mean_dailytest_score_of_the_day_in_tens; a corrected score after review is the teacher\'s',
      sources: dts.map((a) => 'attempt:' + a.testingNo + '=' + a.score),
      needsTeacher: dts.some((a) => (a.score ?? 0) < 100),
    });
  }
  out.push({
    field: 'previousHomeworkAssessment',
    current: before.previousHomeworkAssessment,
    value: null,
    rule: 'the_grade_of_the_previous_homework_is_the_teacher\'s (pairing ' + pairing.status + ')',
    sources: previous ? ['dailyrecord:' + previous.date + ':homework'] : [],
    needsTeacher: true,
  });
  return out;
}

// ---- the draft plan -------------------------------------------------------------------------------------------

export interface DraftChange {
  field: DailyRecordField;
  before: string;
  after: string;
  effectRecordKey: string;
  source: 'server_facts' | 'teacher_notes' | 'server_facts+teacher_notes';
}
export interface DailyRecordDraft {
  schema: typeof DRAFT_SCHEMA;
  gate: 'G3';
  createdAt: string;
  expiresAt: string;
  date: string;
  student: { studentKey: string };
  target: { recordKey: string; courseKey: string; membershipKey: string; wireDigest: string; previousRecordKey: string | null };
  before: Record<DailyRecordField, string | null>;
  previousLesson: PreviousLesson | null;
  pairing: Pairing;
  facts: Record<string, unknown>;
  composed: { progress: ComposedLine[]; given: ComposedLine[]; givenPlacement: 'homework' | 'progress' | 'omit' };
  notes: { text: Record<TextField, string[]>; replace: Record<TextField, boolean>; only?: Record<TextField, boolean>; codes: TeacherNotes['codes']; given: TeacherNotes['given'] } | null;
  suggestions: CodeSuggestion[];
  needsTeacher: NeedsTeacher[];
  refusals: { field: DailyRecordField; reasonCode: string; detail: string }[];
  unmapped: Composition['unmapped'];
  changes: DraftChange[];
  diff: { field: DailyRecordField; changed: boolean; before: string | null; after: string | null }[];
  validators: ValidationReport;
  planSha256: string;
  approve: string;
  next: string[];
  lmsCalls: number;
  unavailable?: string[];
}

export function draftSha256(d: Pick<DailyRecordDraft, 'student' | 'date' | 'createdAt' | 'expiresAt' | 'target' | 'changes'>): string {
  return sha256Hex(
    stableJson({
      gate: 'G3',
      schema: DRAFT_SCHEMA,
      studentKey: d.student.studentKey,
      date: d.date,
      createdAt: d.createdAt,
      // The expiry is part of the approval: a plan whose expiresAt was edited no longer hashes to the approved sha.
      expiresAt: d.expiresAt,
      target: { recordKey: d.target.recordKey, previousRecordKey: d.target.previousRecordKey, wireDigest: d.target.wireDigest },
      changes: d.changes,
    }),
  );
}

/** The validators of a draft's change set: every changed field, code changes by their source, teacher lines against the notes. */
export function validateDraftChanges(d: Pick<DailyRecordDraft, 'changes' | 'before' | 'notes'>): ValidationReport {
  const fields: Partial<Record<DailyRecordField, string>> = {};
  for (const c of d.changes) fields[c.field] = c.after;
  // Teacher lines and facts are compared with the whole record as it will read after the save.
  const union: Partial<Record<DailyRecordField, string>> = {};
  for (const f of TEXT_FIELDS) union[f] = fields[f] ?? d.before[f] ?? '';
  const rules = validateRecord({ fields, codeChanges: d.changes.filter((c) => isCodeField(c.field)).map((c) => ({ field: c.field as CodeField, source: c.source })) });
  const notes = d.notes ? { ...d.notes, only: d.notes.only ?? { progress: false, homework: false, lessonMemo: false }, problems: [] } : null;
  const facts = notes ? validateRecord({ fields: union, notes }).violations.filter((x) => x.rule === 'teacher_text_missing' || x.rule === 'fact_dropped') : [];
  const all = [...rules.violations, ...facts];
  const errors = all.filter((x) => x.severity === 'error').length;
  return { ok: errors === 0, errors, warnings: all.length - errors, violations: all };
}

export interface BuildDraftInput {
  nowMs: number;
  date: string;
  studentKey: string;
  observation: JournalObservation;
  previousLesson: PreviousLesson | null;
  facts: DraftFacts;
  notes: TeacherNotes | null;
  lmsCalls: number;
  unavailable: string[];
  factsView: Record<string, unknown>;
}

/** Pure: the draft plan from what the reads found and the teacher's notes. */
export function buildDailyRecordDraft(p: BuildDraftInput): DailyRecordDraft {
  const before = p.observation.fields;
  const pairing = comparePairing(p.observation.previous, p.previousLesson);
  const comp = composeFromFacts(p.facts);
  const needsTeacher = [...comp.needsTeacher];
  const refusals: DailyRecordDraft['refusals'] = [];
  const notes = p.notes;
  const placement = notes?.given ?? 'homework';
  if (comp.given.length && !notes?.given) needsTeacher.push({ code: 'given_material_placement', detail: 'the materials given this lesson are written in homework; [given] progress or omit in the notes changes that', sources: comp.given.flatMap((g) => g.sources) });

  const text: Record<TextField, { lines: string[]; fromServer: boolean; fromNotes: boolean }> = {
    progress: { lines: [], fromServer: false, fromNotes: false },
    homework: { lines: [], fromServer: false, fromNotes: false },
    lessonMemo: { lines: [], fromServer: false, fromNotes: false },
  };
  const serverProgress = [...comp.progress.map((l) => l.text), ...(placement === 'progress' ? comp.given.map((l) => givenLineFor(l, 'progress')) : [])];
  const serverHomework = placement === 'homework' ? comp.given.map((l) => givenLineFor(l, 'homework')) : [];
  const nt = notes?.text ?? { progress: [], homework: [], lessonMemo: [] };
  const replace = notes?.replace ?? { progress: false, homework: false, lessonMemo: false };
  const only = notes?.only ?? { progress: false, homework: false, lessonMemo: false };
  text.progress.lines = only.progress ? [...nt.progress] : [...serverProgress, ...nt.progress];
  text.progress.fromServer = !only.progress && serverProgress.length > 0;
  if (only.homework) text.homework.lines = [...nt.homework];
  else if (nt.homework.length && /^- \d{4}-\d{2}-\d{2}까지$/.test(nt.homework[0]!)) text.homework.lines = [nt.homework[0]!, ...serverHomework, ...nt.homework.slice(1)];
  else text.homework.lines = [...serverHomework, ...nt.homework];
  text.homework.fromServer = !only.homework && serverHomework.length > 0;
  text.lessonMemo.lines = [...nt.lessonMemo];
  for (const f of TEXT_FIELDS) text[f].fromNotes = nt[f].length > 0;
  if (serverHomework.length && !only.homework && !text.homework.lines.some((l) => /^- \d{4}-\d{2}-\d{2}까지$/.test(l))) {
    needsTeacher.push({ code: 'homework_deadline_missing', field: 'homework', detail: 'no "- YYYY-MM-DD까지" line: a deadline comes only from the teacher ([homework] first line)' });
  }

  const changes: DraftChange[] = [];
  const recordKey = p.observation.target.recordKey;
  for (const f of TEXT_FIELDS) {
    const after = text[f].lines.join('\n');
    const cur = before[f];
    if (!text[f].lines.length || cur === null || after === cur) continue;
    // Stored teacher text stays unless the teacher selects that field for replacement ([<field>:replace]; authoring policy,
    // "Permanent line and mapping rules"): without the word the field is refused, never replaced or merged.
    if (cur.trim() !== '' && !replace[f]) {
      refusals.push({ field: f, reasonCode: 'existing_text_needs_replace', detail: 'the field already holds text; the teacher\'s [' + f + ':replace] in the notes is needed to replace it' });
      continue;
    }
    if (cur.trim() !== '') needsTeacher.push({ code: 'current_text_replaced', field: f, detail: 'the teacher asked to replace the stored text (see diff)' });
    changes.push({ field: f, before: cur, after, effectRecordKey: recordKey, source: text[f].fromServer && text[f].fromNotes ? 'server_facts+teacher_notes' : text[f].fromServer ? 'server_facts' : 'teacher_notes' });
  }
  for (const f of TEXT_FIELDS) if (before[f] === null) refusals.push({ field: f, reasonCode: 'field_not_observed', detail: 'the fresh read did not show this field' });

  const suggestions = suggestCodes(p.facts, before, p.previousLesson, pairing);
  for (const s of suggestions) {
    if (s.needsTeacher) needsTeacher.push({ code: 'code_needs_teacher', field: s.field, detail: s.rule, sources: s.sources });
  }
  for (const f of CODE_FIELDS) {
    const asked = notes?.codes[f];
    if (asked === undefined) continue;
    const s = suggestions.find((x) => x.field === f)!;
    const value = asked === 'suggested' ? s.value : asked;
    if (value === null) {
      refusals.push({ field: f, reasonCode: 'no_suggestion', detail: 'the notes take the suggestion, and the draft has none for this field' });
      continue;
    }
    const cur = before[f];
    if (cur === null) {
      refusals.push({ field: f, reasonCode: f === 'previousHomeworkAssessment' && !p.observation.previous ? 'dailyrecord_previous_record_absent' : 'field_not_observed', detail: 'the fresh read did not show this field' });
      continue;
    }
    if (f === 'previousHomeworkAssessment' && pairing.status !== 'match') {
      refusals.push({
        field: f,
        reasonCode: pairing.status === 'first_lesson' ? 'dailyrecord_previous_record_absent' : pairing.status === 'mismatch' ? 'previous_record_pairing_mismatch' : 'previous_lesson_unconfirmed',
        detail: 'the LMS saves this grade on its previous record (' + (pairing.lms ? pairing.lms.lessonDate + ' record ' + pairing.lms.recordKey : 'none') + '), and the 직전 수업일 is ' + (pairing.computed ? pairing.computed.date : 'not found') + '; ask the teacher',
      });
      continue;
    }
    if (value === cur) continue;
    changes.push({ field: f, before: cur, after: value, effectRecordKey: f === 'previousHomeworkAssessment' ? p.observation.previous!.recordKey : recordKey, source: 'teacher_notes' });
  }
  const order = (f: DailyRecordField) => DAILYRECORD_FIELDS.indexOf(f);
  changes.sort((a, b) => order(a.field) - order(b.field));

  const createdAt = new Date(p.nowMs).toISOString();
  const base = {
    schema: DRAFT_SCHEMA,
    gate: 'G3' as const,
    createdAt,
    expiresAt: new Date(p.nowMs + DRAFT_TTL_MS).toISOString(),
    date: p.date,
    student: { studentKey: p.studentKey },
    target: { ...p.observation.target, wireDigest: p.observation.wireDigest, previousRecordKey: p.observation.previous?.recordKey ?? null },
    before,
    previousLesson: p.previousLesson,
    pairing,
    facts: p.factsView,
    composed: { progress: comp.progress, given: comp.given, givenPlacement: placement },
    notes: notes ? { text: notes.text, replace: notes.replace, only: notes.only, codes: notes.codes, given: notes.given } : null,
    suggestions,
    needsTeacher,
    refusals,
    unmapped: comp.unmapped,
    changes,
  };
  const validators = validateDraftChanges(base);
  const planSha256 = draftSha256(base);
  return {
    ...base,
    diff: DAILYRECORD_FIELDS.map((f) => {
      const c = changes.find((x) => x.field === f);
      return { field: f, changed: Boolean(c), before: before[f], after: c ? c.after : before[f] };
    }),
    validators,
    planSha256,
    approve: 'edu-ops dailyrecord apply --plan <this file> --approve ' + planSha256,
    next: [
      validators.ok ? 'Show the teacher the diff, needsTeacher and refusals in Korean; on the teacher\'s approval run: edu-ops dailyrecord apply --plan <this file> --approve ' + planSha256 : 'Fix the notes (validators: ' + [...new Set(validators.violations.filter((x) => x.severity === 'error').map((x) => x.rule))].join(', ') + ') and draft again; a plan with a validator error is refused by apply.',
    ],
    lmsCalls: p.lmsCalls,
    ...(p.unavailable.length ? { unavailable: p.unavailable } : {}),
  };
}

// ---- reads of the draft -----------------------------------------------------------------------------------------

export interface DraftReaders {
  readAssessments: typeof readAssessments;
  readDailyRecord: typeof readDailyRecord;
  readStudent: typeof readStudent;
  readPrestudy: typeof readPrestudy;
}
const DEFAULT_READERS: DraftReaders = { readAssessments, readDailyRecord, readStudent, readPrestudy };

export interface DraftOptions {
  readers?: Partial<DraftReaders>;
  journal?: JournalOpener;
  ledgerPath?: string | null;
  reprintRoot?: string | null;
  /** The lesson approvals of lesson apply (their recorded stage is the lesson ledger); null: not read. */
  lessonApprovalsDir?: string | null;
}
export interface DraftInput extends StudentSelector {
  date?: string;
  notesText?: string | null;
}

/** The stages lesson apply recorded for this student and date (status done): clinics saved, DT/ZT papers printed. */
export function readLessonStages(dir: string | null, studentKey: string, date: string): LessonStage[] {
  if (!dir || !existsSync(dir)) return [];
  const out: LessonStage[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      const r = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { studentKey?: string; date?: string; status?: string; stage?: LessonStage };
      if (r.studentKey === studentKey && r.date === date && r.status === 'done' && r.stage) out.push(r.stage);
    } catch {
      // an unreadable record names nothing
    }
  }
  return out;
}

const PRESTUDY_DATE_FIELDS = ['checkDatetime', 'check_datetime', 'scoreDatetime', 'score_datetime', 'evalDatetime', 'eval_datetime', 'updateDatetime', 'update_datetime'];
/**
 * A real teacher score: a number (as number or digits, 0 included; a waiting row is already excluded) or a grade (A+ .. F, 상/중/하).
 * Placeholders are not scores: '', '-', '미입력', '미채점', '없음', 'null', 'N/A' and any other text.
 */
export function isTeacherScore(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0;
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return /^\d{1,3}(\.\d+)?(점)?$/.test(s) || /^[A-DF][+-]?$/.test(s) || /^(상|중|하)$/.test(s);
}
const PRESTUDY_SCORE_FIELDS = ['score', 'teacherScore', 'teacher_score', 'evalScore', 'eval_score', 'checkScore', 'check_score', 'point'];
/**
 * Prestudy uploads the teacher checked on the date: rows of the completed list (GetCtPreStudyListInfo) only, whose status is not
 * waiting, that carry the teacher's score, and whose check time falls on the date. A waiting upload is never "확인 완료".
 */
export function prestudyCheckedOn(rows: readonly Record<string, unknown>[], date: string): { unit: string }[] {
  const short = date.slice(2).replace(/-/g, '.');
  const out: { unit: string }[] = [];
  for (const r of rows) {
    const status = str(r.status ?? r.state ?? r.checkStatus ?? r.check_status);
    if (/wait|대기|미검사|미확인/i.test(status)) continue;
    if (!PRESTUDY_SCORE_FIELDS.some((k) => isTeacherScore(r[k]))) continue;
    const when = PRESTUDY_DATE_FIELDS.map((k) => str(r[k])).find((x) => x);
    if (!when || !(when.startsWith(date) || when.startsWith(short))) continue;
    const unit = str(r.sunitName ?? r.sunit_name).trim();
    if (unit && !out.some((x) => x.unit === unit)) out.push({ unit });
  }
  return out;
}

export async function runDailyRecordDraft(rt: ReaderRuntime, input: DraftInput, opts: DraftOptions = {}): Promise<DailyRecordDraft> {
  const readers = { ...DEFAULT_READERS, ...(opts.readers ?? {}) };
  const journal = opts.journal ?? openLmsJournal;
  const nowMs = rt.cache.nowMs();
  const date = input.date ?? seoulDate(nowMs);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) refuse('invalid_input', 'date_invalid', ['--date'], 'Use --date YYYY-MM-DD.');
  let notes: TeacherNotes | null = null;
  if (typeof input.notesText === 'string') {
    notes = parseTeacherNotes(input.notesText);
    if (notes.problems.length) refuse('invalid_input', 'teacher_notes_invalid', notes.problems.slice(0, 5), 'Fix the notes file: sections [progress] [homework] [lessonMemo] [codes] [given] (specs/edu-ops/dailyrecord-g3.md R1).');
  }
  let lmsCalls = 0;
  const unavailable: string[] = [];
  const optional = async <T>(name: string, read: () => Promise<{ data: Record<string, unknown>; cache: { lmsCalls: number } }>): Promise<Record<string, unknown> | null> => {
    try {
      const res = await read();
      lmsCalls += res.cache.lmsCalls;
      return res.data;
    } catch (error) {
      if (error instanceof EduOpsError && error.causeClass === 'permission_block') throw error;
      unavailable.push(name + ':' + (error instanceof EduOpsError ? error.reasonCode : error instanceof Error && /^[a-z_]{1,60}$/.test(error.message) ? error.message : 'unavailable'));
      return null;
    }
  };

  // Server facts: attempts of the window with items, the student's books, the records before the date, prestudy.
  const assess = await readers.readAssessments(rt, { studentKey: input.studentKey, studentName: input.studentName, startDate: addDays(date, -ASSESSMENT_WINDOW_DAYS), endDate: date, includeItems: true });
  lmsCalls += assess.cache.lmsCalls;
  const studentKey = str(rec(assess.data.student).studentKey);
  if (!KEY_DIGITS.test(studentKey)) refuse('no_data', 'student_not_found', ['assessments'], 'The student could not be resolved.');
  const attempts: DraftAttempt[] = arr(assess.data.results)
    .map((r) => {
      const items = arr(r.items);
      return {
        testingNo: str(r.testing_no ?? r.testingNo),
        title: stripStudentSuffix(str(r.paper_title ?? r.testingName)),
        takenDate: str(r.taken_date ?? r.takenDate),
        score: typeof r.score === 'number' ? r.score : null,
        itemCount: typeof r.item_count === 'number' ? r.item_count : items.length || null,
        wrongOrdinals: items.length ? items.filter((i) => i.result === 'X').map((i) => Number(i.ordinal)).filter(Number.isInteger) : [],
      };
    })
    .filter((a) => KEY_DIGITS.test(a.testingNo));
  const student = await optional('student_courses', () => readers.readStudent(rt, { studentKey }));
  const courses = arr(student?.courses).map((c) => str(c.course_name)).filter(Boolean);
  const books: StructureBook[] = [];
  const unresolvedCourses: string[] = [];
  for (const name of courses) {
    const b = resolveStructureBook(name);
    if (!b) unresolvedCourses.push(name);
    else if (!books.some((x) => x.book === b.book)) books.push(b);
  }
  const pastDates = Array.from({ length: DR_WINDOW_DAYS }, (_, i) => addDays(date, -(DR_WINDOW_DAYS - i)));
  const dr = await readers.readDailyRecord(rt, { studentKey, dates: [...pastDates, date], forWrite: true });
  lmsCalls += dr.cache.lmsCalls;
  let records = arr(dr.data.records);
  const pre = await optional('prestudy', () => readers.readPrestudy(rt, { studentKey, status: 'completed' } as Parameters<typeof readPrestudy>[1]));
  const prestudyChecked = prestudyCheckedOn(arr(pre?.completed), date);

  // Clinics saved on the date: the lesson ledger (lesson apply stages), the gated-write ledger and the reprint cache.
  const reprintRoot = opts.reprintRoot === undefined ? DEFAULT_CLINIC_REPRINT_ROOT : opts.reprintRoot;
  const clinics: DraftClinic[] = [];
  const stages = readLessonStages(opts.lessonApprovalsDir ?? null, studentKey, date);
  for (const s of stages) {
    for (const c of s.clinics) {
      if ((c.status === 'saved' || c.status === 'already_saved') && !clinics.some((x) => x.testingNo === c.testingNo)) {
        clinics.push({ testingNo: c.testingNo, savedAt: date, attemptId: c.attemptId ?? null, confirmedItems: c.confirmedItems ?? reprintSimilarCount(reprintRoot, c.attemptId ?? null), source: 'lesson_apply' });
      }
    }
  }
  const clinicked = readClinicked(studentKey, opts.ledgerPath === undefined ? DEFAULT_GATED_LEDGER_PATH : opts.ledgerPath, reprintRoot);
  for (const [testingNo, c] of clinicked) {
    if (!c || seoulDate(Date.parse(c.at)) !== date || clinics.some((x) => x.testingNo === testingNo)) continue;
    clinics.push({ testingNo, savedAt: c.at, attemptId: c.attemptId, confirmedItems: reprintSimilarCount(reprintRoot, c.attemptId), source: c.source });
  }
  const givenDt: DraftGivenDt[] = [];
  for (const s of stages) {
    for (const d of s.dtSources) {
      if (d.printCase !== 'student_paper') continue;
      const m = /(\d+-\d+-\d+)/.exec(d.label);
      if (!m || givenDt.some((g) => g.paperNo === d.paperNo)) continue;
      givenDt.push({ section: m[1]!, variant: /발전/.test(d.label) ? '발전' : /심화/.test(d.label) ? '심화' : 'basic', paperNo: d.paperNo, paperCode: d.paperCode });
    }
  }

  // The record itself, last: one fresh login reads the row, its six fields, its wire digest and the LMS's previous record.
  const read = await journal(rt, 'read', async (s) => {
    const who = await s.resolveStudent({ studentKey });
    if (!who.studentName) return refuse('no_data', 'student_name_unavailable', ['getStudentList'], 'The roster does not name this student; the record cannot be selected.');
    return s.read(studentKey, who.studentName, date);
  });
  lmsCalls += read.lmsCalls;
  const observation = read.value;
  let previousLesson = findPreviousLesson(records, date);
  const lmsPrev = observation.previous;
  if (lmsPrev && lmsPrev.lessonDate < pastDates[0]! && !previousLesson) {
    // The LMS pairs a record older than the window and the window holds no lesson: read every date from the paired one up to the
    // window (14 dates a read), so no lesson between them is missed. A gap longer than PAIRING_MAX_GAP_DAYS is not read, and the
    // field stays unconfirmed.
    const gap: string[] = [];
    for (let d = lmsPrev.lessonDate; d < pastDates[0]!; d = addDays(d, 1)) gap.push(d);
    if (gap.length <= PAIRING_MAX_GAP_DAYS) {
      for (let i = 0; i < gap.length; i += 14) {
        const older = await readers.readDailyRecord(rt, { studentKey, dates: gap.slice(i, i + 14), forWrite: true });
        lmsCalls += older.cache.lmsCalls;
        records = [...records, ...arr(older.data.records)];
      }
      previousLesson = findPreviousLesson(records, date);
    } else {
      unavailable.push('pairing_gap:' + gap.length + '_days');
    }
  }

  const facts: DraftFacts = { date, books, unresolvedCourses, attempts, clinics, givenDt, prestudyChecked };
  const todays = attempts.filter((a) => a.takenDate === date);
  return buildDailyRecordDraft({
    nowMs,
    date,
    studentKey,
    observation,
    previousLesson,
    facts,
    notes,
    lmsCalls,
    unavailable,
    factsView: {
      books: books.map((b) => ({ book: b.book, bookDisplay: b.bookDisplay?.text ?? null })),
      attemptsOfTheDay: todays.map((a) => ({ testingNo: a.testingNo, title: a.title, score: a.score, itemCount: a.itemCount, wrongOrdinals: a.wrongOrdinals })),
      clinicsOfTheDay: clinics,
      dtPapersGiven: givenDt,
      prestudyChecked,
    },
  });
}

// ---- files ------------------------------------------------------------------------------------------------------

export function loadDailyRecordDraft(path: string): DailyRecordDraft {
  let plan: DailyRecordDraft;
  try {
    plan = JSON.parse(readFileSync(path, 'utf8')) as DailyRecordDraft;
  } catch {
    return refuse('invalid_input', 'dailyrecord_plan_invalid', [path], 'The plan file cannot be read as JSON.');
  }
  if (plan?.schema !== DRAFT_SCHEMA || !Array.isArray(plan.changes) || !KEY_DIGITS.test(str(plan.student?.studentKey)) || !plan.target || !plan.before) {
    refuse('invalid_input', 'dailyrecord_plan_invalid', [path], 'Not an edu-ops dailyrecord draft (edu-ops.dailyrecord-draft/1).');
  }
  return plan;
}

/** Every refusal of the approval before any LMS request: sha form, sha of the plan, expiry, validators, an empty change set. */
export function verifyDraftApproval(plan: DailyRecordDraft, approve: string, nowMs: number): void {
  if (!/^[a-f0-9]{64}$/.test(approve)) refuse('invalid_input', 'user_approval_required', ['--approve'], 'Pass --approve <planSha256> as the teacher approved it.');
  const sha = draftSha256(plan);
  if (sha !== plan.planSha256 || approve !== sha) refuse('invalid_input', 'approval_plan_mismatch', ['--approve', '--plan'], 'The approved sha does not match the plan; draft again and ask again.');
  if (!(nowMs <= Date.parse(plan.expiresAt))) refuse('invalid_input', 'approval_expired', ['--plan'], 'The G3 approval is older than 15 minutes; draft again and ask again.');
  for (const c of plan.changes) {
    if (!(DAILYRECORD_FIELDS as readonly string[]).includes(c.field) || typeof c.after !== 'string' || typeof c.before !== 'string' || !KEY_DIGITS.test(c.effectRecordKey)) {
      refuse('invalid_input', 'dailyrecord_plan_invalid', ['changes'], 'A change of the plan is malformed.');
    }
    const want = c.field === 'previousHomeworkAssessment' ? plan.target.previousRecordKey : plan.target.recordKey;
    if (c.effectRecordKey !== want || plan.before[c.field] !== c.before) refuse('invalid_input', 'dailyrecord_plan_invalid', ['changes', c.field], 'A change does not match the record the plan read.');
  }
  const report = validateDraftChanges(plan);
  if (!report.ok) {
    throw new EduOpsError(2, 'invalid_input', 'dailyrecord_rules_failed', [...new Set(report.violations.filter((x) => x.severity === 'error').map((x) => x.rule))], 'The plan breaks writing rules; fix the notes and draft again (edu-ops dailyrecord check --file <plan>).');
  }
  if (!plan.changes.length) refuse('invalid_input', 'dailyrecord_no_change', ['changes'], 'The plan changes nothing; there is nothing to save.');
}

// ---- single-use approval and the attempt ledger -----------------------------------------------------------------

/**
 * The G3 ledger lives in one canonical directory of the worker store, whatever --store-dir says: <worker store>/edu-ops-dailyrecord
 * with approvals/<planSha256>.json (single use) and attempts/<studentKey>-<field>-<effectRecordKey>.json. An attempt is keyed by the
 * physical record field it writes, not by the lesson date it was reached through (as the legacy MCP's unresolvedOnField,
 * academy-mcp src/dailyrecord-workflow.ts): previousHomeworkAssessment by its effect record (the LMS's previous record), every other
 * field by the row's record. An open attempt is a save whose effect is not settled; every apply that would write the same record
 * field refuses while it is open, and so does an open dispatch of the legacy MCP workflow store (read only). The legacy save reads
 * these G3 attempts too (academy-mcp src/g3-attempt-ledger.ts), so neither path passes the other's open attempt.
 */
export const DAILYRECORD_LEDGER_ROOT = join(DEFAULT_WORKER_STORE_DIR, 'edu-ops-dailyrecord');
/** The legacy MCP DailyRecord workflow store (dailyrecord-server.ts nativeDefaultStore). */
export const LEGACY_WORKFLOW_STORE = nativeOwnerArtifactsRoot + 'dailyrecord-workflow';
export const DAILYRECORD_ATTEMPT_SCHEMA = 'edu-ops.dailyrecord-attempt/2' as const;
export const DAILYRECORD_RESOLUTION_SCHEMA = 'edu-ops.dailyrecord-resolution/1' as const;
const approvalsDirOf = (root: string) => join(root, 'approvals');
const attemptsDirOf = (root: string) => join(root, 'attempts');
export const attemptPath = (root: string, studentKey: string, field: string, effectRecordKey: string) => join(attemptsDirOf(root), studentKey + '-' + field + '-' + effectRecordKey + '.json');

interface DailyRecordApprovalRecord {
  schema: typeof DAILYRECORD_APPROVAL_SCHEMA;
  planSha256: string;
  studentKey: string;
  date: string;
  consumedAt: string;
  status: 'started' | 'saved' | 'unverified' | 'not_saved' | 'reconciled';
  answer?: Record<string, unknown>;
  reconcile?: Record<string, unknown>;
}
export interface DailyRecordAttempt {
  schema: typeof DAILYRECORD_ATTEMPT_SCHEMA;
  studentKey: string;
  field: DailyRecordField;
  effectRecordKey: string;
  /** The lesson date the plan was drafted for and the date of the effect record (the LMS's previous date for the homework grade). */
  lessonDate: string;
  effectDate: string;
  planSha256: string;
  before: string;
  after: string;
  /** The write's transport as far as known: returned, uncertain, or not yet dispatched (open before the first request). */
  transport: 'returned' | 'uncertain' | 'pending';
  status: 'open' | 'settled';
  outcome?: string;
  basis?: 'readback_new_value' | 'readback_after_returned_transport' | 'teacher_resolution';
  openedAt: string;
  settledAt?: string;
}
function writeRecord(path: string, record: object): void {
  const tmp = path + '.' + process.pid + '-' + Math.random().toString(16).slice(2, 10) + '.tmp';
  writeNewFile(tmp, JSON.stringify(record) + '\n');
  renameSync(tmp, path);
}
function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}
const effectOf = (plan: DailyRecordDraft, c: DraftChange) => ({
  effectRecordKey: c.effectRecordKey,
  effectDate: c.field === 'previousHomeworkAssessment' ? plan.pairing?.lms?.lessonDate ?? plan.date : plan.date,
});
/** Open G3 attempts on these record fields (any lesson date, any plan). An unreadable attempt file counts as open. */
export function openAttempts(root: string, studentKey: string, targets: readonly { field: string; effectRecordKey: string }[]): string[] {
  return targets.filter((t) => {
    const p = attemptPath(root, studentKey, t.field, t.effectRecordKey);
    if (!existsSync(p)) return false;
    const a = readJson<DailyRecordAttempt>(p);
    return !a || a.status !== 'settled';
  }).map((t) => t.field);
}
/**
 * Open dispatches of the legacy MCP workflow store on these record fields, through its own unresolvedOnField (any request, any lesson
 * date), over a read-only view of the store's files: nothing is created (the store's constructor would make its directories). A store
 * root that does not exist has no execution; any other error (EACCES, a malformed record, a root that is not a directory) refuses
 * legacy_ledger_unreadable, never passes as "no open dispatch".
 */
export function legacyOpenAttempts(storeRoot: string | null, teacherKey: string, studentKey: string, date: string, targets: readonly { field: string; effectRecordKey: string }[]): string[] {
  if (!storeRoot) return [];
  const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
  try {
    statSync(storeRoot);
  } catch (error) {
    if (code(error) === 'ENOENT') return [];
    return refuse('permission_block', 'legacy_ledger_unreadable', ['legacy_store'], 'The legacy DailyRecord workflow store cannot be read; run apply through edu-ops (the uid 10000 worker). Nothing was written.');
  }
  const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
  const view = {
    ledger(group: string): string[] {
      const dir = join(storeRoot, 'ledger', sha(group));
      let names: string[];
      try {
        names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
      } catch (error) {
        if (code(error) === 'ENOENT') return [];
        throw error;
      }
      return names.map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')) as { group: string; key: string }).filter((e) => e.group === group).map((e) => e.key).sort();
    },
    get(kind: string, id: string): unknown {
      let text: string;
      try {
        text = readFileSync(join(storeRoot, kind, sha(kind + '\n' + id) + '.json'), 'utf8');
      } catch (error) {
        if (code(error) === 'ENOENT') return null;
        throw error;
      }
      const parsed = JSON.parse(text) as { kind: unknown; id: unknown; record: unknown };
      if (parsed.kind !== kind || parsed.id !== id) throw new Error('workflow_store_record_identity_conflict');
      return parsed.record;
    },
  };
  const scope = { sourceNamespace: 'academy.lms.dayrecord', teacherId: teacherKey, studentId: studentKey, lessonDate: date };
  try {
    return targets.filter((t) => unresolvedOnField(view as unknown as DailyRecordWorkflowStore, scope, t.field as never, t.effectRecordKey).length > 0).map((t) => t.field);
  } catch {
    return refuse('permission_block', 'legacy_ledger_unreadable', ['legacy_store'], 'The legacy DailyRecord workflow store cannot be read; run apply through edu-ops (the uid 10000 worker). Nothing was written.');
  }
}

// ---- apply ----------------------------------------------------------------------------------------------------------

export interface ApplyOptions {
  journal?: JournalOpener;
  /** The canonical G3 ledger root (DAILYRECORD_LEDGER_ROOT); tests pass their own. */
  ledgerRoot: string;
  /** The legacy MCP workflow store read for open dispatches (LEGACY_WORKFLOW_STORE); null: not read (tests). */
  legacyStore?: string | null;
  now?: () => number;
}
export interface FieldOutcome {
  field: DailyRecordField;
  status: JournalFieldResult['status'] | 'approval_expired' | 'approval_rejected';
  transport: string;
  readback: 'match' | 'mismatch' | 'record_mismatch' | 'unread';
}

const memoryCommand = (plan: DailyRecordDraft, observedAt: string): string =>
  'EDU_ACADEMY_SESSION="$CLAUDE_CODE_SESSION_ID" edu-academy-memory observed <slug> dailyrecord ' + plan.date + ' --at ' + observedAt.slice(0, 19) + 'Z --summary "<what the saved record says>" --tool edu-ops --record ' + plan.target.recordKey;
const alimtalkCommand = (plan: DailyRecordDraft): string => 'edu-ops alimtalk plan --date ' + plan.date + ' --student ' + plan.student.studentKey + ' --out <plan file>';
/** The record a field of this observation is written to: the row's record, or the LMS's previous record for the homework grade. */
const effectIn = (obs: JournalObservation, field: string): string | null => (field === 'previousHomeworkAssessment' ? obs.previous?.recordKey ?? null : obs.target.recordKey);

export async function runDailyRecordApply(rt: ReaderRuntime, plan: DailyRecordDraft, approve: string, opts: ApplyOptions): Promise<Record<string, unknown>> {
  const journal = opts.journal ?? openLmsJournal;
  const clock = opts.now ?? Date.now;
  const nowIso = new Date(clock()).toISOString();
  const studentKey = plan.student.studentKey;
  const root = opts.ledgerRoot;
  try {
    mkdirSync(approvalsDirOf(root), { recursive: true, mode: 0o700 });
    mkdirSync(attemptsDirOf(root), { recursive: true, mode: 0o700 });
  } catch {
    return refuse('permission_block', 'dailyrecord_ledger_unavailable', ['ledger'], 'The canonical G3 ledger cannot be written; run apply through edu-ops (the uid 10000 worker). Nothing was written.');
  }
  const claimPath = join(approvalsDirOf(root), plan.planSha256 + '.json');
  const record: DailyRecordApprovalRecord = { schema: DAILYRECORD_APPROVAL_SCHEMA, planSha256: plan.planSha256, studentKey, date: plan.date, consumedAt: nowIso, status: 'started' };
  try {
    writeNewFile(claimPath, JSON.stringify(record) + '\n');
  } catch (error) {
    if (!(error instanceof EduOpsError && error.reasonCode === 'output_exists')) throw error;
    const prior = readJson<DailyRecordApprovalRecord>(claimPath);
    if (prior && (prior.status === 'saved' || prior.status === 'not_saved') && prior.answer) {
      return { ...prior.answer, lmsWrites: 0, approval: { planSha256: plan.planSha256, consumedAt: prior.consumedAt, replay: true } };
    }
    return refuse('invalid_input', 'approval_already_used', ['approvals/' + plan.planSha256], 'This G3 approval was consumed by a run whose save is not settled; run edu-ops dailyrecord reconcile --plan <file> (read-only) and never apply it again.');
  }
  const release = () => {
    try {
      unlinkSync(claimPath);
    } catch {
      /* already gone */
    }
  };
  // Any plan, any lesson date: an open attempt on the same record field, in G3's ledger or the legacy MCP store, refuses before any LMS request.
  const targets = plan.changes.map((c) => ({ field: c.field, effectRecordKey: c.effectRecordKey }));
  let blocked: string[];
  try {
    blocked = [...new Set([...openAttempts(root, studentKey, targets), ...legacyOpenAttempts(opts.legacyStore ?? null, rt.principal.teacherKey, studentKey, plan.date, targets)])];
  } catch (error) {
    // A pre-check refusal (an unreadable ledger) dispatched nothing: the approval stays usable.
    release();
    throw error;
  }
  if (blocked.length) {
    release();
    return refuse('invalid_input', 'dailyrecord_attempt_unsettled', blocked, 'An earlier save of these record fields is not settled; settle it first (edu-ops dailyrecord reconcile, or the legacy reconcile for a legacy dispatch). Nothing was written.');
  }
  const attemptFile = (c: DraftChange) => attemptPath(root, studentKey, c.field, c.effectRecordKey);
  const attempt = (c: DraftChange, over: Partial<DailyRecordAttempt>): DailyRecordAttempt => ({
    schema: DAILYRECORD_ATTEMPT_SCHEMA, studentKey, field: c.field, ...effectOf(plan, c), lessonDate: plan.date, planSha256: plan.planSha256, before: c.before, after: c.after,
    transport: 'pending', status: 'open', openedAt: nowIso, ...over,
  });
  // Durable before the first LMS request: every planned record field is an open attempt until its outcome is known.
  for (const c of plan.changes) writeRecord(attemptFile(c), attempt(c, {}));
  const dropAttempt = (c: DraftChange) => {
    try {
      unlinkSync(attemptFile(c));
    } catch {
      /* gone */
    }
  };
  const settle = (status: DailyRecordApprovalRecord['status'], answer: Record<string, unknown>) =>
    writeRecord(claimPath, { schema: DAILYRECORD_APPROVAL_SCHEMA, planSha256: plan.planSha256, studentKey, date: plan.date, consumedAt: nowIso, status, answer });

  type Inner = { kind: 'drift'; fields: string[] } | { kind: 'done'; results: JournalFieldResult[]; readback: JournalObservation | null };
  const consumed = new Set<string>();
  const rejected = new Map<string, 'approval_expired' | 'approval_rejected'>();
  let inner: { value: Inner; lmsCalls: number };
  try {
    inner = await journal(rt, 'write', async (s): Promise<Inner> => {
      const who = await s.resolveStudent({ studentKey });
      if (!who.studentName) return refuse('no_data', 'student_name_unavailable', ['getStudentList'], 'The roster does not name this student.');
      const fresh = await s.read(studentKey, who.studentName, plan.date);
      const drift: string[] = [];
      if (fresh.target.recordKey !== plan.target.recordKey) drift.push('recordKey');
      if ((fresh.previous?.recordKey ?? null) !== plan.target.previousRecordKey) drift.push('previousRecordKey');
      if (fresh.wireDigest !== plan.target.wireDigest) drift.push('wireDigest');
      for (const f of DAILYRECORD_FIELDS) if (fresh.fields[f] !== plan.before[f]) drift.push(f);
      if (drift.length) return { kind: 'drift', fields: drift };
      const approval: JournalApproval = {
        async consumeApproval(action) {
          // The clock is read again right before each field's approval is consumed: past expiresAt nothing more is written.
          if (!(clock() <= Date.parse(plan.expiresAt))) {
            rejected.set(action.field, 'approval_expired');
            return { status: 'rejected' };
          }
          const c = plan.changes.find((x) => x.field === action.field);
          if (!c || consumed.has(action.field) || action.target.studentKey !== studentKey || action.target.date !== plan.date || action.target.recordKey !== plan.target.recordKey
            || action.effectRecordKey !== c.effectRecordKey || action.before !== c.before || action.after !== c.after) {
            rejected.set(action.field, 'approval_rejected');
            return { status: 'rejected' };
          }
          consumed.add(action.field);
          return { status: 'verified', actionDigest: journalHttpActionDigest(action) };
        },
      };
      const patches = plan.changes.map((c) => ({ field: c.field, value: c.after, before: c.before, wireDigest: plan.target.wireDigest }));
      const results = await s.save(studentKey, who.studentName, plan.date, patches, approval);
      let readback: JournalObservation | null = null;
      try {
        readback = await s.read(studentKey, who.studentName, plan.date);
      } catch {
        readback = null;
      }
      return { kind: 'done', results, readback };
    });
  } catch (error) {
    for (const c of plan.changes) {
      if (!consumed.has(c.field)) dropAttempt(c);
      else writeRecord(attemptFile(c), attempt(c, { transport: 'uncertain' }));
    }
    if (!consumed.size) {
      release();
      throw error;
    }
    const answer = { status: 'unverified', planSha256: plan.planSha256, reasonCode: 'dailyrecord_save_unverified', fields: plan.changes.map((c) => ({ field: c.field, status: consumed.has(c.field) ? 'unresolved' : 'not_attempted' })), automaticRetryAllowed: false };
    settle('unverified', answer);
    return answer;
  }
  if (inner.value.kind === 'drift') {
    for (const c of plan.changes) dropAttempt(c);
    release();
    return refuse('invalid_input', 'dailyrecord_drift', inner.value.fields, 'The record changed since the draft; draft again (fresh read) and ask the teacher again. Nothing was written.');
  }
  const { results, readback } = inner.value;
  // The final readback must name the record the plan wrote (and, for the homework grade, the same effect record): another record with
  // the same text is no proof of this save.
  const sameRecord = (field: string): boolean => Boolean(readback && readback.target.recordKey === plan.target.recordKey && effectIn(readback, field) === plan.changes.find((c) => c.field === field)?.effectRecordKey);
  const outcomes: FieldOutcome[] = results.map((r) => {
    const c = plan.changes.find((x) => x.field === r.field)!;
    // A field whose approval was refused was never written (the backend reports the refusal as unresolved; it is not).
    const status = rejected.get(r.field) ?? r.status;
    const rb: FieldOutcome['readback'] = !readback ? 'unread' : !sameRecord(r.field) ? 'record_mismatch' : readback.fields[r.field] === c.after ? 'match' : 'mismatch';
    return { field: r.field, status, transport: rejected.has(r.field) ? 'not_invoked' : r.transport ?? 'not_invoked', readback: rb };
  });
  for (const o of outcomes) {
    const c = plan.changes.find((x) => x.field === o.field)!;
    const transport = o.transport === 'returned' ? 'returned' : 'uncertain';
    if (!consumed.has(o.field)) dropAttempt(c);
    else if ((o.status === 'persisted' || o.status === 'noop') && o.readback === 'match') writeRecord(attemptFile(c), attempt(c, { transport, status: 'settled', outcome: 'persisted', basis: 'readback_new_value', settledAt: new Date(clock()).toISOString() }));
    else if (o.status === 'not_persisted' && transport === 'returned' && o.readback === 'mismatch' && readback!.fields[o.field] === c.before) writeRecord(attemptFile(c), attempt(c, { transport, status: 'settled', outcome: 'not_persisted', basis: 'readback_after_returned_transport', settledAt: new Date(clock()).toISOString() }));
    else writeRecord(attemptFile(c), attempt(c, { transport }));
    // anything else stays open: the effect is unknown until reconcile reads it or the teacher resolves it.
  }
  const untouched = readback ? DAILYRECORD_FIELDS.filter((f) => !plan.changes.some((c) => c.field === f)).filter((f) => readback.fields[f] !== plan.before[f]) : [];
  const writes = consumed.size;
  const expired = [...rejected.values()].includes('approval_expired');
  const recordMismatch = outcomes.some((o) => o.readback === 'record_mismatch');
  const allSaved = results.length === plan.changes.length && outcomes.every((o) => (o.status === 'persisted' || o.status === 'noop') && o.readback === 'match') && untouched.length === 0;
  const beforeDrift = results.some((r) => r.status === 'before_drift');
  const status = allSaved ? 'saved' : writes === 0 ? 'not_saved' : 'unverified';
  const answer: Record<string, unknown> = {
    status,
    gate: 'G3',
    planSha256: plan.planSha256,
    date: plan.date,
    studentKey,
    recordKey: plan.target.recordKey,
    fields: outcomes,
    ...(untouched.length ? { unchangedFieldsChanged: untouched } : {}),
    readback: readback ? { observedAt: readback.observedAt, allFieldsMatch: allSaved, sameRecord: !recordMismatch } : { observedAt: null, allFieldsMatch: false, sameRecord: false },
    lmsWrites: writes,
    lmsCalls: inner.lmsCalls,
    approval: { planSha256: plan.planSha256, consumedAt: nowIso, replay: false },
    automaticRetryAllowed: false,
    ...(status === 'saved'
      ? { memory: memoryCommand(plan, readback!.observedAt), next: { gate: 'G4', command: alimtalkCommand(plan), note: 'G4 is its own approval: edu-ops alimtalk plan, then alimtalk send --approve <its planSha256>. Nothing is sent by this command.' } }
      : status === 'not_saved'
        ? { reasonCode: expired ? 'approval_expired' : beforeDrift ? 'dailyrecord_drift' : 'dailyrecord_not_saved', nextAction: 'Nothing was written; draft again and ask the teacher again.' }
        : { reasonCode: recordMismatch ? 'dailyrecord_readback_record_mismatch' : expired ? 'approval_expired_during_save' : 'dailyrecord_save_unverified', nextAction: 'Run edu-ops dailyrecord reconcile --plan <file> (read-only). Never apply this plan again.' }),
  };
  settle(status === 'saved' ? 'saved' : status === 'not_saved' ? 'not_saved' : 'unverified', answer);
  return answer;
}

// ---- reconcile ---------------------------------------------------------------------------------------------------------

export type ReconcileOutcome = 'persisted' | 'not_persisted' | 'conflict' | 'unsettled' | 'settled_before';
export interface ReconcileField {
  field: DailyRecordField;
  outcome: ReconcileOutcome;
  reason?: string;
  /** For an unsettled field: the sha the teacher approves with dailyrecord reconcile --resolve <field> --teacher-confirmed <outcome>. */
  resolutionSha256?: string;
}
export interface ReconcileOptions {
  journal?: JournalOpener;
  ledgerRoot: string;
  now?: () => number;
  /** The teacher's explicit resolution of one unsettled field (no LMS request). */
  resolve?: { field: string; outcome: string; approve: string };
}
export const resolutionSha256 = (planSha256: string, field: string, effectRecordKey: string, observedAt: string, reason: string): string =>
  sha256Hex(stableJson({ schema: DAILYRECORD_RESOLUTION_SCHEMA, planSha256, field, effectRecordKey, observedAt, reason }));

/**
 * Read-only reconcile of a plan's attempts (never an LMS write, never an automatic settlement of an unknown effect):
 * - the row of the lesson date is read, and a field is classified only when that row still shows the attempt's record (its own record,
 *   or for the homework grade the previous record the LMS pairs it with); when it names another record the field stays unsettled;
 * - the new value settles it (persisted); the old value settles it (not_persisted) only after a returned transport; after an uncertain
 *   transport the old value proves nothing, as in the legacy reconcile (academy-mcp src/dailyrecord.ts), and the field stays open;
 * - a field that stays open carries a resolutionSha256; the teacher's word settles it only through
 *   "dailyrecord reconcile --plan f --resolve <field> --teacher-confirmed persisted|not_persisted --approve <that sha>".
 */
export async function runDailyRecordReconcile(rt: ReaderRuntime, plan: DailyRecordDraft, opts: ReconcileOptions): Promise<Record<string, unknown>> {
  const journal = opts.journal ?? openLmsJournal;
  const clock = opts.now ?? Date.now;
  const studentKey = plan.student.studentKey;
  const approvalPath = join(approvalsDirOf(opts.ledgerRoot), plan.planSha256 + '.json');
  const attemptOf = (c: DraftChange) => readJson<DailyRecordAttempt>(attemptPath(opts.ledgerRoot, studentKey, c.field, c.effectRecordKey));

  if (opts.resolve) {
    // The teacher's explicit resolution: no LMS request; the sha must be one the last reconcile printed for this unsettled field.
    const { field, outcome, approve } = opts.resolve;
    if (outcome !== 'persisted' && outcome !== 'not_persisted') refuse('invalid_input', 'resolution_outcome_invalid', ['--teacher-confirmed'], 'Use --teacher-confirmed persisted|not_persisted.');
    const c = plan.changes.find((x) => x.field === field);
    if (!c) return refuse('invalid_input', 'resolution_field_not_planned', ['--resolve'], 'The field is not a change of this plan.');
    const last = readJson<DailyRecordApprovalRecord>(approvalPath)?.reconcile as { fields?: ReconcileField[] } | undefined;
    const want = last?.fields?.find((f) => f.field === field)?.resolutionSha256;
    if (!want || !/^[a-f0-9]{64}$/.test(approve) || approve !== want) return refuse('invalid_input', 'resolution_approval_mismatch', ['--approve'], 'Run dailyrecord reconcile --plan <file> first and pass the resolutionSha256 it printed for this field, as the teacher approved it.');
    const p = attemptPath(opts.ledgerRoot, studentKey, c.field, c.effectRecordKey);
    const a = readJson<DailyRecordAttempt>(p);
    if (!a || a.status === 'settled' || a.planSha256 !== plan.planSha256) return refuse('invalid_input', 'resolution_attempt_not_open', ['attempts'], 'This plan has no open attempt on that field.');
    writeRecord(p, { ...a, status: 'settled', outcome: 'teacher_confirmed_' + outcome, basis: 'teacher_resolution', settledAt: new Date(clock()).toISOString(), resolutionSha256: approve });
    return { status: 'resolved', planSha256: plan.planSha256, field, outcome: 'teacher_confirmed_' + outcome, basis: 'teacher_resolution', lmsWrites: 0, lmsCalls: 0 };
  }

  const res = await journal(rt, 'read', async (s) => {
    const who = await s.resolveStudent({ studentKey });
    if (!who.studentName) return refuse('no_data', 'student_name_unavailable', ['getStudentList'], 'The roster does not name this student.');
    return { lesson: await s.read(studentKey, who.studentName, plan.date) };
  });
  const { lesson } = res.value;
  const recordDrift = lesson.target.recordKey !== plan.target.recordKey;
  const fields: ReconcileField[] = plan.changes.map((c) => {
    const a = attemptOf(c);
    if (a && a.status === 'settled' && a.planSha256 === plan.planSha256) return { field: c.field, outcome: 'settled_before', reason: a.outcome ?? 'settled' };
    const unsettled = (reason: string): ReconcileField => ({ field: c.field, outcome: 'unsettled', reason, resolutionSha256: resolutionSha256(plan.planSha256, c.field, c.effectRecordKey, lesson.observedAt, reason) });
    // Only the lesson row can show this record field: a text or code field is its own record, and the homework grade of record X is
    // shown on the row the LMS pairs with X (the row of X's own date pairs with an older record, so reading it proves nothing).
    const where = effectIn(lesson, c.field) === c.effectRecordKey ? lesson : null;
    if (!where) return unsettled(recordDrift ? 'record_drift' : 'effect_record_changed');
    const now = where.fields[c.field];
    if (now === c.after) return { field: c.field, outcome: 'persisted' };
    // After an uncertain transport an unchanged (or other) value proves nothing: the request may still land.
    // No open attempt of this plan: the field was never dispatched by it (its attempt was dropped before any write).
    const own = a && a.planSha256 === plan.planSha256 ? a : null;
    if (!own) return { field: c.field, outcome: now === c.before ? 'not_persisted' : 'conflict', reason: 'not_dispatched' };
    if (own.transport !== 'returned') return unsettled('uncertain_transport_value_not_new');
    return { field: c.field, outcome: now === c.before ? 'not_persisted' : 'conflict' };
  });
  for (const f of fields) {
    if (f.outcome === 'unsettled' || f.outcome === 'settled_before') continue;
    const c = plan.changes.find((x) => x.field === f.field)!;
    const p = attemptPath(opts.ledgerRoot, studentKey, c.field, c.effectRecordKey);
    const a = readJson<DailyRecordAttempt>(p);
    if (a && a.planSha256 === plan.planSha256 && a.status !== 'settled') {
      writeRecord(p, { ...a, status: 'settled', outcome: f.outcome, basis: f.outcome === 'persisted' ? 'readback_new_value' : 'readback_after_returned_transport', settledAt: new Date(clock()).toISOString() });
    }
  }
  const allPersisted = !recordDrift && fields.every((f) => f.outcome === 'persisted' || (f.outcome === 'settled_before' && f.reason === 'persisted'));
  const answer = {
    status: 'reconciled',
    planSha256: plan.planSha256,
    observedAt: lesson.observedAt,
    recordDrift,
    fields,
    lmsWrites: 0,
    lmsCalls: res.lmsCalls,
    nextAction: allPersisted
      ? 'Every field is saved: write the memory (' + memoryCommand(plan, lesson.observedAt) + ') and go on to G4: ' + alimtalkCommand(plan)
      : fields.some((f) => f.outcome === 'unsettled')
        ? 'Unsettled fields stay open and block new saves of their record field. Ask the teacher; on the teacher\'s explicit word run: edu-ops dailyrecord reconcile --plan <file> --resolve <field> --teacher-confirmed persisted|not_persisted --approve <its resolutionSha256>. Never settle it without that word.'
        : 'Tell the teacher which fields are not saved or conflict; a new save needs a new draft and a new approval.',
  };
  const prior = readJson<DailyRecordApprovalRecord>(approvalPath);
  if (prior) writeRecord(approvalPath, { ...prior, status: 'reconciled', reconcile: answer });
  return answer;
}

export function isDraftField(f: string): f is DailyRecordField {
  return (DAILYRECORD_FIELDS as readonly string[]).includes(f);
}
