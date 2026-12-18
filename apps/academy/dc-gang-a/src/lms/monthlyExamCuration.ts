import {
  ITEM_TYPES,
  MAX_STUDENT_NAME,
  MAX_TARGETS,
  MAX_TEST_NAME,
  assignMainPath,
  assignPath,
  autoModifyPath,
  autoPageTestno,
  autoPath,
  checkMunhangPath,
  diagnoseSaveMunhang,
  examPageSha256,
  examScopeKey,
  expectedExamPageHash,
  groupItemsByType,
  paperSavePath,
  parseAutoModify,
  parseCheckMunhang,
  parseCreationPage,
  parseLocalDateTime,
  parseSaveLogic,
  parseSaveMunhang,
  parseValidate,
  saveMunhangPath,
  sortedTargetStrings,
  validateNamesAll,
  type CreationPage,
  type ExamAssignChange,
  type ExamItem,
  type ExamItemType,
  type ExamTarget,
  type ExpectedExamWireHashes,
  type SaveMunhangDiagnostic,
  type StagedPaper,
} from './examPaperWrite';
import {GatedWriteRefusal,canonicalJson,sha256Hex} from './gatedWriteLedger';
import {examHangPath,examRegPath} from './lmsRouteRegistry';
import {MAX_EXAM_KEY} from './paperPrintRead';
import {testPoolPreviewSourcePins,testPoolQuestionPreviewReferences} from './testPoolQuestionPreview';

/**
 * Interactive Monthly Exam (`월말평가`) Curation Engine and Decoupled Save (Steps A+B) / Assign (Step C)
 * protocol for `academy-ops-v4-cli-ontology` (specs/edu-ops/monthly-exam-and-pdf.md).
 *
 * Key guarantees:
 * - Targets pinned LMS family `fa` (`ass_no = "1001"`, `/servlet/controller.tutor.fa.TestPageRegServlet`).
 * - Validates `testgubun` against the 9 pinned production IDs including `1161` (`월말평가`) and `1260` (`월말평가(선행)`).
 * - Lifts item cap from 30 to `MAX_MONTHLY_EXAM_ITEMS = 60` (configurable).
 * - Attaches direct `storage.studyq.net` item-card PNG preview URLs via `testPoolQuestionPreview.ts`.
 * - Strictly decouples `saveMonthlyExamPaper` (Steps A+B ONLY: 0 `TestHangServlet` calls)
 *   from `assignMonthlyExamPaper` (Step C ONLY: 0 `TestPageRegServlet` calls, student-only `iden=1` targets).
 */

export const MONTHLY_EXAM_FAMILY = 'fa' as const;
export const MONTHLY_EXAM_ASS_NO = '1001' as const;
export const MONTHLY_EXAM_REG_PATH = examRegPath('fa');
export const MONTHLY_EXAM_HANG_PATH = examHangPath('fa');
export const MAX_MONTHLY_EXAM_ITEMS = 60;
export const MONTHLY_EXAM_HARD_ITEM_CEILING = 100;
export const MONTHLY_EXAM_PLAN_TTL_MS = 15 * 60 * 1000;

export interface FaTestGubunEntry {
  readonly id: FaTestGubunId;
  readonly code:
    | 'monthly_exam'
    | 'monthly_exam_advance'
    | 'unit_exam'
    | 'unit_exam_advance'
    | 'midterm_prep'
    | 'final_prep'
    | 'textbook_completion'
    | 'comprehensive_exam'
    | 'cumulative_test';
  readonly labelKo: string;
  readonly isMonthly: boolean;
  readonly isAdvance: boolean;
}

export type FaTestGubunId = 1161 | 1260 | 1180 | 1261 | 1162 | 1163 | 1550 | 1190 | 2030;

export const FA_TEST_GUBUN_CATALOG: Readonly<Record<FaTestGubunId, FaTestGubunEntry>> = Object.freeze({
  1161: Object.freeze({id: 1161, code: 'monthly_exam', labelKo: '월말평가', isMonthly: true, isAdvance: false}),
  1260: Object.freeze({id: 1260, code: 'monthly_exam_advance', labelKo: '월말평가(선행)', isMonthly: true, isAdvance: true}),
  1180: Object.freeze({id: 1180, code: 'unit_exam', labelKo: '단원평가', isMonthly: false, isAdvance: false}),
  1261: Object.freeze({id: 1261, code: 'unit_exam_advance', labelKo: '단원평가(선행)', isMonthly: false, isAdvance: true}),
  1162: Object.freeze({id: 1162, code: 'midterm_prep', labelKo: '중간고사대비', isMonthly: false, isAdvance: false}),
  1163: Object.freeze({id: 1163, code: 'final_prep', labelKo: '기말고사대비', isMonthly: false, isAdvance: false}),
  1550: Object.freeze({id: 1550, code: 'textbook_completion', labelKo: '교재 마무리 평가', isMonthly: false, isAdvance: false}),
  1190: Object.freeze({id: 1190, code: 'comprehensive_exam', labelKo: '총괄평가', isMonthly: false, isAdvance: false}),
  2030: Object.freeze({id: 2030, code: 'cumulative_test', labelKo: '누적 테스트', isMonthly: false, isAdvance: false}),
});

export const FA_TEST_GUBUN_IDS = Object.freeze(
  Object.keys(FA_TEST_GUBUN_CATALOG).map(Number) as FaTestGubunId[],
);

export function validateFaTestGubun(value: unknown): FaTestGubunEntry {
  const num = typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isSafeInteger(num)) {
    throw new GatedWriteRefusal('invalid_test_gubun');
  }
  const entry = (FA_TEST_GUBUN_CATALOG as Record<number, FaTestGubunEntry | undefined>)[num];
  if (!entry) {
    throw new GatedWriteRefusal('invalid_test_gubun');
  }
  return entry;
}

// ---- Candidate & Blueprint Models -----------------------------------------------------------------

const ITEM_KEY_RE = /^[1-9][0-9]{0,8}$/;
const POSITIVE_KEY_RE = /^[1-9][0-9]{0,14}$/;
const DIGITS_RE = /^[0-9]{1,15}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PUBLIC_FIELD_RE = /public|all|everyone|every|academy|school|wide|global|pool|grade/i;
const CLASS_FIELD_RE = /class|cls|group/i;
const OMR_RANK: Readonly<Record<ExamItemType, number>> = {obj: 0, sbj: 1, des: 2};

export interface CandidateExamItem {
  /** LMS `lecture_key` (1..MAX_EXAM_KEY) used for `storage.studyq.net` preview URLs. */
  key: string;
  /** Optional LMS `outer_lecture_key` (9-digit key staged by `SaveMunhang`; also read from `sourceFields.outer_lecture_key`). */
  outerLectureKey?: string;
  type: ExamItemType;
  unitName: string;
  patNo?: string;
  patName?: string;
  difficulty: string | number;
  points?: number;
  /** Optional `GetExamList` `sourceFields` (`obj_option`, `sbj_option`, `des_option`) for preview URLs. */
  sourceFields?: Readonly<Record<string, unknown>>;
  /** Optional inline wrong-history tags attached to this candidate. */
  wrongHistoryTags?: readonly string[];
}

