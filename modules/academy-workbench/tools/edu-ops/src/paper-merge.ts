import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { paperLogoUrl } from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';
import {
  EXAM_DISPOSE_TYPES,
  type ExamDisposeType,
} from '../../edu-ops-pdf/src/pdf-verify.ts';
import { OWNER_UID } from './runner.ts';
import { refuse } from './types.ts';
import { classifyPaperHeader, type PaperKind } from './paper-kind.ts';

/**
 * Merged clinic & paper printing helpers (`edu-ops pdf merge`):
 * - Reads saved clinic reprint entries (`academy.clinic-reprint/1`) strictly read-only.
 * - Normalizes existing paper envelopes (`getTestExamList` / cached `paper:*` / local print JSON).
 * - Concatenates `exam_list` in exact caller order, skips `paper_type: 'answer'` entries,
 *   and renumbers `exam_no` sequentially `1..N`.
 * - Derives per-item section labels automatically across ALL book families from source titles / headers.
 * - Uses `ETestMaker.exe`'s dedicated native `exam_part` + `add_part` field (verified at PE `.text`
 *   `0x00417f51`, `0x004129c3`, `0x00420490`), with automatic `pat_name` prefix fallback on
 *   `sel_type === 'des'` items where `ETestMaker.exe` overwrites `exam_part` with `"서술형"` at `0x004180ef`.
 * - Computes count previews including the `multiply` x1 pattern-count rule (1 similar item per
 *   distinct wrong pattern `pat_no`, not 1 per wrong item).
 */

export const DEFAULT_CLINIC_REPRINT_ROOT =
  '/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint' as const;
export const CLINIC_REPRINT_SCHEMA = 'academy.clinic-reprint/1' as const;
export const CLINIC_REPRINT_MAX_BYTES = 8 * 1024 * 1024;
export const CLINIC_ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const MAX_MERGED_ITEMS = 500;
export const MAX_SECTION_LABEL_CHARS = 24;

export const CLINIC_MULTIPLY_X1_RULE =
  "Similar clinic 'multiply' x1 creates ONE similar item per distinct wrong pattern (pat_no), not one per wrong item.";

export const SECTION_STAMP_MODES = ['auto', 'exam_part', 'pat_name', 'both', 'none'] as const;
export type SectionStampMode = (typeof SECTION_STAMP_MODES)[number];

export const MERGE_VERSIONS = ['student', 'answer', 'both'] as const;
export type MergeVersion = (typeof MERGE_VERSIONS)[number];

export interface ClinicReprintEntry {
  schemaVersion: typeof CLINIC_REPRINT_SCHEMA;
  attemptId: string;
  kind: 'clinic' | 'book_incorrect';
  studentKey: string;
  scopeKey: string;
  keyNo: string;
  savedAt: string;
  expiresAt?: string;
  printList: Record<string, unknown>[];
}

export interface SectionLabelInput {
  testingName?: string | null;
  examsetTitle?: string | null;
  subTitle?: string | null;
  examsetType?: string | null;
  studentName?: string | null;
}

export interface MergeSourceInput {
  kind: 'clinic_attempt' | 'clinic_scope' | 'paper' | 'file';
  ref: string;
  sourceTestingNo?: string;
  paperNo?: string;
  studentKey?: string;
  /** Non-answer print items from this source (in order). */
  printItems: Record<string, unknown>[];
  /** Optional explicit testingName (e.g. from cached assessment result) for section label derivation. */
  testingName?: string;
  /** Optional cached source attempt scoring stats for count preview transparency. */
  sourceAttemptStats?: {
    wrongItemCount: number;
    distinctWrongPatCount: number;
  };
}

export interface MergePrintOptions {
  schoolKey: string;
  examDisposeType?: ExamDisposeType;
  examSpacer?: number;
  answerDisposeType?: ExamDisposeType;
  answerSpacer?: number;
  addAnswer?: 0 | 1;
  addExplain?: 0 | 1;
  addPat?: 0 | 1;
  addCode?: 0 | 1;
  addDifficulty?: 0 | 1;
  addPart?: 0 | 1;
  createAnswer?: 0 | 1;
  sectionStamp?: SectionStampMode;
  title?: string;
  subTitle?: string;
  answerTitle?: string;
  studentName?: string;
  /**
   * A merge of several sources takes clinic papers only (saved clinic reprints, or files whose print items are clinic papers).
   * With this flag a non-clinic paper (a book section paper) may join; a DT/ZT paper never does (R12a).
   */
  allowPaperSources?: boolean;
  /**
   * Labels from the book structure (`paper-labels.ts`): the default title and sub_title, and one badge per item chosen by its
   * `pat_no` (an item with no entry prints no badge). Replaces the derived section label; `title` / `subTitle` still win.
   */
  bookLabels?: { book: string; title: string; subTitle: string; badgeByPat: Record<string, string>; unbadgedItems: number; warnings: string[] };
}

/** `paper_type` values of the clinic print items the LMS answers (similar, advance and wrong-note papers). */
export const CLINIC_PAPER_TYPES: ReadonlySet<string> = new Set(['similar', 'advance', 'incorrect']);

const itemText = (item: Record<string, unknown>, key: string): string => (typeof item[key] === 'string' ? (item[key] as string) : '');

/** True when a print item is an original DT/ZT paper (its codes answer 1:1 in the LMS, so it is printed per paper, never merged). */
export function isDtZtPrintItem(item: Record<string, unknown>): boolean {
  return /DT\s*\/\s*ZT/i.test(`${itemText(item, 'examset_type')} ${itemText(item, 'examset_title')} ${itemText(item, 'sub_title')}`);
}

