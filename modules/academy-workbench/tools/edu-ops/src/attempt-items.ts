/**
 * Canonical item-level attempt model, parsers, and batch correlator shared across
 * `edu-ops paper --testing-no`, `edu-ops assessments`, `edu-ops textbook-results`,
 * `edu-ops brief`, and `academy_read@3` (`object_attempt_item`, `object_paper_item`).
 */

export type AttemptItemType = 'obj' | 'sbj' | 'des';
export type AttemptItemResult = 'O' | 'X' | 'unscored';
export type AttemptItemSourceCall =
  | 'getStudyResultSingleTestingSingleUser'
  | 'getStudyResultMultiTestingMultiUser'
  | 'actTestingResultDetail'
  | 'appTestingAnswerInfo';

export interface AttemptItem {
  ordinal: number;
  lectureKey: string | null;
  outerLectureKey: string | null;
  patNo: string | null;
  patName: string | null;
  type: AttemptItemType | null;
  difficulty: number | null;
  maxScore: number | null;
  score: number | null;
  result: AttemptItemResult;
}

export interface AttemptItemSummary {
  testingNo: string;
  paperNo: string | null;
  studentKey: string | null;
  totalScore: number | null;
  items: AttemptItem[];
  itemCount: number;
  correctCount: number;
  wrongCount: number;
  unscoredCount: number;
  wrongOrdinals: number[];
  wrongLectureKeys: string[];
  sourceCall: AttemptItemSourceCall;
  observedAt: string;
}

export interface PaperItemMeta {
  paperNo: string;
  ordinal: number;
  lectureKey: string | null;
  outerLectureKey: string | null;
  patNo: string | null;
  patName: string | null;
  type: AttemptItemType | null;
  difficulty: number | null;
  unitName: string | null;
  maxScore: number | null;
}

export interface AttemptItemRow {
  student_id: string;
  testing_no: string;
  paper_no: string | null;
  ass_no: string | null;
  ordinal: number;
  lecture_key: string | null;
  outer_lecture_key: string | null;
  pat_no: string | null;
  pat_name: string | null;
  item_type: AttemptItemType | null;
  difficulty: number | null;
  max_score: number | null;
  score: number | null;
  result: AttemptItemResult;
  source_call: AttemptItemSourceCall;
  observed_at: string;
}

export interface PaperItemRow {
  paper_no: string;
  ordinal: number;
  lecture_key: string | null;
  outer_lecture_key: string | null;
  pat_no: string | null;
  pat_name: string | null;
  item_type: AttemptItemType | null;
  difficulty: number | null;
  unit_name: string | null;
  max_score: number | null;
  observed_at: string;
}

const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? (v.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[])
    : [];

const keyStr = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (/^[1-9][0-9]{0,15}$/.test(trimmed)) return trimmed;
  }
  return null;
};

const cleanStr = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export function normalizeItemType(raw: unknown): AttemptItemType | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'obj' || lower === 'sbj' || lower === 'des') return lower;
  return null;
}

export function normalizeItemResult(raw: unknown): AttemptItemResult {
  if (typeof raw !== 'string') return 'unscored';
  const upper = raw.trim().toUpperCase();
  if (upper === 'O') return 'O';
  if (upper === 'X') return 'X';
  return 'unscored';
}

export function parseNumericScore(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^-?[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return Math.round(n * 100) / 100;
    }
  }
  return null;
}