export interface WrongHistoryEntry {
  itemKey: string;
  wrongCount?: number;
  lastWrongDate?: string;
  tags?: readonly string[];
}

export interface ItemCardPreviewRef {
  type: ExamItemType;
  url: string;
  source: 'original_previewDBExam_and_common_function_js';
  contentFetched: false;
}

export interface CuratedExamItem {
  key: string;
  /** Optional LMS `outer_lecture_key` staged by `SaveMunhang` when distinct from `key`. */
  outerLectureKey?: string;
  type: ExamItemType;
  unitName: string;
  patNo?: string;
  patName?: string;
  difficulty: string;
  points: number;
  wrongHistory: {
    matched: boolean;
    wrongCount: number;
    lastWrongDate: string | null;
    tags: string[];
  };
  previewUrls: ItemCardPreviewRef[];
}

export interface OmrOrderViolation {
  index: number;
  previousType: ExamItemType;
  currentType: ExamItemType;
}

export interface BlueprintBalanceReport {
  totalItems: number;
  maxItems: number;
  withinItemCap: boolean;
  unitDistribution: Record<string, number>;
  difficultyBreakdown: Record<string, number>;
  typeCounts: {obj: number; sbj: number; des: number};
  omrOrderValid: boolean;
  omrViolations: OmrOrderViolation[];
  totalPoints: number;
  pointsEqual100: boolean;
  wrongHistoryMatchedCount: number;
  wrongHistoryCoverageRatio: number;
}

export interface MonthlyExamBlueprint {
  version: 'monthly_exam_blueprint_v4';
  family: typeof MONTHLY_EXAM_FAMILY;
  assNo: typeof MONTHLY_EXAM_ASS_NO;
  testName: string;
  testgubunNo: FaTestGubunId;
  testgubunLabel: string;
  privateChk: 1;
  maxItems: number;
  items: CuratedExamItem[];
  candidatePool: CuratedExamItem[];
  balance: BlueprintBalanceReport;
  itemsSha256: string;
  blueprintSha256: string;
}

function validateTestName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim() || Array.from(value).length > MAX_TEST_NAME || CONTROL_RE.test(value)) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  return value;
}

function validateItemKey(value: unknown): string {
  if (typeof value !== 'string' || !ITEM_KEY_RE.test(value) || Number(value) > MAX_EXAM_KEY) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  return value;
}

function validateItemType(value: unknown): ExamItemType {
  if (typeof value !== 'string' || !(ITEM_TYPES as readonly string[]).includes(value)) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  return value as ExamItemType;
}

function validatePositivePoints(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  return Math.round(value * 100) / 100;
}

function buildItemPreviewUrls(
  candidate: CandidateExamItem,
  pins: {selectorSha256?: string; helpersSha256?: string} = {},
): ItemCardPreviewRef[] {
  const fields: Record<string, unknown> = candidate.sourceFields
    ? {...candidate.sourceFields}
    : {[`${candidate.type}_option`]: 'Y'};
  if (fields[`${candidate.type}_option`] === undefined) {
    fields[`${candidate.type}_option`] = 'Y';
  }
  return testPoolQuestionPreviewReferences(
    candidate.key,
    fields,
    pins.selectorSha256 ?? testPoolPreviewSourcePins.selector,
    pins.helpersSha256 ?? testPoolPreviewSourcePins.helpers,
  );
}

/** Distributes exact integer points summing to 100 across `count` items (1..100). */
export function distributeDefaultPoints(count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(100 / count);
  const remainder = 100 - base * count;
  return Array.from({length: count}, (_, i) => (i < remainder ? base + 1 : base));
}

function toCuratedItem(
  candidate: CandidateExamItem,
  wrongMap: ReadonlyMap<string, WrongHistoryEntry>,
  defaultPoints: number,
  pins?: {selectorSha256?: string; helpersSha256?: string},
): CuratedExamItem {
  const key = validateItemKey(candidate.key);
  const rawOuter = candidate.outerLectureKey ?? (
    candidate.sourceFields?.outer_lecture_key !== undefined && candidate.sourceFields?.outer_lecture_key !== null
      ? String(candidate.sourceFields.outer_lecture_key)
      : undefined
  );
  const outerLectureKey = rawOuter !== undefined ? validateItemKey(rawOuter) : undefined;
  const type = validateItemType(candidate.type);
  const unitName = typeof candidate.unitName === 'string' && candidate.unitName.trim()
    ? candidate.unitName.trim()
    : 'unspecified';
  const difficulty = String(candidate.difficulty ?? 'unspecified').trim() || 'unspecified';
  const wrongEntry = wrongMap.get(key);
  const inlineTags = [...(candidate.wrongHistoryTags ?? [])].filter(t => typeof t === 'string' && t.trim().length > 0);
  const entryTags = [...(wrongEntry?.tags ?? [])].filter(t => typeof t === 'string' && t.trim().length > 0);
  const mergedTags = [...new Set([...inlineTags, ...entryTags])];
  const wrongCount = wrongEntry?.wrongCount ?? (wrongEntry || inlineTags.length > 0 ? 1 : 0);
  const matched = wrongCount > 0 || mergedTags.length > 0;
  const points = candidate.points !== undefined ? validatePositivePoints(candidate.points) : defaultPoints;

  return {
    key,
    ...(outerLectureKey ? {outerLectureKey} : {}),
    type,
    unitName,
    ...(candidate.patNo ? {patNo: candidate.patNo} : {}),
    ...(candidate.patName ? {patName: candidate.patName} : {}),
    difficulty,
    points,
    wrongHistory: {
      matched,
      wrongCount,
      lastWrongDate: wrongEntry?.lastWrongDate ?? null,
      tags: mergedTags,
    },
    previewUrls: buildItemPreviewUrls(candidate, pins),
  };
}

/** Computes live coverage, difficulty, type breakdown, OMR order validation, and total points = 100 check. */
export function computeBlueprintBalance(items: readonly CuratedExamItem[], maxItems = MAX_MONTHLY_EXAM_ITEMS): BlueprintBalanceReport {
  const unitDistribution: Record<string, number> = {};
  const difficultyBreakdown: Record<string, number> = {};
  const typeCounts = {obj: 0, sbj: 0, des: 0};
  const omrViolations: OmrOrderViolation[] = [];
  let totalPointsRaw = 0;
  let wrongHistoryMatchedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    unitDistribution[item.unitName] = (unitDistribution[item.unitName] ?? 0) + 1;
    difficultyBreakdown[item.difficulty] = (difficultyBreakdown[item.difficulty] ?? 0) + 1;
    typeCounts[item.type] += 1;
    totalPointsRaw += item.points;
    if (item.wrongHistory.matched) wrongHistoryMatchedCount += 1;
    if (i > 0) {
      const prev = items[i - 1]!;
      if (OMR_RANK[item.type] < OMR_RANK[prev.type]) {
        omrViolations.push({index: i, previousType: prev.type, currentType: item.type});
      }
    }
  }

  const totalPoints = Math.round(totalPointsRaw * 100) / 100;
  const totalItems = items.length;
  return {
    totalItems,
    maxItems,
    withinItemCap: totalItems >= 1 && totalItems <= maxItems,
    unitDistribution,
    difficultyBreakdown,
    typeCounts,
    omrOrderValid: omrViolations.length === 0,
    omrViolations,
    totalPoints,
    pointsEqual100: Math.abs(totalPoints - 100) < 1e-6,
    wrongHistoryMatchedCount,
    wrongHistoryCoverageRatio: totalItems === 0 ? 0 : Math.round((wrongHistoryMatchedCount / totalItems) * 10000) / 10000,
  };
}