/** A clinic source: a saved clinic reprint, or a source whose every printable item is a clinic paper (`paper_type` similar/advance/incorrect). */
export function isClinicMergeSource(src: Pick<MergeSourceInput, 'kind' | 'printItems'>): boolean {
  if (src.kind === 'clinic_attempt' || src.kind === 'clinic_scope') return true;
  const printable = src.printItems.filter((i) => i.paper_type !== 'answer');
  return printable.length > 0 && printable.every((i) => CLINIC_PAPER_TYPES.has(String(i.paper_type)));
}

export interface MergeSourceSummary {
  index: number;
  kind: MergeSourceInput['kind'];
  ref: string;
  sourceTestingNo: string | null;
  paperNo: string | null;
  derivedLabel: string;
  /** A source of kind `paper`: the kind of that paper from its header (`paper-kind.ts`); a book-linked paper is not the academy-server print. */
  paperKind?: PaperKind;
  itemCount: number;
  distinctPatCount: number;
  bySelType: { obj: number; sbj: number; des: number };
  desFallbackCount: number;
  sourceWrongItemCount?: number;
  sourceWrongDistinctPatCount?: number;
  expectedMultiplyX1Count?: number;
}

export interface MergeCountPreview {
  totalItems: number;
  distinctPatCount: number;
  bySelType: { obj: number; sbj: number; des: number };
  sectionStampMode: SectionStampMode;
  nativeFieldUsed: 'exam_part' | 'pat_name' | 'both' | 'none';
  desItemsUsingPatNameFallback: number;
  estimatedPages: {
    d2: number;
    d4: number;
    d6: number;
    line: null;
  };
  clinicMultiplyRule: string;
  sources: MergeSourceSummary[];
  /** Present with `--book-labels`: the book the labels come from and what could not be labelled. */
  bookLabels?: { book: string; unbadgedItems: number; warnings: string[] };
}

export interface MergedPrintBundle {
  studentItem: Record<string, unknown>;
  answerItem: Record<string, unknown>;
  preview: MergeCountPreview;
}

export interface AttemptClinicCountPreview {
  testingNo: string;
  wrongItemCount: number;
  distinctWrongPatCount: number;
  multiply: number;
  expectedSimilarItems: number;
  rule: string;
  summary: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const allowedReprintUid = (uid: number): boolean => {
  const cur = process.getuid?.();
  if (cur === undefined) return true;
  return uid === cur || (cur === 0 && uid === OWNER_UID);
};

function assertQualifiedReprintRoot(root: string): void {
  if (!root || !isAbsolute(root) || resolve(root) !== root || root.includes('\0')) {
    refuse(
      'invalid_input',
      'clinic_reprint_unqualified',
      ['reprintRoot'],
      'Reprint root must be an absolute canonical directory path.',
    );
  }
  let st;
  try {
    st = lstatSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      refuse('no_data', 'clinic_reprint_not_found', ['reprintRoot'], 'Clinic reprint cache directory not found.');
    }
    refuse('system_error', 'clinic_reprint_unqualified', ['reprintRoot'], 'Cannot inspect clinic reprint directory.');
  }
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (st.mode & 0o077) !== 0 ||
    !allowedReprintUid(st.uid) ||
    realpathSync(root) !== root
  ) {
    refuse(
      'permission_block',
      'clinic_reprint_unqualified',
      ['reprintRoot'],
      'Clinic reprint cache directory must be owner-private (0700) with no symlinks.',
    );
  }
}

/**
 * Reads one saved clinic reprint entry (`academy.clinic-reprint/1`) strictly read-only (`O_RDONLY|O_NOFOLLOW`).
 * Never writes to or modifies the reprint directory.
 */
export function loadClinicReprintReadOnly(root: string, attemptId: string): ClinicReprintEntry {
  if (!CLINIC_ATTEMPT_ID_RE.test(attemptId)) {
    refuse('invalid_input', 'clinic_reprint_not_found', ['attemptId'], 'Invalid clinic attemptId format.');
  }
  assertQualifiedReprintRoot(root);
  const path = resolve(root, `${attemptId}.json`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      refuse('no_data', 'clinic_reprint_not_found', ['attemptId'], `Clinic reprint ${attemptId} not found.`);
    }
    refuse('system_error', 'clinic_reprint_unqualified', ['attemptId'], 'Cannot open clinic reprint file.');
  }
  let raw: string;
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      (file.mode & 0o077) !== 0 ||
      !allowedReprintUid(file.uid) ||
      file.size > CLINIC_REPRINT_MAX_BYTES
    ) {
      refuse(
        'permission_block',
        'clinic_reprint_unqualified',
        ['attemptId'],
        'Clinic reprint file failed owner/mode/size verification.',
      );
    }
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('parser_drift', 'clinic_reprint_unqualified', ['attemptId'], 'Clinic reprint file is not valid JSON.');
  }
  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== CLINIC_REPRINT_SCHEMA ||
    parsed.attemptId !== attemptId ||
    (parsed.kind !== 'clinic' && parsed.kind !== 'book_incorrect') ||
    typeof parsed.studentKey !== 'string' ||
    typeof parsed.scopeKey !== 'string' ||
    typeof parsed.keyNo !== 'string' ||
    typeof parsed.savedAt !== 'string' ||
    !Array.isArray(parsed.printList) ||
    parsed.printList.length === 0 ||
    parsed.printList.length > 64 ||
    !parsed.printList.every(isRecord)
  ) {
    refuse('parser_drift', 'clinic_reprint_unqualified', ['attemptId'], 'Clinic reprint file failed schema checks.');
  }
  return parsed as unknown as ClinicReprintEntry;
}

/**
 * Finds the newest saved clinic reprint entry for `scopeKey = "clinic:<testingNo>"` (read-only).
 * When `studentKey` is omitted and entries for multiple students match the same `testingNo`, refuses `clinic_scope_ambiguous`.
 */