function parseDifficulty(raw: unknown): number | null {
  const n = parseNumericScore(raw);
  if (n === null || !Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

function parseOrdinal(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  if (typeof raw === 'string' && /^[1-9][0-9]{0,5}$/.test(raw.trim())) return Number(raw.trim());
  return fallback;
}

/**
 * Extracts immutable Tier 0 per-item metadata from `getTestExamList` + `actExamofScoreList`.
 * Both lists are aligned positionally (`ordinal = index + 1`).
 */
export function parsePaperItems(
  paperNo: string,
  examList: readonly Record<string, unknown>[],
  scoreList: readonly Record<string, unknown>[] = [],
): PaperItemMeta[] {
  return examList.map((exam, idx) => {
    const scoreEntry = scoreList[idx];
    const maxScore = scoreEntry ? parseNumericScore(scoreEntry.score ?? scoreEntry.point) : null;
    return {
      paperNo,
      ordinal: idx + 1,
      lectureKey: keyStr(exam.lecture_key),
      outerLectureKey: keyStr(exam.outer_lecture_key),
      patNo: keyStr(exam.pat_no),
      patName: cleanStr(exam.pat_name),
      type: normalizeItemType(exam.sel_type),
      difficulty: parseDifficulty(exam.difficulty),
      unitName: cleanStr(exam.unit_name),
      maxScore,
    };
  });
}

/** Computes counts, wrong ordinals, and wrong item labels from canonical `AttemptItem[]`. */
export function summarizeAttemptItems(params: {
  testingNo: string;
  paperNo: string | null;
  studentKey: string | null;
  totalScore: number | null;
  items: readonly AttemptItem[];
  sourceCall: AttemptItemSourceCall;
  observedAt: string;
}): AttemptItemSummary {
  const sorted = [...params.items].sort((a, b) => a.ordinal - b.ordinal);
  let correctCount = 0;
  let wrongCount = 0;
  let unscoredCount = 0;
  const wrongOrdinals: number[] = [];
  const wrongLectureKeys: string[] = [];

  for (const item of sorted) {
    if (item.result === 'O') {
      correctCount++;
    } else if (item.result === 'X') {
      wrongCount++;
      wrongOrdinals.push(item.ordinal);
      if (item.lectureKey) wrongLectureKeys.push(item.lectureKey);
    } else {
      unscoredCount++;
    }
  }

  return {
    testingNo: params.testingNo,
    paperNo: params.paperNo,
    studentKey: params.studentKey,
    totalScore: params.totalScore,
    items: sorted,
    itemCount: sorted.length,
    correctCount,
    wrongCount,
    unscoredCount,
    wrongOrdinals,
    wrongLectureKeys,
    sourceCall: params.sourceCall,
    observedAt: params.observedAt,
  };
}

/**
 * Counts `multiple_count` (obj) and `subjective_count` (sbj + des) for `actTestingResultDetail`.
 * Verified live: `actTestingResultDetail` slices ordinals 1..N at `multiple_count`, placing
 * `1..multiple_count` in `multiple_list` and the rest in `subjective_list`.
 */
export function countPaperTypesForTestingDetail(
  examList: readonly Record<string, unknown>[],
): { multipleCount: number; subjectiveCount: number } {
  let obj = 0;
  for (const exam of examList) {
    if (normalizeItemType(exam.sel_type) === 'obj') obj++;
  }
  return { multipleCount: obj, subjectiveCount: Math.max(0, examList.length - obj) };
}

/**
 * Builds canonical `AttemptItemSummary` from one `print_list[]` entry of
 * `getStudyResultSingleTestingSingleUser` or `getStudyResultMultiTestingMultiUser`.
 * Enriches `patNo` and `maxScore`/`score` from Tier 0 `paperItems` or `itemBankPatLookup` when available.
 */
export function buildAttemptFromStudyResult(params: {
  testingNo: string;
  paperNo: string | null;
  studentKey: string | null;
  print: Record<string, unknown> | undefined;
  paperItems?: readonly PaperItemMeta[];
  itemBankPatLookup?: ReadonlyMap<string, string>;
  sourceCall: 'getStudyResultSingleTestingSingleUser' | 'getStudyResultMultiTestingMultiUser';
  observedAt: string;
}): AttemptItemSummary | null {
  const { print } = params;
  if (!print) return null;
  if (params.studentKey !== null && print.pri_no !== undefined && keyStr(print.pri_no) !== params.studentKey) {
    return null;
  }
  const examList = arr(print.exam_list);
  if (examList.length === 0) return null;

  const paperByLecture = new Map<string, PaperItemMeta>();
  const paperByOrdinal = new Map<number, PaperItemMeta>();
  if (params.paperItems) {
    for (const pm of params.paperItems) {
      paperByOrdinal.set(pm.ordinal, pm);
      if (pm.lectureKey) paperByLecture.set(pm.lectureKey, pm);
    }
  }

  const items: AttemptItem[] = examList.map((e, idx) => {
    const ordinal = parseOrdinal(e.exam_no ?? e.ordinal, idx + 1);
    const lectureKey = keyStr(e.lecture_key);
    const outerLectureKey = keyStr(e.outer_lecture_key);
    const pm =
      (lectureKey ? paperByLecture.get(lectureKey) : undefined) ??
      (params.paperItems && params.paperItems.length === examList.length ? paperByOrdinal.get(ordinal) : undefined);

    const result = normalizeItemResult(e.scoring_result ?? e.answer_result_exp);
    const maxScore = pm?.maxScore ?? null;
    const directScore = parseNumericScore(e.score);
    const score =
      directScore !== null
        ? directScore
        : maxScore !== null
          ? result === 'O'
            ? maxScore
            : result === 'X'
              ? 0
              : null
          : null;

    const patNo =
      keyStr(e.pat_no) ??
      pm?.patNo ??
      (lectureKey ? (params.itemBankPatLookup?.get(lectureKey) ?? null) : null);

    return {
      ordinal,
      lectureKey: lectureKey ?? pm?.lectureKey ?? null,
      outerLectureKey: outerLectureKey ?? pm?.outerLectureKey ?? null,
      patNo,
      patName: cleanStr(e.pat_name) ?? pm?.patName ?? null,
      type: normalizeItemType(e.sel_type) ?? pm?.type ?? null,
      difficulty: parseDifficulty(e.difficulty) ?? pm?.difficulty ?? null,
      maxScore,
      score,
      result,
    };
  });

  const totalScore = parseNumericScore(print.score);
  return summarizeAttemptItems({
    testingNo: params.testingNo,
    paperNo: params.paperNo,
    studentKey: params.studentKey,
    totalScore,
    items,
    sourceCall: params.sourceCall,
    observedAt: params.observedAt,
  });
}

/**
 * Builds canonical `AttemptItemSummary` from `RegAppCommandServlet.actTestingResultDetail`
 * joined 1:1 by ordinal with `getTestExamList` + `actExamofScoreList`.
 *
 * Verified live (interleaved sbj/obj paper): `[...multiple_list, ...subjective_list]` is
 * ALWAYS in paper ordinal order `1..N`, regardless of whether individual items are obj/sbj/des.
 */
export function buildAttemptFromTestingDetail(params: {
  testingNo: string;
  paperNo: string;
  studentKey: string | null;
  studentName?: string | null;
  detail: Record<string, unknown>;
  examList: readonly Record<string, unknown>[];
  scoreList: readonly Record<string, unknown>[];
  observedAt: string;
}): { attempt: AttemptItemSummary | null; multiStudentCount?: number; note?: string } {
  const testInfoList = arr(params.detail.test_info_list);
  if (testInfoList.length === 0) {
    return { attempt: null, note: 'No attempt detail returned by actTestingResultDetail for this testingNo.' };
  }

  let selected: Record<string, unknown> | undefined;
  if (testInfoList.length === 1) {
    selected = testInfoList[0];
  } else if (params.studentName) {
    const matches = testInfoList.filter((t) => cleanStr(t.user_name) === params.studentName?.trim());
    if (matches.length === 1) {
      selected = matches[0];
    } else {
      return {
        attempt: null,
        multiStudentCount: testInfoList.length,
        note: `Multiple students (${testInfoList.length}) took this testing and studentName did not uniquely match; pass --student <studentKey> to query via pri_no.`,
      };
    }
  } else {
    return {
      attempt: null,
      multiStudentCount: testInfoList.length,
      note: `Multiple students (${testInfoList.length}) took this testing; pass --student <key|name> to select one student.`,
    };
  }

  if (!selected) {
    return { attempt: null, note: 'No matching attempt row in actTestingResultDetail.' };
  }

  const rawItems = [...arr(selected.multiple_list), ...arr(selected.subjective_list)];
  if (rawItems.length === 0) {
    return { attempt: null, note: 'actTestingResultDetail returned empty multiple_list and subjective_list.' };
  }

  const paperItems = parsePaperItems(params.paperNo, params.examList, params.scoreList);
  const items: AttemptItem[] = rawItems.map((raw, idx) => {
    const pm = paperItems[idx];
    const result = normalizeItemResult(raw.answer_result_exp ?? raw.scoring_result ?? raw.result);
    const score = parseNumericScore(raw.score);
    return {
      ordinal: idx + 1,
      lectureKey: pm?.lectureKey ?? null,
      outerLectureKey: pm?.outerLectureKey ?? null,
      patNo: pm?.patNo ?? null,
      patName: pm?.patName ?? null,
      type: pm?.type ?? null,
      difficulty: pm?.difficulty ?? null,
      maxScore: pm?.maxScore ?? null,
      score,
      result,
    };
  });

  // Compute total score from per-item earned scores when every item carries a numeric score.
  let totalScore: number | null = parseNumericScore(selected.score);
  if (totalScore === null && items.length > 0 && items.every((it) => it.score !== null)) {
    const sum = items.reduce((acc, it) => acc + (it.score ?? 0), 0);
    totalScore = Math.round(sum * 100) / 100;
  }

  return {
    attempt: summarizeAttemptItems({
      testingNo: params.testingNo,
      paperNo: params.paperNo,
      studentKey: params.studentKey,
      totalScore,
      items,
      sourceCall: 'actTestingResultDetail',
      observedAt: params.observedAt,
    }),
  };
}

/** Normalizes a testing/section title for strict 1:1 batch correlation against `print.sub_title`. */
export function normalizeAttemptTitle(title: unknown, studentName?: string | null): string {
  if (typeof title !== 'string') return '';
  let text = title.trim();
  if (studentName && studentName.trim()) {
    const suffix = ` - ${studentName.trim()}`;
    if (text.endsWith(suffix)) {
      text = text.slice(0, text.length - suffix.length);
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** Strips a trailing `" - <name>"` suffix from `testing_name` when `studentName` is unknown. */
function stripGenericStudentSuffix(title: string): string {
  const idx = title.lastIndexOf(' - ');
  if (idx <= 0) return title;
  const tail = title.slice(idx + 3).trim();
  // Only strip short name-like tails (no brackets, no digits, 1..20 chars)
  if (tail.length >= 1 && tail.length <= 20 && !/[\[\]0-9]/.test(tail)) {
    return title.slice(0, idx).trim();
  }
  return title;
}

/**
 * Strictly correlates `getStudyResultMultiTestingMultiUser` `print_list[]` back to requested
 * `testingNo`s. Verified live: `print.sub_title` equals `testing_name` without ` - <studentName>`,
 * whereas `print.examset_title` collides across families (e.g., `"단원평가 [채점지]"`).
 * Falls back on any count mismatch, `pri_no` mismatch, or title collision/mismatch.
 */
export function correlateBatchStudyResults(params: {
  studentKey: string;
  studentName?: string | null;
  requested: readonly { testingNo: string; title: string }[];
  prints: readonly Record<string, unknown>[];
}): { matched: Map<string, Record<string, unknown>> } | { fallbackReason: string } {
  const { studentKey, studentName, requested, prints } = params;
  if (prints.length !== requested.length) {
    return { fallbackReason: 'count_mismatch' };
  }

  for (const p of prints) {
    if (p.pri_no !== undefined && keyStr(p.pri_no) !== studentKey) {
      return { fallbackReason: 'student_mismatch' };
    }
  }

  const tryMatch = (stripGeneric: boolean): Map<string, Record<string, unknown>> | null => {
    const normReq = (raw: string) => {
      const base = normalizeAttemptTitle(raw, studentName);
      return stripGeneric ? stripGenericStudentSuffix(base) : base;
    };
    const reqTitles = requested.map((r) => normReq(r.title));
    if (reqTitles.some((t) => !t) || new Set(reqTitles).size !== requested.length) {
      return null;
    }

    const byTitle = new Map<string, Record<string, unknown>>();
    for (const p of prints) {
      // Prefer sub_title (exact testing title), fall back to examset_title for legacy book mocks
      const rawPrintTitle = cleanStr(p.sub_title) ?? cleanStr(p.examset_title) ?? '';
      const pt = normReq(rawPrintTitle);
      if (!pt || byTitle.has(pt)) return null;
      byTitle.set(pt, p);
    }

    const matched = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < requested.length; i++) {
      const hit = byTitle.get(reqTitles[i]!);
      if (!hit) return null;
      matched.set(requested[i]!.testingNo, hit);
    }
    return matched;
  };

  const exact = tryMatch(false);
  if (exact) return { matched: exact };
  const stripped = tryMatch(true);
  if (stripped) return { matched: stripped };
  return { fallbackReason: 'title_mismatch' };
}

export function formatWrongOrdinalsCsv(wrongOrdinals: readonly number[]): string {
  return wrongOrdinals.join(', ');
}

export function toAttemptItemRows(summary: AttemptItemSummary, assNo: string | null = null): AttemptItemRow[] {
  return summary.items.map((item) => ({
    student_id: summary.studentKey ?? '',
    testing_no: summary.testingNo,
    paper_no: summary.paperNo,
    ass_no: assNo,
    ordinal: item.ordinal,
    lecture_key: item.lectureKey,
    outer_lecture_key: item.outerLectureKey,
    pat_no: item.patNo,
    pat_name: item.patName,
    item_type: item.type,
    difficulty: item.difficulty,
    max_score: item.maxScore,
    score: item.score,
    result: item.result,
    source_call: summary.sourceCall,
    observed_at: summary.observedAt,
  }));
}

export function toPaperItemRows(items: readonly PaperItemMeta[], observedAt: string): PaperItemRow[] {
  return items.map((item) => ({
    paper_no: item.paperNo,
    ordinal: item.ordinal,
    lecture_key: item.lectureKey,
    outer_lecture_key: item.outerLectureKey,
    pat_no: item.patNo,
    pat_name: item.patName,
    item_type: item.type,
    difficulty: item.difficulty,
    unit_name: item.unitName,
    max_score: item.maxScore,
    observed_at: observedAt,
  }));
}

export function buildSummaryFromCachedRows(
  rows: readonly AttemptItemRow[],
  totalScore: number | null = null,
): AttemptItemSummary | null {
  if (rows.length === 0) return null;
  const first = rows[0]!;
  const items: AttemptItem[] = rows.map((r) => ({
    ordinal: r.ordinal,
    lectureKey: r.lecture_key,
    outerLectureKey: r.outer_lecture_key,
    patNo: r.pat_no,
    patName: r.pat_name,
    type: r.item_type,
    difficulty: r.difficulty,
    maxScore: r.max_score,
    score: r.score,
    result: r.result,
  }));

  let resolvedTotal = totalScore;
  if (resolvedTotal === null && items.every((it) => it.score !== null)) {
    const sum = items.reduce((acc, it) => acc + (it.score ?? 0), 0);
    resolvedTotal = Math.round(sum * 100) / 100;
  }

  return summarizeAttemptItems({
    testingNo: first.testing_no,
    paperNo: first.paper_no,
    studentKey: first.student_id || null,
    totalScore: resolvedTotal,
    items,
    sourceCall: first.source_call,
    observedAt: first.observed_at,
  });
}