function finalizeBlueprint(base: {
  testName: string;
  testgubunNo: FaTestGubunId;
  testgubunLabel: string;
  maxItems: number;
  items: CuratedExamItem[];
  candidatePool: CuratedExamItem[];
}): MonthlyExamBlueprint {
  const balance = computeBlueprintBalance(base.items, base.maxItems);
  const itemsDigestPayload = base.items.map(i => ({key: i.key, type: i.type, points: i.points}));
  const itemsSha256 = sha256Hex(canonicalJson(itemsDigestPayload));
  const blueprintSha256 = sha256Hex(canonicalJson({
    version: 'monthly_exam_blueprint_v4',
    family: MONTHLY_EXAM_FAMILY,
    assNo: MONTHLY_EXAM_ASS_NO,
    testName: base.testName,
    testgubunNo: base.testgubunNo,
    privateChk: 1,
    itemsSha256,
  }));
  return {
    version: 'monthly_exam_blueprint_v4',
    family: MONTHLY_EXAM_FAMILY,
    assNo: MONTHLY_EXAM_ASS_NO,
    testName: base.testName,
    testgubunNo: base.testgubunNo,
    testgubunLabel: base.testgubunLabel,
    privateChk: 1,
    maxItems: base.maxItems,
    items: base.items,
    candidatePool: base.candidatePool,
    balance,
    itemsSha256,
    blueprintSha256,
  };
}

export interface CreateMonthlyExamBlueprintInput {
  testName: string;
  testgubunNo: number | string;
  candidates: readonly CandidateExamItem[];
  wrongHistory?: readonly WrongHistoryEntry[];
  /** Number of items to pick from `candidates` (defaults to all candidates up to `maxItems`). */
  targetCount?: number;
  /** Configurable item cap (defaults to `MAX_MONTHLY_EXAM_ITEMS = 60`, ceiling 100). */
  maxItems?: number;
  /** Prioritize candidates present in `wrongHistory` before non-wrong candidates (default: `true`). */
  boostWrongHistory?: boolean;
  /** Keep candidate order instead of grouping into OMR order (`obj -> sbj -> des`). Default: `false`. */
  preserveInputOrder?: boolean;
  /** Must be `1` or `'1'` if supplied; any other value refuses `public_scope_forbidden`. */
  private_chk?: unknown;
  previewPins?: {selectorSha256?: string; helpersSha256?: string};
}

/**
 * Builds an interactive `MonthlyExamBlueprint` from `GetExamList` candidates + student wrong-history tags,
 * attaching direct `storage.studyq.net` item-card PNG preview URLs and live balance metrics. Zero LMS writes.
 */
export function createMonthlyExamBlueprint(input: CreateMonthlyExamBlueprintInput): MonthlyExamBlueprint {
  if (input.private_chk !== undefined && input.private_chk !== 1 && input.private_chk !== '1') {
    throw new GatedWriteRefusal('public_scope_forbidden');
  }
  const gubun = validateFaTestGubun(input.testgubunNo);
  const testName = validateTestName(input.testName);
  const maxItems = input.maxItems ?? MAX_MONTHLY_EXAM_ITEMS;
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > MONTHLY_EXAM_HARD_ITEM_CEILING) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }

  const wrongMap = new Map<string, WrongHistoryEntry>();
  for (const entry of input.wrongHistory ?? []) {
    const key = validateItemKey(entry.itemKey);
    const existing = wrongMap.get(key);
    if (!existing) {
      wrongMap.set(key, {...entry, itemKey: key});
    } else {
      wrongMap.set(key, {
        itemKey: key,
        wrongCount: (existing.wrongCount ?? 1) + (entry.wrongCount ?? 1),
        lastWrongDate: [existing.lastWrongDate, entry.lastWrongDate].filter((d): d is string => Boolean(d)).sort().at(-1),
        tags: [...new Set([...(existing.tags ?? []), ...(entry.tags ?? [])])],
      });
    }
  }

  const seenKeys = new Set<string>();
  const allCurated: CuratedExamItem[] = [];
  for (const candidate of input.candidates) {
    const key = validateItemKey(candidate.key);
    if (seenKeys.has(key)) throw new GatedWriteRefusal('duplicate_item');
    seenKeys.add(key);
    allCurated.push(toCuratedItem(candidate, wrongMap, 1, input.previewPins));
  }

  const desiredCount = input.targetCount ?? allCurated.length;
  if (!Number.isSafeInteger(desiredCount) || desiredCount < 1) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  if (desiredCount > maxItems) {
    throw new GatedWriteRefusal('too_many_items');
  }

  const boost = input.boostWrongHistory !== false;
  const ranked = boost
    ? allCurated
      .map((item, idx) => ({item, idx}))
      .sort((a, b) => {
        if (a.item.wrongHistory.matched !== b.item.wrongHistory.matched) {
          return a.item.wrongHistory.matched ? -1 : 1;
        }
        if (a.item.wrongHistory.wrongCount !== b.item.wrongHistory.wrongCount) {
          return b.item.wrongHistory.wrongCount - a.item.wrongHistory.wrongCount;
        }
        const ad = a.item.wrongHistory.lastWrongDate ?? '';
        const bd = b.item.wrongHistory.lastWrongDate ?? '';
        if (ad !== bd) return bd.localeCompare(ad);
        return a.idx - b.idx;
      })
      .map(entry => entry.item)
    : [...allCurated];

  const pickedRaw = ranked.slice(0, Math.min(desiredCount, ranked.length));
  const pickedOrdered = input.preserveInputOrder ? pickedRaw : groupItemsByType(pickedRaw).items;

  // Assign default points summing cleanly to 100 when caller did not specify explicit points on every picked item
  const candidateByKey = new Map(input.candidates.map(c => [c.key, c]));
  const allHaveExplicitPoints = pickedOrdered.every(i => candidateByKey.get(i.key)?.points !== undefined);
  const defaultPts = distributeDefaultPoints(pickedOrdered.length);
  const items = pickedOrdered.map((item, idx) => ({
    ...item,
    points: allHaveExplicitPoints ? item.points : defaultPts[idx]!,
  }));

  const selectedKeys = new Set(items.map(i => i.key));
  const candidatePool = allCurated.filter(i => !selectedKeys.has(i.key));

  return finalizeBlueprint({
    testName,
    testgubunNo: gubun.id,
    testgubunLabel: gubun.labelKo,
    maxItems,
    items,
    candidatePool,
  });
}

// ---- Interactive Curation Operations --------------------------------------------------------------