export function findClinicReprintByScopeReadOnly(
  root: string,
  scope: { testingNo: string; studentKey?: string },
): ClinicReprintEntry {
  if (!/^[1-9][0-9]{0,15}$/.test(scope.testingNo)) {
    refuse('invalid_input', 'testing_no_invalid', ['testingNo'], 'Source testingNo must be positive decimal digits.');
  }
  if (scope.studentKey !== undefined && !/^[1-9][0-9]{0,15}$/.test(scope.studentKey)) {
    refuse('invalid_input', 'student_key_invalid', ['studentKey'], 'studentKey must be positive decimal digits.');
  }
  assertQualifiedReprintRoot(root);
  const scopeKey = `clinic:${scope.testingNo}`;
  const matches: ClinicReprintEntry[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const attemptId = name.slice(0, -5);
    if (!CLINIC_ATTEMPT_ID_RE.test(attemptId)) continue;
    let entry: ClinicReprintEntry;
    try {
      entry = loadClinicReprintReadOnly(root, attemptId);
    } catch {
      continue;
    }
    if (entry.kind !== 'clinic' || entry.scopeKey !== scopeKey) continue;
    if (scope.studentKey !== undefined && entry.studentKey !== scope.studentKey) continue;
    matches.push(entry);
  }
  if (matches.length === 0) {
    refuse(
      'no_data',
      'clinic_paper_not_retained',
      ['scopeKey'],
      `No saved clinic reprint found for ${scopeKey}.`,
    );
  }
  const distinctStudents = new Set(matches.map((m) => m.studentKey));
  if (scope.studentKey === undefined && distinctStudents.size > 1) {
    refuse(
      'invalid_input',
      'clinic_scope_ambiguous',
      ['scopeKey', 'studentKey'],
      `Multiple students have saved clinics for ${scopeKey}; pass --student-key to disambiguate.`,
    );
  }
  matches.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
  return matches[0]!;
}

/** Strips trailing `" - <studentName>"` suffixes without touching math expressions or prose hyphenated topics. */
export function stripStudentSuffix(raw: string, studentName?: string | null): string {
  let text = raw.trim();
  if (!text) return '';
  const name = typeof studentName === 'string' ? studentName.trim() : '';
  if (name.length > 0 && text.endsWith(` - ${name}`)) {
    text = text.slice(0, text.length - name.length - 3).trim();
  }
  // LMS clinic & attempt titles append " - <2..5 Hangul syllable student name>" at the end.
  // Avoid stripping hyphenated math words like "- 수직선", "- 도형", "- 실생활", "- 대단원 총괄" when no student name follows.
  const KNOWN_TOPIC_SUFFIXES = new Set([
    '수직선',
    '도형',
    '실생활',
    '대단원 총괄',
    '대단원총괄',
    '비율',
    '단위',
    '수',
    '기본',
    '발전',
    '심화',
  ]);
  const m = /^(.*?)\s+-\s+([가-힣]{2,5})$/.exec(text);
  if (m && !KNOWN_TOPIC_SUFFIXES.has(m[2]!)) {
    text = m[1]!.trim();
  }
  return text;
}

const KNOWN_TEXTBOOK_KINDS = new Map<string, string>([
  ['필수예제', '필수예제'],
  ['유형다지기', '유형다지기'],
  ['실력쌓기', '실력쌓기'],
  ['실력다지기', '실력다지기'],
  ['실력올리기', '실력올리기'],
  ['만점도전', '만점도전'],
  ['대단원총괄평가', '대단원총괄'],
  ['대단원 총괄평가', '대단원총괄'],
  ['대단원 TEST', '대단원TEST'],
  ['대단원TEST', '대단원TEST'],
]);

function compactLabel(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_SECTION_LABEL_CHARS) return clean;
  return clean.slice(0, MAX_SECTION_LABEL_CHARS).trim();
}

function normalizeBookTag(raw: string): string {
  const b = raw.trim();
  if (b === '오일러-실전master' || b.startsWith('오일러-')) return '오일러';
  return b;
}

/**
 * Derives a compact, PII-free per-item section badge label for ALL Academy books and assessment families
 * from the source attempt's title (`testingName` / `sub_title`) or paper header (`examset_title`, `examset_type`, `sub_title`).
 */