export type CurationOp =
  | {op: 'add'; item: CandidateExamItem; index?: number; points?: number}
  | {op: 'remove'; key: string}
  | {op: 'swap'; replaceKey: string; withItem: CandidateExamItem; preservePoints?: boolean}
  | {op: 'reorder'; order: readonly string[]}
  | {op: 'reorder'; fromIndex: number; toIndex: number}
  | {op: 'reorder'; strategy: 'omr'}
  | {op: 'set_points'; key: string; points: number}
  | {op: 'set_points'; pointsByKey: Readonly<Record<string, number>>};

/**
 * Pure deterministic curation engine: applies `add`, `remove`, `swap`, `reorder`, and `set_points`
 * operations to a `MonthlyExamBlueprint` and recomputes coverage/balance metrics. Zero LMS writes.
 */
export function curateBlueprint(
  blueprint: MonthlyExamBlueprint,
  ops: readonly CurationOp[],
  options: {previewPins?: {selectorSha256?: string; helpersSha256?: string}} = {},
): MonthlyExamBlueprint {
  let items = blueprint.items.map(i => ({
    ...i,
    wrongHistory: {...i.wrongHistory, tags: [...i.wrongHistory.tags]},
    previewUrls: [...i.previewUrls],
  }));
  let candidatePool = blueprint.candidatePool.map(i => ({
    ...i,
    wrongHistory: {...i.wrongHistory, tags: [...i.wrongHistory.tags]},
    previewUrls: [...i.previewUrls],
  }));

  const emptyWrongMap = new Map<string, WrongHistoryEntry>();

  for (const op of ops) {
    switch (op.op) {
      case 'add': {
        if (items.length >= blueprint.maxItems) {
          throw new GatedWriteRefusal('too_many_items');
        }
        const key = validateItemKey(op.item.key);
        if (items.some(i => i.key === key)) {
          throw new GatedWriteRefusal('duplicate_item');
        }
        const fromPool = candidatePool.find(i => i.key === key);
        const curated = fromPool
          ? {
            ...fromPool,
            points: op.points !== undefined ? validatePositivePoints(op.points) : (op.item.points !== undefined ? validatePositivePoints(op.item.points) : fromPool.points),
          }
          : toCuratedItem(
            op.item,
            emptyWrongMap,
            op.points !== undefined ? validatePositivePoints(op.points) : 1,
            options.previewPins,
          );
        if (op.index !== undefined) {
          if (!Number.isSafeInteger(op.index) || op.index < 0 || op.index > items.length) {
            throw new GatedWriteRefusal('tool_input_invalid');
          }
          items.splice(op.index, 0, curated);
        } else {
          items.push(curated);
        }
        candidatePool = candidatePool.filter(i => i.key !== key);
        break;
      }
      case 'remove': {
        const idx = items.findIndex(i => i.key === op.key);
        if (idx < 0) throw new GatedWriteRefusal('item_not_found');
        const [removed] = items.splice(idx, 1);
        if (removed && !candidatePool.some(i => i.key === removed.key)) {
          candidatePool.push(removed);
        }
        break;
      }
      case 'swap': {
        const idx = items.findIndex(i => i.key === op.replaceKey);
        if (idx < 0) throw new GatedWriteRefusal('item_not_found');
        const newKey = validateItemKey(op.withItem.key);
        if (newKey !== op.replaceKey && items.some(i => i.key === newKey)) {
          throw new GatedWriteRefusal('duplicate_item');
        }
        const replaced = items[idx]!;
        const preservePoints = op.preservePoints !== false;
        const fromPool = candidatePool.find(i => i.key === newKey);
        const nextPoints = preservePoints
          ? replaced.points
          : (op.withItem.points !== undefined ? validatePositivePoints(op.withItem.points) : replaced.points);
        const replacement = fromPool
          ? {...fromPool, points: nextPoints}
          : toCuratedItem(op.withItem, emptyWrongMap, nextPoints, options.previewPins);
        items[idx] = replacement;
        candidatePool = candidatePool.filter(i => i.key !== newKey);
        if (replaced.key !== newKey && !candidatePool.some(i => i.key === replaced.key)) {
          candidatePool.push(replaced);
        }
        break;
      }
      case 'reorder': {
        if ('strategy' in op) {
          items = groupItemsByType(items).items;
        } else if ('order' in op) {
          if (op.order.length !== items.length) throw new GatedWriteRefusal('tool_input_invalid');
          const byKey = new Map(items.map(i => [i.key, i]));
          const reordered: CuratedExamItem[] = [];
          const seen = new Set<string>();
          for (const key of op.order) {
            const found = byKey.get(key);
            if (!found || seen.has(key)) throw new GatedWriteRefusal('tool_input_invalid');
            seen.add(key);
            reordered.push(found);
          }
          items = reordered;
        } else {
          const {fromIndex, toIndex} = op;
          if (
            !Number.isSafeInteger(fromIndex) || !Number.isSafeInteger(toIndex)
            || fromIndex < 0 || fromIndex >= items.length
            || toIndex < 0 || toIndex >= items.length
          ) {
            throw new GatedWriteRefusal('tool_input_invalid');
          }
          const [moved] = items.splice(fromIndex, 1);
          items.splice(toIndex, 0, moved!);
        }
        break;
      }
      case 'set_points': {
        if ('pointsByKey' in op) {
          const entries = Object.entries(op.pointsByKey);
          if (entries.length === 0) throw new GatedWriteRefusal('tool_input_invalid');
          const byKey = new Map(items.map(i => [i.key, i]));
          for (const [key, pts] of entries) {
            const target = byKey.get(key);
            if (!target) throw new GatedWriteRefusal('item_not_found');
            target.points = validatePositivePoints(pts);
          }
        } else {
          const target = items.find(i => i.key === op.key);
          if (!target) throw new GatedWriteRefusal('item_not_found');
          target.points = validatePositivePoints(op.points);
        }
        break;
      }
    }
  }

  return finalizeBlueprint({
    testName: blueprint.testName,
    testgubunNo: blueprint.testgubunNo,
    testgubunLabel: blueprint.testgubunLabel,
    maxItems: blueprint.maxItems,
    items,
    candidatePool,
  });
}

// ---- Decoupled Save (Steps A+B ONLY) --------------------------------------------------------------

export interface MonthlyExamSaveTransport {
  requireFreshAuth(): Promise<void>;
  /** Read-only GET on `TestPageRegServlet` (`CheckMunhang`, `AutoModify`). */
  readRoute(path: string): Promise<string>;
  /** Read-only paper item list check after `SaveMunhang`. */
  readPaperExamList(paperNo: string): Promise<readonly {outerLectureKey: number | null; selType: string}[]>;
  /** Write-class GET (`TestPageRegServlet?p_process=Auto`, `TestPageSelectServlet?reqCmd=SaveMunhang`). */
  writeGet(path: string): Promise<string>;
  /** Write-class multipart POST (`TestPageRegServlet?reqCmd=Save`). */
  writeMultipart(path: string, members: readonly (readonly [string, string])[]): Promise<string>;
}

export interface MonthlyExamSaveLedgerFence {
  beginSaveAB(context: {planSha256: string; itemsSha256: string; testgubunNo: FaTestGubunId}): Promise<void>;
  notePaperAllocated?(context: {planSha256: string; paperNo: string}): Promise<void>;
  markUncertain?(context: {planSha256: string; paperNo: string | null; reasonCode: string}): Promise<void>;
  settleSavedUnassigned?(context: {planSha256: string; paperNo: string; itemCount: number}): Promise<void>;
}

export interface MonthlyExamSavePlan {
  protocol: 'monthly_exam_save_ab_v4';
  phase: 'save_ab';
  family: typeof MONTHLY_EXAM_FAMILY;
  assNo: typeof MONTHLY_EXAM_ASS_NO;
  testName: string;
  testgubunNo: FaTestGubunId;
  testgubunLabel: string;
  privateChk: 1;
  items: ExamItem[];
  itemCount: number;
  typeCounts: {obj: number; sbj: number; des: number};
  totalPoints: number;
  itemsSha256: string;
  creationWireSha256: string;
  planSha256: string;
  createdAt: string;
  expiresAt: string;
  writesAttempted: 0;
  testHangCalls: 0;
  automaticRetryAllowed: false;
}

export function computeMonthlyExamSavePlanSha256(input: {
  testName: string;
  testgubunNo: FaTestGubunId;
  items: readonly ExamItem[];
  creationWireSha256: string;
}): string {
  return sha256Hex(canonicalJson({
    protocol: 'monthly_exam_save_ab_v4',
    phase: 'save_ab',
    family: MONTHLY_EXAM_FAMILY,
    assNo: MONTHLY_EXAM_ASS_NO,
    privateChk: 1,
    testName: input.testName,
    testgubunNo: input.testgubunNo,
    items: input.items,
    creationWireSha256: input.creationWireSha256,
  }));
}

/**
 * `--dry-run` plan for Steps A+B paper creation (`Auto -> SaveMunhang -> CheckMunhang -> Save`).
 * Performs 0 HTTP requests and validates `fa` `testgubun`, `private_chk=1`, item cap, OMR order, and total points.
 */
export function planMonthlyExamSave(
  blueprint: MonthlyExamBlueprint,
  options: {
    now?: number;
    expectedWireHashes?: ExpectedExamWireHashes;
    allowNon100Points?: boolean;
  } = {},
): MonthlyExamSavePlan {
  if (blueprint.family !== MONTHLY_EXAM_FAMILY || blueprint.privateChk !== 1) {
    throw new GatedWriteRefusal('public_scope_forbidden');
  }
  const gubun = validateFaTestGubun(blueprint.testgubunNo);
  const testName = validateTestName(blueprint.testName);
  const balance = computeBlueprintBalance(blueprint.items, blueprint.maxItems);
  if (balance.totalItems < 1) throw new GatedWriteRefusal('tool_input_invalid');
  if (balance.totalItems > blueprint.maxItems || balance.totalItems > MONTHLY_EXAM_HARD_ITEM_CEILING) {
    throw new GatedWriteRefusal('too_many_items');
  }
  if (!balance.omrOrderValid) throw new GatedWriteRefusal('invalid_item_order');
  if (!options.allowNon100Points && !balance.pointsEqual100) {
    throw new GatedWriteRefusal('invalid_points_total');
  }

  const seen = new Set<string>();
  const items: ExamItem[] = blueprint.items.map(item => {
    const key = validateItemKey(item.outerLectureKey ?? item.key);
    const type = validateItemType(item.type);
    if (seen.has(key)) throw new GatedWriteRefusal('duplicate_item');
    seen.add(key);
    return {key, type};
  });

  const creationWireSha256 = expectedExamPageHash('fa', 'creation', options.expectedWireHashes);
  const planSha256 = computeMonthlyExamSavePlanSha256({
    testName,
    testgubunNo: gubun.id,
    items,
    creationWireSha256,
  });
  const nowMs = options.now ?? Date.now();
  return {
    protocol: 'monthly_exam_save_ab_v4',
    phase: 'save_ab',
    family: MONTHLY_EXAM_FAMILY,
    assNo: MONTHLY_EXAM_ASS_NO,
    testName,
    testgubunNo: gubun.id,
    testgubunLabel: gubun.labelKo,
    privateChk: 1,
    items,
    itemCount: items.length,
    typeCounts: balance.typeCounts,
    totalPoints: balance.totalPoints,
    itemsSha256: blueprint.itemsSha256,
    creationWireSha256,
    planSha256,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + MONTHLY_EXAM_PLAN_TTL_MS).toISOString(),
    writesAttempted: 0,
    testHangCalls: 0,
    automaticRetryAllowed: false,
  };
}

/** Builds step B multipart members for `fa` paper creation without requiring any student targets. */
export function buildMonthlyPaperSaveMembers(
  page: CreationPage,
  spec: {testName: string; testgubunNo: FaTestGubunId},
  staged: StagedPaper,
): [string, string][] {
  const overrides = new Map<string, string>([
    ['p_process', 'Save'],
    ['testname', spec.testName],
    ['keyword_title', spec.testName],
    ['title_option', ''],
    ['testgubun', String(spec.testgubunNo)],
    ['private_chk', '1'],
    ['total', String(staged.totalCnt)],
    ['object', staged.totalObject],
    ['subjectquestion', staged.totalSubject],
    ['descriptquestion', staged.totalDescript],
    ['grade', staged.gradeNo],
    ['subject', staged.subjectNo],
    ['book', staged.bookNo],
    ['bunit1', staged.startBunitNo],
    ['munit1', staged.startMunitNo],
    ['bunit2', staged.endBunitNo],
    ['munit2', staged.endMunitNo],
    ['p_original_testno', page.testno],
    ['makecollege', page.makecollege!],
  ]);
  const done = new Set<string>();
  const out: [string, string][] = [];
  for (const [name, value] of page.members) {
    if (!overrides.has(name)) {
      out.push([name, value]);
      continue;
    }
    if (done.has(name)) continue;
    done.add(name);
    out.push([name, overrides.get(name)!]);
  }
  for (const [name, value] of overrides) {
    if (!done.has(name)) out.push([name, value]);
  }
  return out;
}

export interface SaveMonthlyExamPaperParams {
  blueprint: MonthlyExamBlueprint;
  plan: MonthlyExamSavePlan;
  approvedPlanSha256?: string;
  now?: number;
  expectedWireHashes?: ExpectedExamWireHashes;
  allowNon100Points?: boolean;
  ledgerFence?: MonthlyExamSaveLedgerFence;
}

export type SaveMonthlyExamPaperResult =
  | {
    status: 'saved_unassigned';
    effectStatus: 'confirmed';
    phase: 'save_ab';
    family: typeof MONTHLY_EXAM_FAMILY;
    paperNo: string;
    testName: string;
    testgubunNo: FaTestGubunId;
    itemCount: number;
    assigned: false;
    testHangCalls: 0;
    readbackVerified: true;
    writesAttempted: 3;
    automaticRetryAllowed: false;
  }
  | {
    status: 'uncertain' | 'unverified';
    effectStatus: 'uncertain';
    phase: 'save_ab';
    family: typeof MONTHLY_EXAM_FAMILY;
    paperNo: string | null;
    reasonCode: string;
    assigned: false;
    testHangCalls: 0;
    readbackVerified: false;
    writesAttempted: number;
    automaticRetryAllowed: false;
    stageDiagnostic?: SaveMunhangDiagnostic;
  };