export function deriveSectionLabel(input: SectionLabelInput): string {
  const rawPrimary = (input.testingName ?? input.subTitle ?? '').trim();
  const rawExamsetTitle = (input.examsetTitle ?? '').trim();
  const rawExamsetType = (input.examsetType ?? '').trim();

  let title = stripStudentSuffix(rawPrimary, input.studentName);
  const cleanExamsetTitle = stripStudentSuffix(rawExamsetTitle, input.studentName);

  // Paper headers from `getTestExamList` often put the kind in `examset_type` / `examset_title`
  // and `[가우스] 6-5 ...` (without `[실력쌓기]`) in `sub_title`. Combine them cleanly.
  if (title && !title.startsWith('[')) {
    if (rawExamsetType) {
      const effectiveKind =
        rawExamsetType === '단원평가' && /대단원\s*총괄/.test(cleanExamsetTitle + ' ' + title)
          ? '대단원총괄평가'
          : rawExamsetType;
      title = `[${effectiveKind}] ${title}`;
    }
  } else if (title.startsWith('[') && rawExamsetType) {
    const firstTag = /^\[([^\]]+)\]/.exec(title)?.[1]?.trim() ?? '';
    const isBookFirst = /^(가우스|다빈치|오일러|뉴턴|페르마|가우스플러스|22개정|15개정)/.test(firstTag);
    if (isBookFirst) {
      const effectiveKind =
        rawExamsetType === '단원평가' && /대단원\s*총괄/.test(cleanExamsetTitle + ' ' + title)
          ? '대단원총괄평가'
          : rawExamsetType;
      title = `[${effectiveKind}] ${title}`;
    }
  } else if (!title && cleanExamsetTitle) {
    title = cleanExamsetTitle;
  }

  if (!title) {
    return rawExamsetType ? compactLabel(rawExamsetType) : '클리닉';
  }

  // 1. Gauss Plus workbook: "[강아워크북평가] 3-3 [유형 19] 일차식의 덧셈과 뺄셈의 활용"
  const wbMatch = /^\[강아워크북평가\]\s*(.*)$/.exec(title);
  if (wbMatch) {
    const body = wbMatch[1]!.trim();
    const sec = /^(\d+-\d+(?:-\d+)?)/.exec(body)?.[1];
    const typeNo = /\[유형\s*(\d+)\]/.exec(body)?.[1];
    if (sec && typeNo) return compactLabel(`가우스플러스 ${sec} 유형${typeNo}`);
    if (sec) return compactLabel(`가우스플러스 ${sec}`);
    if (typeNo) return compactLabel(`가우스플러스 유형${typeNo}`);
    return '가우스플러스 워크북';
  }

  // 2. 학력인증평가: "[학력인증평가] [22개정] 중1-1학기 학기용(재시험용)"
  const certMatch = /^\[학력인증평가\]\s*(.*)$/.exec(title);
  if (certMatch) {
    const body = certMatch[1]!.replace(/^\[[^\]]*개정[^\]]*\]\s*/, '').trim();
    const gradeSem = /(초|중|고)\s*(\d+)\s*-\s*(\d+)/.exec(body);
    const retest = /재시험/.test(body) ? ' 재시험' : '';
    if (gradeSem) {
      return compactLabel(`학력인증 ${gradeSem[1]}${gradeSem[2]}-${gradeSem[3]}${retest}`);
    }
    return compactLabel(`학력인증${retest}`);
  }

  // 3. DT/ZT: "[DT/ZT] [발전] 2-4-4 ..." or "[DT/ZT] 1-5 ..." or "[DT/ZT] 2 정수와 유리수 대단원 총괄"
  const dtMatch = /^\[DT\/ZT\]\s*(.*)$/i.exec(title);
  if (dtMatch) {
    let body = dtMatch[1]!.trim();
    let subTag = '';
    const subTagMatch = /^\[(발전|기본|심화)\]\s*(.*)$/.exec(body);
    if (subTagMatch) {
      subTag = `${subTagMatch[1]!} `;
      body = subTagMatch[2]!.trim();
    }
    const rangeMatch = /^(\d+-\d+-\d+)[^~]*~(?:\d+-\d+-)?(\d+)/.exec(body);
    if (rangeMatch) {
      return compactLabel(`DT/ZT ${subTag}${rangeMatch[1]}~${rangeMatch[2]}`);
    }
    const secMatch = /^(\d+-\d+(?:-\d+)?)(?:\s+(.*))?$/.exec(body);
    if (secMatch) {
      // Keep the Korean subsection name after the number (teachers and students tell DT papers apart by it).
      const secName = (secMatch[2] ?? '').trim();
      return compactLabel(`DT/ZT ${subTag}${secMatch[1]}${secName ? ` ${secName}` : ''}`);
    }
    const unitMatch = /^(\d+)\s*(?:단원)?\s+/.exec(body);
    if (unitMatch && /대단원\s*총괄/.test(body)) {
      return compactLabel(`DT/ZT ${subTag}${unitMatch[1]}단원 총괄`);
    }
    if (unitMatch) {
      return compactLabel(`DT/ZT ${subTag}${unitMatch[1]}단원`);
    }
    return compactLabel(`DT/ZT ${subTag}${body}`);
  }

  // 4. Euler 실전 master: "[실전 master(level1)] [오일러-실전master](level1) Ⅴ. 도형의 성질"
  const masterMatch = /^\[실전\s*master\s*\(level\s*(\d+)\)\]\s*(.*)$/i.exec(title);
  if (masterMatch) {
    const lvl = masterMatch[1]!;
    let body = masterMatch[2]!.trim();
    let book = '오일러';
    const bTag = /^\[([^\]]+)\]\s*(.*)$/.exec(body);
    if (bTag) {
      book = normalizeBookTag(bTag[1]!);
      body = bTag[2]!.trim();
    }
    body = body.replace(/^\(level\s*\d+\)\s*/i, '').trim();
    return compactLabel(`${book} 실전L${lvl} ${body}`);
  }

  // 5. 단원평가: "[단원평가] 1-4 순환소수..." or "[단원평가] [가우스] 2-4 소수의 곱셈 대단원 총괄"
  const unitExamMatch = /^\[단원평가\]\s*(.*)$/.exec(title);
  if (unitExamMatch) {
    let body = unitExamMatch[1]!.trim();
    let book = '';
    const bTag = /^\[([^\]]+)\]\s*(.*)$/.exec(body);
    if (bTag) {
      book = `${normalizeBookTag(bTag[1]!)} `;
      body = bTag[2]!.trim();
    }
    const isGrand = /대단원\s*총괄/.test(body);
    const sec = /^(\d+-\d+(?:-\d+)?)/.exec(body)?.[1];
    if (sec) {
      return compactLabel(`${book}단원평가 ${sec}${isGrand ? ' 총괄' : ''}`);
    }
    const unitNo = /^(\d+)\s*단원/.exec(body)?.[1] ?? /^(\d+)\s+\S/.exec(body)?.[1];
    if (unitNo) {
      return compactLabel(`${book}${unitNo}단원 ${isGrand ? '대단원총괄' : '단원평가'}`);
    }
    return compactLabel(`${book}단원평가 ${body}`);
  }

  // 6. Textbook sections & grand-unit exams: Gauss / Davinci / others
  //    e.g. "[필수예제] [가우스] 5-1 ...", "[실력다지기] [다빈치] 2-2 ...", "[대단원총괄평가] [가우스] 6단원 ..."
  const kindMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(title);
  if (kindMatch) {
    const rawKind = kindMatch[1]!.trim();
    const shortKind = KNOWN_TEXTBOOK_KINDS.get(rawKind);
    if (shortKind) {
      let body = kindMatch[2]!.trim();
      let book = '';
      const bTag = /^\[([^\]]+)\]\s*(.*)$/.exec(body);
      if (bTag) {
        book = `${normalizeBookTag(bTag[1]!)} `;
        body = bTag[2]!.trim();
      }
      const sec = /^(\d+-\d+(?:-\d+)?)/.exec(body)?.[1];
      if (sec) {
        return compactLabel(`${book}${sec} ${shortKind}`);
      }
      const unitNo = /^(\d+)\s*단원/.exec(body)?.[1] ?? /^(\d+)\s+\S/.exec(body)?.[1];
      if (unitNo) {
        return compactLabel(`${book}${unitNo}단원 ${shortKind}`);
      }
      const topic = body.replace(/\s*대단원\s*총괄(?:평가)?\s*$/, '').trim();
      if (topic) {
        return compactLabel(`${book}${shortKind} ${topic}`);
      }
      return compactLabel(`${book}${shortKind}`);
    }
  }

  // 7. Generic fallback (monthly exams, custom papers, etc.)
  const cleaned = title.replace(/\[([^\]]+)\]/g, '$1').replace(/\s+/g, ' ').trim();
  return compactLabel(cleaned || rawExamsetType || '클리닉');
}

function normalizeExamSizeList(raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return raw;
}

/**
 * Stamps section label onto one exam row:
 * - `'auto'` (default): sets native `exam_part = label` on every item; for `sel_type === 'des'`
 *   items where `ETestMaker.exe` overwrites `exam_part` with `"서술형"` (`0x004180d9..0x004180fc`),
 *   also prefixes `pat_name` (`"${label} · ${pat_name}"`) so the section label is always visible.
 */
export function stampExamSectionLabel(
  exam: Record<string, unknown>,
  label: string,
  mode: SectionStampMode,
): { row: Record<string, unknown>; usedPatNameFallback: boolean } {
  const row: Record<string, unknown> = { ...exam };
  if (mode === 'none' || !label) {
    return { row, usedPatNameFallback: false };
  }
  const origPat = typeof row.pat_name === 'string' ? row.pat_name.trim() : '';
  const prefixPat = () => {
    if (!origPat) {
      row.pat_name = label;
    } else if (!origPat.startsWith(`${label} · `)) {
      row.pat_name = `${label} · ${origPat}`;
    }
  };
  if (mode === 'exam_part') {
    row.exam_part = label;
    return { row, usedPatNameFallback: false };
  }
  if (mode === 'pat_name') {
    prefixPat();
    return { row, usedPatNameFallback: true };
  }
  if (mode === 'both') {
    row.exam_part = label;
    prefixPat();
    return { row, usedPatNameFallback: true };
  }
  // mode === 'auto'
  row.exam_part = label;
  const selType = typeof row.sel_type === 'string' ? row.sel_type.trim().toLowerCase() : '';
  if (selType === 'des') {
    prefixPat();
    return { row, usedPatNameFallback: true };
  }
  return { row, usedPatNameFallback: false };
}

/** Extracts non-answer printable items (carrying `exam_list[]`) from any supported JSON payload. */
export function extractPrintItemsFromPayload(
  payload: Record<string, unknown>,
): { items: Record<string, unknown>[]; testingName?: string; sourceTestingNo?: string; paperNo?: string; studentKey?: string } {
  // 1. academy.clinic-reprint/1
  if (payload.schemaVersion === CLINIC_REPRINT_SCHEMA && Array.isArray(payload.printList)) {
    const items = (payload.printList as unknown[]).filter(
      (p): p is Record<string, unknown> =>
        isRecord(p) && p.paper_type !== 'answer' && Array.isArray(p.exam_list) && p.exam_list.length > 0,
    );
    const scopeKey = typeof payload.scopeKey === 'string' ? payload.scopeKey : '';
    const sourceTestingNo = scopeKey.startsWith('clinic:') ? scopeKey.slice(7) : undefined;
    const studentKey = typeof payload.studentKey === 'string' ? payload.studentKey : undefined;
    return { items, sourceTestingNo, studentKey };
  }

  // 2. `edu-ops paper --json` envelope (`{ ok: true, command: 'paper', data: { paperNo, header, examList } }`)
  if (payload.ok === true && payload.command === 'paper' && isRecord(payload.data)) {
    return extractPrintItemsFromPaperRecord(payload.data);
  }

  // 3. Cached paper record (`{ paperNo, header, examList }`)
  if (Array.isArray(payload.examList) && isRecord(payload.header)) {
    return extractPrintItemsFromPaperRecord(payload);
  }

  // 4. `edu-ops pdf paper` envelope (`{ item: { exam_list: [...] }, principal?: ... }`)
  if (isRecord(payload.item) && Array.isArray(payload.item.exam_list)) {
    return { items: [payload.item] };
  }

  // 5. Raw `print_list` wrapper (`{ print_list: [...] }`)
  if (Array.isArray(payload.print_list)) {
    const items = (payload.print_list as unknown[]).filter(
      (p): p is Record<string, unknown> =>
        isRecord(p) && p.paper_type !== 'answer' && Array.isArray(p.exam_list) && p.exam_list.length > 0,
    );
    return { items };
  }

  // 6. Direct print item (`{ exam_list: [...] }`)
  if (Array.isArray(payload.exam_list)) {
    return { items: [payload] };
  }

  refuse(
    'invalid_input',
    'paper_merge_source_invalid',
    ['input'],
    'Input JSON must be a clinic reprint, print item, {item}, or edu-ops paper envelope with exam_list.',
  );
}