/**
 * Decoupled Steps A+B ONLY: `Auto -> SaveMunhang -> CheckMunhang -> Save` + `AutoModify` readback.
 * Saves the paper and returns `paperNo` WITHOUT assigning to any student (0 `TestHangServlet` calls!).
 */
export async function saveMonthlyExamPaper(
  transport: MonthlyExamSaveTransport,
  params: SaveMonthlyExamPaperParams,
): Promise<SaveMonthlyExamPaperResult> {
  if (!params.approvedPlanSha256 || !SHA256_HEX.test(params.approvedPlanSha256)) {
    throw new GatedWriteRefusal('user_approval_required');
  }
  const nowMs = params.now ?? Date.now();
  const recomputedPlan = planMonthlyExamSave(params.blueprint, {
    now: nowMs,
    expectedWireHashes: params.expectedWireHashes,
    allowNon100Points: params.allowNon100Points,
  });
  if (
    params.plan.planSha256 !== recomputedPlan.planSha256
    || params.approvedPlanSha256 !== recomputedPlan.planSha256
  ) {
    throw new GatedWriteRefusal('approval_plan_mismatch');
  }
  const expiresMs = Date.parse(params.plan.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    throw new GatedWriteRefusal('approval_expired');
  }

  await transport.requireFreshAuth();

  await params.ledgerFence?.beginSaveAB({
    planSha256: recomputedPlan.planSha256,
    itemsSha256: recomputedPlan.itemsSha256,
    testgubunNo: recomputedPlan.testgubunNo,
  });

  // Step A.1: allocating GET (`TestPageRegServlet?p_process=Auto`)
  let autoHtml: string;
  try {
    autoHtml = await transport.writeGet(autoPath('fa'));
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: null, reasonCode: 'transport_uncertain'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: null,
      reasonCode: 'transport_uncertain',
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  const paperNo = autoPageTestno(autoHtml);
  if (paperNo) {
    await params.ledgerFence?.notePaperAllocated?.({planSha256: recomputedPlan.planSha256, paperNo});
  }
  const observedHash = examPageSha256('creation', autoHtml);
  if (observedHash === null || observedHash !== recomputedPlan.creationWireSha256) {
    throw new GatedWriteRefusal('wire_hash_mismatch');
  }
  const page = parseCreationPage(autoHtml, 'fa', {testgubunNo: recomputedPlan.testgubunNo});

  // Step A.2: stage items (`SaveMunhang`) + readback via `readPaperExamList`
  let stagedBody: string;
  try {
    stagedBody = await transport.writeGet(saveMunhangPath('fa', page.testno, recomputedPlan.testName, recomputedPlan.items));
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode: 'transport_uncertain'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode: 'transport_uncertain',
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 2,
      automaticRetryAllowed: false,
    };
  }
  const stagedAnswer = parseSaveMunhang(stagedBody);
  if (stagedAnswer.kind === 'conflict' || stagedAnswer.kind === 'unreadable') {
    const reasonCode = stagedAnswer.kind === 'conflict' ? 'stage_conflict' : 'exam_response_unverified';
    const stageDiagnostic = stagedAnswer.kind === 'unreadable' ? diagnoseSaveMunhang(stagedBody) : undefined;
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode,
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 2,
      automaticRetryAllowed: false,
      ...(stageDiagnostic ? {stageDiagnostic} : {}),
    };
  }
  try {
    const stagedList = await transport.readPaperExamList(page.testno);
    if (stagedList.length !== stagedAnswer.staged.totalCnt) {
      throw new Error('exam_readback_unverified');
    }
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode: 'exam_readback_unverified'});
    return {
      status: 'unverified',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode: 'exam_readback_unverified',
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 2,
      automaticRetryAllowed: false,
    };
  }

  // Step B.1: pre-save check (`CheckMunhang`)
  const objectviews = page.members.find(([n]) => n === 'objectviews')?.[1] ?? '';
  const checkHtml = await transport.readRoute(checkMunhangPath('fa', page.testno, stagedAnswer.staged, objectviews, nowMs));
  const checkResult = parseCheckMunhang(checkHtml);
  if (checkResult.kind === 'refused') {
    throw new GatedWriteRefusal(checkResult.code);
  }

  // Step B.2: save paper (`TestPageRegServlet?reqCmd=Save`, multipart)
  const saveMembers = buildMonthlyPaperSaveMembers(
    page,
    {testName: recomputedPlan.testName, testgubunNo: recomputedPlan.testgubunNo},
    stagedAnswer.staged,
  );
  let savedBody: string;
  try {
    savedBody = await transport.writeMultipart(paperSavePath('fa'), saveMembers);
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode: 'transport_uncertain'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode: 'transport_uncertain',
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 3,
      automaticRetryAllowed: false,
    };
  }
  const saveLogic = parseSaveLogic(savedBody);
  if (saveLogic !== 'UPLOAD_OK') {
    const reasonCode = saveLogic === 'UPLOAD_FAIL' ? 'save_failed' : 'exam_response_unverified';
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode,
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 3,
      automaticRetryAllowed: false,
    };
  }

  // Step B.3: readback via `AutoModify`
  try {
    const modifyHtml = await transport.readRoute(autoModifyPath('fa', page.testno));
    const modify = parseAutoModify(modifyHtml);
    if (!modify || modify.testno !== page.testno || modify.testname !== recomputedPlan.testName) {
      throw new Error('exam_readback_unverified');
    }
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputedPlan.planSha256, paperNo: page.testno, reasonCode: 'exam_readback_unverified'});
    return {
      status: 'unverified',
      effectStatus: 'uncertain',
      phase: 'save_ab',
      family: 'fa',
      paperNo: page.testno,
      reasonCode: 'exam_readback_unverified',
      assigned: false,
      testHangCalls: 0,
      readbackVerified: false,
      writesAttempted: 3,
      automaticRetryAllowed: false,
    };
  }

  await params.ledgerFence?.settleSavedUnassigned?.({
    planSha256: recomputedPlan.planSha256,
    paperNo: page.testno,
    itemCount: stagedAnswer.staged.totalCnt,
  });

  return {
    status: 'saved_unassigned',
    effectStatus: 'confirmed',
    phase: 'save_ab',
    family: 'fa',
    paperNo: page.testno,
    testName: recomputedPlan.testName,
    testgubunNo: recomputedPlan.testgubunNo,
    itemCount: stagedAnswer.staged.totalCnt,
    assigned: false,
    testHangCalls: 0,
    readbackVerified: true,
    writesAttempted: 3,
    automaticRetryAllowed: false,
  };
}

// ---- Decoupled Assign (Step C ONLY) ---------------------------------------------------------------

export interface MonthlyExamAssignTransport {
  requireFreshAuth(): Promise<void>;
  /** Read-only GET on `TestHangServlet` (`Main`, `Validate`). */
  readHangRoute(path: string): Promise<string>;
  /** Write-class GET on `TestHangServlet` (`Save`). */
  writeHangGet(path: string): Promise<string>;
}