/** Converts a cached or live `edu-ops paper` record (`{ paperNo, header, examList }`) into a printable item. */
export function extractPrintItemsFromPaperRecord(
  record: Record<string, unknown>,
): { items: Record<string, unknown>[]; paperNo?: string; testingName?: string } {
  const header = isRecord(record.header) ? record.header : {};
  const rawList = Array.isArray(record.examList)
    ? record.examList
    : Array.isArray(record.exam_list)
      ? record.exam_list
      : [];
  const examList = rawList.filter(isRecord).map((row, idx) => {
    const normalized: Record<string, unknown> = { ...row };
    if (normalized.exam_no === undefined) normalized.exam_no = idx + 1;
    if (normalized.exam_code === undefined && normalized.lecture_key !== undefined) {
      normalized.exam_code = String(normalized.lecture_key);
    }
    if (normalized.exam_size_list !== undefined) {
      normalized.exam_size_list = normalizeExamSizeList(normalized.exam_size_list);
    }
    return normalized;
  });
  const first = examList[0];
  const item: Record<string, unknown> = {
    print_type: 'each',
    paper_type: 'test',
    examset_title: header.examset_title ?? record.examset_title,
    sub_title: header.sub_title ?? record.sub_title,
    examset_type: header.examset_type ?? record.examset_type,
    stage_id: header.stage_id ?? first?.stage_id ?? 'mid',
    theme_type: header.theme_type ?? record.theme_type ?? 'ganga/theme/1-test',
    theme_color: header.theme_color ?? record.theme_color ?? '1',
    test_code: header.test_code ?? record.test_code,
    add_answer: header.add_answer ?? 0,
    add_explain: header.add_explain ?? 0,
    add_pat: header.add_pat ?? 1,
    add_code: header.add_code ?? 1,
    add_difficulty: header.add_difficulty ?? 1,
    add_part: 1,
    exam_dispose_type: header.exam_dispose_type ?? 'd4',
    exam_spacer: header.exam_spacer ?? 5,
    student_name: '',
    exam_list: examList,
  };
  const cleaned = Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined));
  const paperNo = typeof record.paperNo === 'string' ? record.paperNo : undefined;
  return { items: examList.length > 0 ? [cleaned] : [], paperNo };
}

function normalizeMergedExamRow(raw: Record<string, unknown>, examNo: number): Record<string, unknown> {
  const row: Record<string, unknown> = { ...raw };
  row.exam_no = examNo;
  if (row.exam_code === undefined && row.lecture_key !== undefined) {
    row.exam_code = String(row.lecture_key);
  }
  if (row.exam_size_list !== undefined) {
    row.exam_size_list = normalizeExamSizeList(row.exam_size_list);
  }
  return row;
}

/**
 * Merges multiple saved clinic papers and/or existing papers into a single printable bundle
 * (student version + answer/explanation version + count preview), preserving exact source order.
 */
export function mergePrintSources(
  sources: readonly MergeSourceInput[],
  options: MergePrintOptions,
): MergedPrintBundle {
  if (sources.length === 0) {
    refuse('invalid_input', 'paper_merge_sources_required', ['sources'], 'Pass at least one clinic or paper source.');
  }
  if (!/^[1-9][0-9]{0,15}$/.test(options.schoolKey)) {
    refuse('invalid_input', 'invalid_arguments', ['schoolKey'], 'schoolKey must be positive decimal digits.');
  }
  const dispose: ExamDisposeType = options.examDisposeType ?? 'd4';
  if (!(EXAM_DISPOSE_TYPES as readonly string[]).includes(dispose)) {
    refuse(
      'invalid_input',
      'invalid_arguments',
      ['exam_dispose_type'],
      `exam_dispose_type must be one of: ${EXAM_DISPOSE_TYPES.join(', ')}.`,
    );
  }
  const answerDispose: ExamDisposeType = options.answerDisposeType ?? 'line';
  if (!(EXAM_DISPOSE_TYPES as readonly string[]).includes(answerDispose)) {
    refuse(
      'invalid_input',
      'invalid_arguments',
      ['answer_dispose_type'],
      `answer_dispose_type must be one of: ${EXAM_DISPOSE_TYPES.join(', ')}.`,
    );
  }
  const spacer = options.examSpacer ?? 5;
  if (!Number.isInteger(spacer) || spacer < 0 || spacer > 20) {
    refuse('invalid_input', 'invalid_arguments', ['exam_spacer'], 'exam_spacer must be an integer 0..20.');
  }
  const answerSpacer = options.answerSpacer ?? spacer;
  if (!Number.isInteger(answerSpacer) || answerSpacer < 0 || answerSpacer > 20) {
    refuse('invalid_input', 'invalid_arguments', ['answer_spacer'], 'answer_spacer must be an integer 0..20.');
  }
  // R12a: an original DT/ZT paper (or, without --allow-paper-sources, any non-clinic paper) is never merged with other sources:
  // the merged paper would carry the first source's title and code, which no longer answer 1:1 in the LMS.
  if (sources.length > 1) {
    for (const src of sources) {
      if (src.printItems.some((item) => isDtZtPrintItem(item))) {
        refuse(
          'invalid_input',
          'paper_merge_dt_source',
          [src.ref],
          'A DT/ZT paper prints per paper (its codes answer 1:1 in the LMS): render it alone (pdf merge with that one source, or lesson apply), never merged.',
        );
      }
      if (!options.allowPaperSources && !isClinicMergeSource(src)) {
        refuse(
          'invalid_input',
          'paper_merge_non_clinic_source',
          [src.ref],
          'A merge of several sources takes clinic papers only; pass --allow-paper-sources to add a book section paper on purpose, or render the paper alone.',
        );
      }
    }
  }
  const stampMode: SectionStampMode = options.sectionStamp ?? 'auto';
  if (!(SECTION_STAMP_MODES as readonly string[]).includes(stampMode)) {
    refuse(
      'invalid_input',
      'invalid_arguments',
      ['section_stamp'],
      `section_stamp must be one of: ${SECTION_STAMP_MODES.join(', ')}.`,
    );
  }

  let baseMeta: Record<string, unknown> | null = null;
  const mergedExams: Record<string, unknown>[] = [];
  const sourceSummaries: MergeSourceSummary[] = [];
  const globalPatterns = new Set<string>();
  const globalSel = { obj: 0, sbj: 0, des: 0 };
  let totalDesFallback = 0;

  for (let sIdx = 0; sIdx < sources.length; sIdx++) {
    const src = sources[sIdx]!;
    const printable = src.printItems.filter(
      (item) => item.paper_type !== 'answer' && Array.isArray(item.exam_list) && item.exam_list.length > 0,
    );
    if (printable.length === 0) {
      refuse(
        'no_data',
        'paper_merge_source_empty',
        [src.ref],
        `Source ${src.ref} contains no printable exam_list items.`,
      );
    }
    const firstItem = printable[0]!;
    if (!baseMeta) {
      baseMeta = { ...firstItem };
    }

    const derivedLabel = deriveSectionLabel({
      testingName: src.testingName,
      examsetTitle: typeof firstItem.examset_title === 'string' ? firstItem.examset_title : undefined,
      subTitle: typeof firstItem.sub_title === 'string' ? firstItem.sub_title : undefined,
      examsetType: typeof firstItem.examset_type === 'string' ? firstItem.examset_type : undefined,
      studentName: typeof firstItem.student_name === 'string' ? firstItem.student_name : undefined,
    });

    const srcPatterns = new Set<string>();
    const srcSel = { obj: 0, sbj: 0, des: 0 };
    let srcCount = 0;
    let srcDesFallback = 0;

    for (const item of printable) {
      const itemLabel = deriveSectionLabel({
        testingName: src.testingName,
        examsetTitle: typeof item.examset_title === 'string' ? item.examset_title : undefined,
        subTitle: typeof item.sub_title === 'string' ? item.sub_title : undefined,
        examsetType: typeof item.examset_type === 'string' ? item.examset_type : undefined,
        studentName: typeof item.student_name === 'string' ? item.student_name : undefined,
      });
      const rows = (item.exam_list as unknown[]).filter(isRecord);
      for (const rawRow of rows) {
        if (mergedExams.length >= MAX_MERGED_ITEMS) {
          refuse(
            'invalid_input',
            'paper_merge_too_large',
            ['exam_list'],
            `Merged paper exceeds maximum of ${MAX_MERGED_ITEMS} items.`,
          );
        }
        const normalized = normalizeMergedExamRow(rawRow, mergedExams.length + 1);
        const patKey =
          normalized.pat_no !== undefined && normalized.pat_no !== null && String(normalized.pat_no).trim() !== ''
            ? `pat_no:${String(normalized.pat_no)}`
            : `pat_name:${typeof normalized.pat_name === 'string' ? normalized.pat_name.trim() : ''}`;
        srcPatterns.add(patKey);
        globalPatterns.add(patKey);

        const sel = typeof normalized.sel_type === 'string' ? normalized.sel_type.trim().toLowerCase() : 'obj';
        if (sel === 'sbj') {
          srcSel.sbj++;
          globalSel.sbj++;
        } else if (sel === 'des') {
          srcSel.des++;
          globalSel.des++;
        } else {
          srcSel.obj++;
          globalSel.obj++;
        }

        const stamped = options.bookLabels
          ? { row: { ...normalized } as Record<string, unknown>, usedPatNameFallback: false }
          : stampExamSectionLabel(normalized, itemLabel || derivedLabel, stampMode);
        if (options.bookLabels) {
          const badge = options.bookLabels.badgeByPat[String(stamped.row.pat_no ?? '')];
          if (badge) stamped.row.exam_part = badge;
          else delete stamped.row.exam_part;
        }
        if (stamped.usedPatNameFallback) {
          srcDesFallback++;
          totalDesFallback++;
        }
        mergedExams.push(stamped.row);
        srcCount++;
      }
    }

    sourceSummaries.push({
      index: sIdx + 1,
      kind: src.kind,
      ref: src.ref,
      sourceTestingNo: src.sourceTestingNo ?? null,
      paperNo: src.paperNo ?? null,
      derivedLabel,
      ...(src.kind === 'paper'
        ? { paperKind: classifyPaperHeader({ examset_title: firstItem.examset_title, sub_title: firstItem.sub_title }).kind }
        : {}),
      itemCount: srcCount,
      distinctPatCount: srcPatterns.size,
      bySelType: srcSel,
      desFallbackCount: srcDesFallback,
      ...(src.sourceAttemptStats
        ? {
            sourceWrongItemCount: src.sourceAttemptStats.wrongItemCount,
            sourceWrongDistinctPatCount: src.sourceAttemptStats.distinctWrongPatCount,
            expectedMultiplyX1Count: src.sourceAttemptStats.distinctWrongPatCount,
          }
        : {}),
    });
  }

  if (!baseMeta || mergedExams.length === 0) {
    refuse('no_data', 'paper_merge_empty', ['exam_list'], 'Merged paper has 0 items.');
  }

  // Construct clean merged base preserving theme/logo/stage from first source, stripping per-student coupling.
  const base: Record<string, unknown> = { ...baseMeta };
  delete base.pri_no;
  delete base.user_list;
  delete base.score;
  delete base.exam_count;
  // A merged paper of several sources is not an LMS paper: no source's printed code may stand for it.
  if (sources.length > 1) delete base.test_code;

  const createAnswer: 0 | 1 = options.createAnswer ?? 0;
  if (createAnswer === 0) {
    delete base.answer_option;
  }

  const anyBookBadge = options.bookLabels ? Object.keys(options.bookLabels.badgeByPat).length > 0 : false;
  const addPartDefault: 0 | 1 = options.bookLabels
    ? anyBookBadge
      ? 1
      : 0
    : stampMode === 'none' || stampMode === 'pat_name'
      ? 0
      : 1;
  const addPart: 0 | 1 = options.addPart ?? addPartDefault;
  const addPat: 0 | 1 = options.addPat ?? 1;
  const addCode: 0 | 1 = options.addCode ?? 1;
  const addDifficulty: 0 | 1 = options.addDifficulty ?? 1;

  const defaultTitle =
    sources.length === 1 && typeof baseMeta.examset_title === 'string' && baseMeta.examset_title.trim()
      ? baseMeta.examset_title.trim()
      : sources.every((s) => isClinicMergeSource(s))
        ? '통합 클리닉 [유사]'
        : '통합 문제지';
  const defaultSubTitle =
    sources.length === 1
      ? sourceSummaries[0]!.derivedLabel
      : `${sourceSummaries[0]!.derivedLabel} 외 ${sources.length - 1}건 (${mergedExams.length}문항)`;

  const title = options.title ?? options.bookLabels?.title ?? defaultTitle;
  const subTitle = options.subTitle ?? options.bookLabels?.subTitle ?? defaultSubTitle;
  const answerTitle = options.answerTitle ?? `${title} [정답·해설]`;

  const commonFields: Record<string, unknown> = {
    ...base,
    print_type: typeof base.print_type === 'string' && base.print_type ? base.print_type : 'each',
    paper_type: 'test',
    logo: typeof base.logo === 'string' && base.logo ? base.logo : paperLogoUrl(options.schoolKey),
    stage_id: typeof base.stage_id === 'string' && base.stage_id ? base.stage_id : 'mid',
    theme_type: typeof base.theme_type === 'string' && base.theme_type ? base.theme_type : 'ganga/theme/1-test',
    theme_color: base.theme_color !== undefined && base.theme_color !== null ? base.theme_color : '1',
    student_name: options.studentName ?? '',
    add_pat: addPat,
    add_code: addCode,
    add_difficulty: addDifficulty,
    add_part: addPart,
    exam_list: mergedExams,
  };

  const studentItem: Record<string, unknown> = {
    ...commonFields,
    examset_title: title,
    sub_title: subTitle,
    create_answer: createAnswer,
    exam_dispose_type: dispose,
    exam_spacer: spacer,
    add_answer: options.addAnswer ?? 0,
    add_explain: options.addExplain ?? 0,
  };

  const answerItem: Record<string, unknown> = {
    ...commonFields,
    examset_title: answerTitle,
    sub_title: subTitle,
    create_answer: 0,
    exam_dispose_type: answerDispose,
    exam_spacer: answerSpacer,
    add_answer: 1,
    add_explain: 1,
  };
  delete answerItem.answer_option;

  const nativeFieldUsed: MergeCountPreview['nativeFieldUsed'] = options.bookLabels
    ? anyBookBadge
      ? 'exam_part'
      : 'none'
    : stampMode === 'none'
      ? 'none'
      : stampMode === 'pat_name'
        ? 'pat_name'
        : stampMode === 'exam_part'
          ? 'exam_part'
          : stampMode === 'both'
            ? 'both'
            : totalDesFallback > 0
              ? 'both'
              : 'exam_part';

  const n = mergedExams.length;
  const preview: MergeCountPreview = {
    totalItems: n,
    distinctPatCount: globalPatterns.size,
    bySelType: globalSel,
    sectionStampMode: stampMode,
    nativeFieldUsed,
    desItemsUsingPatNameFallback: totalDesFallback,
    estimatedPages: {
      d2: Math.ceil(n / 2),
      d4: Math.ceil(n / 4),
      d6: Math.ceil(n / 6),
      line: null,
    },
    clinicMultiplyRule: CLINIC_MULTIPLY_X1_RULE,
    sources: sourceSummaries,
    ...(options.bookLabels
      ? { bookLabels: { book: options.bookLabels.book, unbadgedItems: options.bookLabels.unbadgedItems, warnings: options.bookLabels.warnings } }
      : {}),
  };

  return { studentItem, answerItem, preview };
}