export interface MonthlyExamAssignLedgerFence {
  beginAssignC(context: {planSha256: string; paperNo: string; scopeKey: string; targets: readonly string[]}): Promise<void>;
  markUncertain?(context: {planSha256: string; paperNo: string; reasonCode: string}): Promise<void>;
  settleAssigned?(context: {planSha256: string; paperNo: string}): Promise<void>;
}

export interface MonthlyExamAssignTargetInput {
  studentName: string;
  studentKey: string;
  gradeNo: string;
  clsNo: string;
  iden?: unknown;
}

export interface MonthlyExamAssignInput {
  paperNo: string;
  testName: string;
  munhangCount: number;
  targets: readonly MonthlyExamAssignTargetInput[];
  start: string;
  end: string;
  testingMinutes: number;
}

export interface MonthlyExamAssignPlan {
  protocol: 'monthly_exam_assign_c_v4';
  phase: 'assign_c';
  family: typeof MONTHLY_EXAM_FAMILY;
  paperNo: string;
  testName: string;
  munhangCount: number;
  targets: ExamTarget[];
  targetStrings: string[];
  studentKeys: string[];
  scopeKey: string;
  start: string;
  end: string;
  testingMinutes: number;
  assignmentWireSha256: string;
  planSha256: string;
  createdAt: string;
  expiresAt: string;
  writesAttempted: 0;
  testPageRegCalls: 0;
  automaticRetryAllowed: false;
}

function qualifyAssignTargets(rawTargets: unknown): ExamTarget[] {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    throw new GatedWriteRefusal('public_scope_forbidden');
  }
  if (rawTargets.length > MAX_TARGETS) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  const knownTargetKeys = new Set(['studentName', 'studentKey', 'gradeNo', 'clsNo', 'iden']);
  const targets: ExamTarget[] = [];
  for (const raw of rawTargets) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new GatedWriteRefusal('tool_input_invalid');
    }
    const r = raw as Record<string, unknown>;
    const unknownKeys = Object.keys(r).filter(k => !knownTargetKeys.has(k));
    if (unknownKeys.some(k => CLASS_FIELD_RE.test(k))) throw new GatedWriteRefusal('class_target_deferred');
    if (unknownKeys.some(k => PUBLIC_FIELD_RE.test(k))) throw new GatedWriteRefusal('public_scope_forbidden');
    if (unknownKeys.length > 0) throw new GatedWriteRefusal('tool_input_invalid');

    if (r.iden !== undefined && r.iden !== 1 && r.iden !== '1') {
      if (r.iden === 2 || r.iden === '2') throw new GatedWriteRefusal('class_target_deferred');
      if (r.iden === 3 || r.iden === '3') throw new GatedWriteRefusal('public_scope_forbidden');
      throw new GatedWriteRefusal('tool_input_invalid');
    }
    if (
      typeof r.studentName !== 'string'
      || r.studentName.length === 0
      || r.studentName !== r.studentName.trim()
      || Array.from(r.studentName).length > MAX_STUDENT_NAME
      || CONTROL_RE.test(r.studentName)
    ) {
      throw new GatedWriteRefusal('tool_input_invalid');
    }
    if (typeof r.studentKey !== 'string' || !POSITIVE_KEY_RE.test(r.studentKey)) {
      throw new GatedWriteRefusal('tool_input_invalid');
    }
    if (
      typeof r.gradeNo !== 'string' || !DIGITS_RE.test(r.gradeNo)
      || typeof r.clsNo !== 'string' || !DIGITS_RE.test(r.clsNo)
    ) {
      throw new GatedWriteRefusal('tool_input_invalid');
    }
    targets.push({
      studentName: r.studentName,
      studentKey: r.studentKey,
      gradeNo: r.gradeNo,
      clsNo: r.clsNo,
    });
  }
  const uniqueKeys = new Set(targets.map(t => t.studentKey));
  if (uniqueKeys.size !== targets.length) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  return targets.sort((a, b) => (sortedTargetStrings([a])[0]! < sortedTargetStrings([b])[0]! ? -1 : 1));
}

export function computeMonthlyExamAssignPlanSha256(input: {
  paperNo: string;
  testName: string;
  munhangCount: number;
  targetStrings: readonly string[];
  start: string;
  end: string;
  testingMinutes: number;
  assignmentWireSha256: string;
}): string {
  return sha256Hex(canonicalJson({
    protocol: 'monthly_exam_assign_c_v4',
    phase: 'assign_c',
    family: MONTHLY_EXAM_FAMILY,
    paperNo: input.paperNo,
    testName: input.testName,
    munhangCount: input.munhangCount,
    targetStrings: [...input.targetStrings],
    start: input.start,
    end: input.end,
    testingMinutes: input.testingMinutes,
    assignmentWireSha256: input.assignmentWireSha256,
  }));
}

/**
 * `--dry-run` plan for Step C ONLY (`TestHangServlet`).
 * Refuses class targets (`class_target_deferred`) and grade/public targets (`public_scope_forbidden`) with 0 HTTP requests.
 */
export function planMonthlyExamAssign(
  input: MonthlyExamAssignInput,
  options: {now?: number; expectedWireHashes?: ExpectedExamWireHashes} = {},
): MonthlyExamAssignPlan {
  const knownKeys = new Set(['paperNo', 'testName', 'munhangCount', 'targets', 'start', 'end', 'testingMinutes']);
  const unknownKeys = Object.keys(input).filter(k => !knownKeys.has(k));
  if (unknownKeys.some(k => CLASS_FIELD_RE.test(k))) throw new GatedWriteRefusal('class_target_deferred');
  if (unknownKeys.some(k => PUBLIC_FIELD_RE.test(k))) throw new GatedWriteRefusal('public_scope_forbidden');
  if (unknownKeys.length > 0) throw new GatedWriteRefusal('tool_input_invalid');

  if (typeof input.paperNo !== 'string' || !POSITIVE_KEY_RE.test(input.paperNo)) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  const testName = validateTestName(input.testName);
  if (!Number.isSafeInteger(input.munhangCount) || input.munhangCount < 1 || input.munhangCount > 200) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  const startParsed = parseLocalDateTime(input.start);
  const endParsed = parseLocalDateTime(input.end);
  if (startParsed.epoch >= endParsed.epoch) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }
  if (!Number.isSafeInteger(input.testingMinutes) || input.testingMinutes < 1 || input.testingMinutes > 300) {
    throw new GatedWriteRefusal('tool_input_invalid');
  }

  const targets = qualifyAssignTargets(input.targets);
  const targetStrings = sortedTargetStrings(targets);
  const scopeKey = examScopeKey('fa', targets);
  const assignmentWireSha256 = expectedExamPageHash('fa', 'assignment', options.expectedWireHashes);
  const planSha256 = computeMonthlyExamAssignPlanSha256({
    paperNo: input.paperNo,
    testName,
    munhangCount: input.munhangCount,
    targetStrings,
    start: input.start,
    end: input.end,
    testingMinutes: input.testingMinutes,
    assignmentWireSha256,
  });
  const nowMs = options.now ?? Date.now();
  return {
    protocol: 'monthly_exam_assign_c_v4',
    phase: 'assign_c',
    family: MONTHLY_EXAM_FAMILY,
    paperNo: input.paperNo,
    testName,
    munhangCount: input.munhangCount,
    targets,
    targetStrings,
    studentKeys: targets.map(t => t.studentKey).sort((a, b) => Number(a) - Number(b)),
    scopeKey,
    start: input.start,
    end: input.end,
    testingMinutes: input.testingMinutes,
    assignmentWireSha256,
    planSha256,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + MONTHLY_EXAM_PLAN_TTL_MS).toISOString(),
    writesAttempted: 0,
    testPageRegCalls: 0,
    automaticRetryAllowed: false,
  };
}