/**
 * Previews how many similar-clinic items `multiply` creates for a scored attempt:
 * `multiply` x1 creates ONE similar item per distinct wrong pattern (`pat_no`), NOT one per wrong item.
 */
export function previewClinicCountFromAttempt(
  testingNo: string,
  items: ReadonlyArray<{ result: string; patNo?: string | null; patName?: string | null }>,
  multiply = 1,
): AttemptClinicCountPreview {
  if (!Number.isInteger(multiply) || multiply < 1 || multiply > 20) {
    refuse('invalid_input', 'invalid_arguments', ['multiply'], 'multiply must be an integer 1..20.');
  }
  const wrong = items.filter((item) => item.result === 'X');
  const distinctPats = new Set<string>();
  for (let i = 0; i < wrong.length; i++) {
    const w = wrong[i]!;
    const patNo = typeof w.patNo === 'string' ? w.patNo.trim() : '';
    const patName = typeof w.patName === 'string' ? w.patName.trim() : '';
    distinctPats.add(patNo ? `pat_no:${patNo}` : patName ? `pat_name:${patName}` : `item:${i}`);
  }
  const wrongItemCount = wrong.length;
  const distinctWrongPatCount = distinctPats.size;
  const expectedSimilarItems = distinctWrongPatCount * multiply;
  const summary =
    `multiply x${multiply}: ${wrongItemCount} wrong item(s) across ${distinctWrongPatCount} distinct pattern(s) (pat_no) ` +
    `-> ${expectedSimilarItems} similar item(s) (1 per pattern × ${multiply}, not 1 per wrong item).`;
  return {
    testingNo,
    wrongItemCount,
    distinctWrongPatCount,
    multiply,
    expectedSimilarItems,
    rule: CLINIC_MULTIPLY_X1_RULE,
    summary,
  };
}