export interface AssignMonthlyExamPaperParams {
  plan: MonthlyExamAssignPlan;
  approvedPlanSha256?: string;
  now?: number;
  expectedWireHashes?: ExpectedExamWireHashes;
  ledgerFence?: MonthlyExamAssignLedgerFence;
}

export type AssignMonthlyExamPaperResult =
  | {
    status: 'assigned_confirmed';
    effectStatus: 'confirmed';
    phase: 'assign_c';
    family: typeof MONTHLY_EXAM_FAMILY;
    paperNo: string;
    scopeKey: string;
    assignedStudentKeys: string[];
    targetCount: number;
    testPageRegCalls: 0;
    readbackVerified: true;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  }
  | {
    status: 'uncertain' | 'unverified';
    effectStatus: 'uncertain';
    phase: 'assign_c';
    family: typeof MONTHLY_EXAM_FAMILY;
    paperNo: string;
    scopeKey: string;
    reasonCode: string;
    testPageRegCalls: 0;
    readbackVerified: false;
    writesAttempted: 1;
    automaticRetryAllowed: false;
  };

/**
 * Decoupled Step C ONLY (`TestHangServlet`: `Main` -> `Validate` -> `Save` -> `Validate` readback).
 * Strictly student-only (`iden=1`), 0 calls to `TestPageRegServlet`, 0 auto-retries.
 */
export async function assignMonthlyExamPaper(
  transport: MonthlyExamAssignTransport,
  params: AssignMonthlyExamPaperParams,
): Promise<AssignMonthlyExamPaperResult> {
  if (!params.approvedPlanSha256 || !SHA256_HEX.test(params.approvedPlanSha256)) {
    throw new GatedWriteRefusal('user_approval_required');
  }
  const nowMs = params.now ?? Date.now();
  const recomputed = planMonthlyExamAssign(
    {
      paperNo: params.plan.paperNo,
      testName: params.plan.testName,
      munhangCount: params.plan.munhangCount,
      targets: params.plan.targets,
      start: params.plan.start,
      end: params.plan.end,
      testingMinutes: params.plan.testingMinutes,
    },
    {now: nowMs, expectedWireHashes: params.expectedWireHashes},
  );
  if (
    params.plan.planSha256 !== recomputed.planSha256
    || params.approvedPlanSha256 !== recomputed.planSha256
  ) {
    throw new GatedWriteRefusal('approval_plan_mismatch');
  }
  const expiresMs = Date.parse(params.plan.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    throw new GatedWriteRefusal('approval_expired');
  }

  await transport.requireFreshAuth();

  // Step C.1: read `TestHangServlet?p_process=Main&p_no=<paperNo>` and verify pinned wire hash
  const mainHtml = await transport.readHangRoute(assignMainPath('fa', recomputed.paperNo));
  const observedHash = examPageSha256('assignment', mainHtml);
  if (observedHash === null || observedHash !== recomputed.assignmentWireSha256) {
    throw new GatedWriteRefusal('wire_hash_mismatch');
  }

  const assignChange: ExamAssignChange = {
    steps: 'C',
    family: 'fa',
    testName: recomputed.testName,
    testno: recomputed.paperNo,
    munhangCount: recomputed.munhangCount,
    targets: recomputed.targets,
    start: recomputed.start,
    end: recomputed.end,
    testingMinutes: recomputed.testingMinutes,
  };

  // Step C.2: pre-assign duplicate check (`Validate`)
  const beforeBody = await transport.readHangRoute(assignPath('fa', 'Validate', assignChange, recomputed.paperNo, recomputed.munhangCount, nowMs));
  const before = parseValidate(beforeBody);
  if (before.kind === 'unreadable') throw new GatedWriteRefusal('assign_validate_unreadable');
  if (before.kind === 'names') throw new GatedWriteRefusal('assign_duplicate');

  await params.ledgerFence?.beginAssignC({
    planSha256: recomputed.planSha256,
    paperNo: recomputed.paperNo,
    scopeKey: recomputed.scopeKey,
    targets: recomputed.targetStrings,
  });

  // Step C.3: single `Save` GET (0 auto-retries)
  let saveBody: string;
  try {
    saveBody = await transport.writeHangGet(assignPath('fa', 'Save', assignChange, recomputed.paperNo, recomputed.munhangCount, nowMs));
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputed.planSha256, paperNo: recomputed.paperNo, reasonCode: 'transport_uncertain'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'assign_c',
      family: 'fa',
      paperNo: recomputed.paperNo,
      scopeKey: recomputed.scopeKey,
      reasonCode: 'transport_uncertain',
      testPageRegCalls: 0,
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }
  if (parseValidate(saveBody).kind !== 'success') {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputed.planSha256, paperNo: recomputed.paperNo, reasonCode: 'assign_failed'});
    return {
      status: 'uncertain',
      effectStatus: 'uncertain',
      phase: 'assign_c',
      family: 'fa',
      paperNo: recomputed.paperNo,
      scopeKey: recomputed.scopeKey,
      reasonCode: 'assign_failed',
      testPageRegCalls: 0,
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  // Step C.4: readback (`Validate` must now list every target)
  try {
    const afterBody = await transport.readHangRoute(assignPath('fa', 'Validate', assignChange, recomputed.paperNo, recomputed.munhangCount, nowMs));
    const after = parseValidate(afterBody);
    if (after.kind !== 'names' || !validateNamesAll(after.text, recomputed.targets)) {
      throw new Error('exam_readback_unverified');
    }
  } catch {
    await params.ledgerFence?.markUncertain?.({planSha256: recomputed.planSha256, paperNo: recomputed.paperNo, reasonCode: 'exam_readback_unverified'});
    return {
      status: 'unverified',
      effectStatus: 'uncertain',
      phase: 'assign_c',
      family: 'fa',
      paperNo: recomputed.paperNo,
      scopeKey: recomputed.scopeKey,
      reasonCode: 'exam_readback_unverified',
      testPageRegCalls: 0,
      readbackVerified: false,
      writesAttempted: 1,
      automaticRetryAllowed: false,
    };
  }

  await params.ledgerFence?.settleAssigned?.({
    planSha256: recomputed.planSha256,
    paperNo: recomputed.paperNo,
  });

  return {
    status: 'assigned_confirmed',
    effectStatus: 'confirmed',
    phase: 'assign_c',
    family: 'fa',
    paperNo: recomputed.paperNo,
    scopeKey: recomputed.scopeKey,
    assignedStudentKeys: recomputed.studentKeys,
    targetCount: recomputed.targets.length,
    testPageRegCalls: 0,
    readbackVerified: true,
    writesAttempted: 1,
    automaticRetryAllowed: false,
  };
}
