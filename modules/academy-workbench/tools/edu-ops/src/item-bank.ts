import type { AcademyHttpClient } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import type { TestPoolScope } from '../../../../../apps/academy/dc-gang-a/src/lms/testPoolReadProtocol.ts';
import type { AcademyReadCache, ItemBankEntryRow } from './cache.ts';
import {
  EXIT_REFUSED,
  EduOpsError,
  KEY_DIGITS,
  executeInStrictReadMode,
  isValidIsoDate,
  refuse,
  type CacheMeta,
} from './types.ts';

export const ITEM_CARD_STORAGE_ORIGIN = 'https://storage.studyq.net/data/contents/exam' as const;
export const ITEM_CARD_TYPES = ['obj', 'sbj', 'des'] as const;
export type ItemCardType = (typeof ITEM_CARD_TYPES)[number];

export interface ItemCardPreview {
  type: ItemCardType;
  url: string;
}

/**
 * Deterministic direct `storage.studyq.net` item-card PNG URL formula
 * matching `testPoolQuestionPreview.ts` (`getExamPath` + `getExamCardImageFileName`):
 * `https://storage.studyq.net/data/contents/exam/d6-<3d>/d4-<2d>/d2-<2d>/ek-<key>/<key>-examcard-<type>.png`
 */
export function computeItemCardUrl(lectureKey: string, type: ItemCardType = 'obj'): string {
  if (!/^[1-9][0-9]{0,8}$/.test(lectureKey)) {
    throw new EduOpsError(
      EXIT_REFUSED,
      'invalid_input',
      'item_card_key_invalid',
      ['lectureKey'],
      'lectureKey must be 1 to 9 digits with no leading zero.',
    );
  }
  const key = Number(lectureKey);
  const d6 = ('000' + Math.floor(key / 1_000_000)).slice(-3);
  const d4 = ('00' + Math.floor((key % 1_000_000) / 10_000)).slice(-2);
  const d2 = ('00' + Math.floor((key % 10_000) / 100)).slice(-2);
  return `${ITEM_CARD_STORAGE_ORIGIN}/d6-${d6}/d4-${d4}/d2-${d2}/ek-${lectureKey}/${lectureKey}-examcard-${type}.png`;
}

/**
 * Computes item-card preview PNG URLs for all active option types (`obj`, `sbj`, `des`).
 * If sourceFields explicitly carry `obj_option`/`sbj_option`/`des_option`, emits URLs for
 * each `'D' | 'Y'` option; otherwise emits the primary `'obj'` card URL.
 */
export function computeItemCardPreviews(
  lectureKey: string,
  sourceFields?: Readonly<Record<string, unknown>>,
): ItemCardPreview[] {
  if (!/^[1-9][0-9]{0,8}$/.test(lectureKey)) return [];
  if (sourceFields) {
    const hasOptionFlags = ITEM_CARD_TYPES.some((t) => sourceFields[`${t}_option`] !== undefined);
    if (hasOptionFlags) {
      const matched: ItemCardPreview[] = [];
      for (const type of ITEM_CARD_TYPES) {
        const flag = sourceFields[`${type}_option`];
        if (flag === 'D' || flag === 'Y') {
          matched.push({ type, url: computeItemCardUrl(lectureKey, type) });
        }
      }
      if (matched.length > 0) return matched;
    }
  }
  return [{ type: 'obj', url: computeItemCardUrl(lectureKey, 'obj') }];
}

export interface ItemBankRuntimeDeps {
  cache: AcademyReadCache;
  withLmsClient: <T>(fn: (client: AcademyHttpClient) => Promise<T>) => Promise<{ value: T; lmsCalls: number }>;
  fresh?: boolean;
  cacheOnly?: boolean;
}

export interface ItemBankScopeInput {
  cl1?: number;
  cl2?: number;
  cl3?: number;
  cl4?: number;
}

function normalizeScope(input: ItemBankScopeInput): TestPoolScope {
  const cl1 = input.cl1 ?? 0;
  const cl2 = input.cl2 ?? 0;
  const cl3 = input.cl3 ?? 0;
  const cl4 = input.cl4 ?? 0;
  for (const [name, val] of [
    ['cl1', cl1],
    ['cl2', cl2],
    ['cl3', cl3],
    ['cl4', cl4],
  ] as const) {
    if (!Number.isInteger(val) || val < 0 || val > 999_999_999) {
      refuse('invalid_input', `${name}_invalid`, [name], `${name} must be a non-negative integer.`);
    }
  }
  if ((cl2 > 0 && cl1 === 0) || (cl3 > 0 && cl2 === 0) || (cl4 > 0 && cl3 === 0)) {
    refuse(
      'invalid_input',
      'category_scope_hierarchy_invalid',
      ['cl1', 'cl2', 'cl3', 'cl4'],
      'Specify curriculum levels in parent-to-child order: cl1 -> cl2 -> cl3 -> cl4.',
    );
  }
  return { cl1, cl2, cl3, cl4 };
}

function scopeKeyOf(scope: TestPoolScope): string {
  return `${scope.cl1}_${scope.cl2}_${scope.cl3}_${scope.cl4}`;
}

export async function readItemBankCategories(
  deps: ItemBankRuntimeDeps,
  input: ItemBankScopeInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const scope = normalizeScope(input);
  const scopeKey = scopeKeyOf(scope);
  const cacheKey = `item_bank:categories:${scopeKey}`;

  if (!deps.fresh) {
    const cached = deps.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier0_immutable',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }

  if (deps.cacheOnly) {
    refuse(
      'invalid_input',
      'cache_miss',
      ['academy_read', cacheKey],
      'Category slice is not cached locally; re-run without --cache-only.',
    );
  }

  const { value, lmsCalls } = await deps.withLmsClient((client) =>
    executeInStrictReadMode(() => client.inspectTestPoolCategoryTree(scope)),
  );

  const data: Record<string, unknown> = {
    scope: value.scope,
    categories: value.nodes,
    totalCount: value.nodes.length,
    selectorSha256: value.selectorSha256,
    sourceSha256: value.sourceSha256,
    observedAt: value.observedAt,
    academyWrites: 0,
  };

  const catalogRows = value.nodes.map((node, idx) => ({
    book_no: String(scope.cl1 || 1),
    book_label: `cl1:${scope.cl1}`,
    school_level: 'all',
    unit_code: `${scopeKey}:${String(node.nativeKey)}`,
    unit_title: node.title,
    section_ordinal: idx + 1,
    section_kind: node.isFolder ? 'folder' : 'leaf',
    cl1: String(node.scope.cl1),
    cl2: String(node.scope.cl2),
    cl3: String(node.scope.cl3),
    cl4: String(node.scope.cl4),
  }));
  deps.cache.upsertTextbookCatalog(catalogRows);
  deps.cache.commitSpoolAndWatermark({
    source: 'textbook_unit_catalog',
    tier: 'tier0_immutable',
    scopeKey: `cat_${scopeKey}`,
    partitionName: `cat_${scopeKey}`,
    watermarkValue: value.sourceSha256,
    records: catalogRows,
  });
  deps.cache.putEnvelope({
    cacheKey,
    tier: 'tier0_immutable',
    entityKind: 'textbook_unit_catalog',
    scopeKey: `cat_${scopeKey}`,
    payload: data,
    watermarkValue: value.sourceSha256,
  });

  return {
    data,
    cache: {
      tier: 'tier0_immutable',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: value.sourceSha256,
    },
  };
}

export async function readItemBankTypes(
  deps: ItemBankRuntimeDeps,
  input: ItemBankScopeInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const scope = normalizeScope(input);
  if (scope.cl3 <= 0) {
    refuse(
      'invalid_input',
      'cl3_required',
      ['cl1', 'cl2', 'cl3'],
      'GetTypeTotal requires --cl1, --cl2, and --cl3.',
    );
  }
  const scopeKey = scopeKeyOf(scope);
  const cacheKey = `item_bank:types:${scopeKey}`;

  if (!deps.fresh) {
    const cached = deps.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier0_immutable',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }

  if (deps.cacheOnly) {
    refuse(
      'invalid_input',
      'cache_miss',
      ['academy_read', cacheKey],
      'Type totals are not cached locally; re-run without --cache-only.',
    );
  }

  const { value, lmsCalls } = await deps.withLmsClient((client) =>
    executeInStrictReadMode(() => client.readTestPoolTypeLabels(scope)),
  );

  const data: Record<string, unknown> = {
    scope: value.scope,
    types: value.labels,
    totalCount: value.labels.length,
    selectorSha256: value.selectorSha256,
    sourceSha256: value.sourceSha256,
    observedAt: value.observedAt,
    academyWrites: 0,
  };

  deps.cache.putEnvelope({
    cacheKey,
    tier: 'tier0_immutable',
    entityKind: 'item_bank_entry',
    scopeKey: `types_${scopeKey}`,
    payload: data,
    watermarkValue: value.sourceSha256,
  });

  return {
    data,
    cache: {
      tier: 'tier0_immutable',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: value.sourceSha256,
    },
  };
}

export interface ItemBankListInput extends ItemBankScopeInput {
  patNo?: string;
  difficulty?: string;
  page?: number;
  limit?: number;
  offset?: number;
}

function matchesDifficulty(itemDifficulty: unknown, filter: string | undefined): boolean {
  if (!filter) return true;
  if (itemDifficulty === null || itemDifficulty === undefined) return false;
  return String(itemDifficulty).trim().toLowerCase() === filter.trim().toLowerCase();
}

export async function readItemBankList(
  deps: ItemBankRuntimeDeps,
  input: ItemBankListInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const scope = normalizeScope(input);
  const page = input.page ?? 1;
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;

  if (!Number.isInteger(page) || page < 1 || page > 200) {
    refuse('invalid_input', 'page_invalid', ['page'], 'page must be an integer between 1 and 200.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    refuse('invalid_input', 'limit_invalid', ['limit'], 'limit must be an integer between 1 and 50.');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= 50) {
    refuse('invalid_input', 'offset_invalid', ['offset'], 'offset must be an integer between 0 and 49.');
  }
  if (input.patNo !== undefined && !KEY_DIGITS.test(input.patNo)) {
    refuse('invalid_input', 'pat_no_invalid', ['patNo'], 'patNo must be a positive decimal key.');
  }

  // If patNo is omitted, allow local Tier 0 SQLite query by (cl1, cl2, cl3?, cl4?, difficulty?).
  if (!input.patNo) {
    if (scope.cl1 <= 0 || scope.cl2 <= 0) {
      refuse(
        'invalid_input',
        'item_bank_filter_required',
        ['cl1', 'cl2', 'patNo'],
        'Pass --cl1 --cl2 (for cached slice) or --cl1 --cl2 --cl3 --pat-no <id> (for live GetExamList).',
      );
    }
    const localEntries = deps.cache.queryItemBankEntries({
      cl1: String(scope.cl1),
      cl2: String(scope.cl2),
      cl3: scope.cl3 > 0 ? String(scope.cl3) : undefined,
      cl4: scope.cl4 > 0 ? String(scope.cl4) : undefined,
      difficulty: input.difficulty,
    });
    if (localEntries.length === 0) {
      refuse(
        'invalid_input',
        deps.cacheOnly ? 'cache_miss' : 'pat_no_required',
        ['patNo'],
        'No cached items for this slice; pass --cl3 and --pat-no <id> (from item-bank types) to query GetExamList.',
      );
    }
    const items = localEntries.slice(offset, offset + limit).map((e) => ({
      examNo: e.exam_no,
      lectureKey: e.lecture_key ?? e.exam_no,
      cl1: e.cl1,
      cl2: e.cl2,
      cl3: e.cl3,
      cl4: e.cl4,
      typeCode: e.type_code,
      typeName: e.type_name,
      difficulty: e.difficulty,
      usageCount: e.usage_count,
      cardUrl: e.card_url ?? (e.lecture_key ? computeItemCardUrl(e.lecture_key, 'obj') : null),
      previewUrls: e.lecture_key ? computeItemCardPreviews(e.lecture_key) : [],
    }));
    return {
      data: {
        scope,
        patNo: null,
        difficultyFilter: input.difficulty ?? null,
        page,
        pageSize: 50,
        items,
        totalCount: items.length,
        academyWrites: 0,
      },
      cache: {
        tier: 'tier0_immutable',
        hit: true,
        source: 'local_cache',
        lmsCalls: 0,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
      },
    };
  }

  if (scope.cl3 <= 0) {
    refuse(
      'invalid_input',
      'cl3_required',
      ['cl1', 'cl2', 'cl3'],
      'GetExamList requires --cl1, --cl2, --cl3, and --pat-no.',
    );
  }

  const scopeKey = `${scopeKeyOf(scope)}_pat${input.patNo}_p${page}`;
  const cacheKey = `item_bank:list:${scopeKey}`;

  if (!deps.fresh) {
    const cached = deps.cache.getEnvelope<{
      scope: TestPoolScope;
      patNo: string;
      labelExact: string;
      page: number;
      totalPages: number;
      totalRecords: number;
      sourceSha256: string;
      observedAt: string;
      allItems: Record<string, unknown>[];
    }>(cacheKey);
    if (cached) {
      const filtered = cached.payload.allItems.filter((item) =>
        matchesDifficulty(item.difficulty, input.difficulty),
      );
      const sliced = filtered.slice(offset, offset + limit);
      return {
        data: {
          scope: cached.payload.scope,
          patNo: cached.payload.patNo,
          labelExact: cached.payload.labelExact,
          difficultyFilter: input.difficulty ?? null,
          page: cached.payload.page,
          pageSize: 50,
          totalPages: cached.payload.totalPages,
          totalRecords: cached.payload.totalRecords,
          items: sliced,
          totalCount: sliced.length,
          sourceSha256: cached.payload.sourceSha256,
          observedAt: cached.payload.observedAt,
          academyWrites: 0,
        },
        cache: {
          tier: 'tier0_immutable',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }

  if (deps.cacheOnly) {
    refuse(
      'invalid_input',
      'cache_miss',
      ['academy_read', cacheKey],
      'Item-bank page is not cached locally; re-run without --cache-only.',
    );
  }

  const { value, lmsCalls } = await deps.withLmsClient((client) =>
    executeInStrictReadMode(() => client.readTestPoolQuestions(scope, input.patNo!, page, 50, undefined, 0)),
  );

  const allItems = value.questions.map((q) => {
    const sf = (q.sourceFields ?? {}) as Record<string, unknown>;
    const previews =
      q.previewReferences && q.previewReferences.length > 0
        ? q.previewReferences.map((ref) => ({ type: ref.type, url: ref.url }))
        : computeItemCardPreviews(q.lectureKey, sf);
    const difficulty =
      sf.difficulty !== undefined && sf.difficulty !== null
        ? String(sf.difficulty)
        : sf.level !== undefined && sf.level !== null
          ? String(sf.level)
          : null;
    const usageCount =
      typeof sf.use_cnt === 'number'
        ? sf.use_cnt
        : typeof sf.use_cnt === 'string' && /^\d+$/.test(sf.use_cnt)
          ? Number(sf.use_cnt)
          : null;
    return {
      examNo: q.lectureKey,
      lectureKey: q.lectureKey,
      outerLectureKey: sf.outer_lecture_key !== undefined ? String(sf.outer_lecture_key) : null,
      patNo: input.patNo!,
      typeName: value.labelExact,
      unitName: q.unitNameExact,
      difficulty,
      usageCount,
      cardUrl: previews[0]?.url ?? null,
      previewUrls: previews,
      sourceFields: sf,
    };
  });

  const dbRows: ItemBankEntryRow[] = allItems
    .filter((item) => KEY_DIGITS.test(item.examNo))
    .map((item) => ({
      exam_no: item.examNo,
      cl1: String(scope.cl1),
      cl2: String(scope.cl2),
      cl3: scope.cl3 > 0 ? String(scope.cl3) : null,
      cl4: scope.cl4 > 0 ? String(scope.cl4) : null,
      type_code: input.patNo!,
      type_name: value.labelExact,
      difficulty: item.difficulty,
      lecture_key: item.lectureKey,
      card_url: item.cardUrl,
      usage_count: item.usageCount,
    }));

  deps.cache.upsertItemBankEntries(dbRows);
  deps.cache.commitSpoolAndWatermark({
    source: 'item_bank_entry',
    tier: 'tier0_immutable',
    scopeKey,
    partitionName: `cl1_${scope.cl1}_cl2_${scope.cl2}_pat_${input.patNo}_p${page}`,
    watermarkValue: value.sourceSha256,
    records: dbRows as unknown as Record<string, unknown>[],
  });
  deps.cache.putEnvelope({
    cacheKey,
    tier: 'tier0_immutable',
    entityKind: 'item_bank_entry',
    scopeKey,
    payload: {
      scope: value.scope,
      patNo: input.patNo!,
      labelExact: value.labelExact,
      page: value.page,
      totalPages: value.totalPages,
      totalRecords: value.sourceRecordCount,
      sourceSha256: value.sourceSha256,
      observedAt: value.observedAt,
      allItems,
    },
    watermarkValue: value.sourceSha256,
  });

  const filtered = allItems.filter((item) => matchesDifficulty(item.difficulty, input.difficulty));
  const sliced = filtered.slice(offset, offset + limit);

  return {
    data: {
      scope: value.scope,
      patNo: input.patNo!,
      labelExact: value.labelExact,
      difficultyFilter: input.difficulty ?? null,
      page: value.page,
      pageSize: 50,
      totalPages: value.totalPages,
      totalRecords: value.sourceRecordCount,
      items: sliced,
      totalCount: sliced.length,
      sourceSha256: value.sourceSha256,
      observedAt: value.observedAt,
      academyWrites: 0,
    },
    cache: {
      tier: 'tier0_immutable',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: value.sourceSha256,
    },
  };
}

export async function readItemBankLectures(
  deps: ItemBankRuntimeDeps,
  lectureKeys: readonly string[],
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (lectureKeys.length === 0 || lectureKeys.length > 32) {
    refuse(
      'invalid_input',
      'lecture_keys_invalid',
      ['lectureKeys'],
      'Provide 1 to 32 decimal lecture keys.',
    );
  }
  for (const key of lectureKeys) {
    if (!KEY_DIGITS.test(key)) {
      refuse('invalid_input', 'lecture_key_invalid', ['lectureKeys'], `Invalid lecture key: ${key}`);
    }
  }
  const sorted = [...new Set(lectureKeys)].sort();
  const cacheKey = `item_bank:lectures:${sorted.join(',')}`;

  if (!deps.fresh) {
    const cached = deps.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier0_immutable',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        },
      };
    }
  }

  if (deps.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', cacheKey], 'Lecture keys not cached locally.');
  }

  const { value, lmsCalls } = await deps.withLmsClient((client) =>
    executeInStrictReadMode(() => client.readNativePaperSelectedQuestions(sorted)),
  );

  const items = value.rows.map((row) => {
    const lk = String(row.lecture_key ?? '');
    return {
      ...row,
      lectureKey: lk,
      cardUrl: KEY_DIGITS.test(lk) ? computeItemCardUrl(lk, 'obj') : null,
      previewUrls: KEY_DIGITS.test(lk) ? computeItemCardPreviews(lk, row as Record<string, unknown>) : [],
    };
  });

  const data: Record<string, unknown> = {
    lectureKeys: sorted,
    items,
    totalCount: items.length,
    observedAt: value.observedAt,
    academyWrites: 0,
  };

  deps.cache.putEnvelope({
    cacheKey,
    tier: 'tier0_immutable',
    entityKind: 'item_bank_entry',
    scopeKey: `lectures_${sorted.length}`,
    payload: data,
  });

  return {
    data,
    cache: {
      tier: 'tier0_immutable',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}

export async function readItemBankUsage(
  deps: ItemBankRuntimeDeps,
  input: { lectureKeys: readonly string[]; date: string; memo: string },
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (input.lectureKeys.length === 0 || input.lectureKeys.length > 32) {
    refuse('invalid_input', 'lecture_keys_invalid', ['lectureKeys'], 'Provide 1 to 32 decimal lecture keys.');
  }
  for (const key of input.lectureKeys) {
    if (!KEY_DIGITS.test(key)) {
      refuse('invalid_input', 'lecture_key_invalid', ['lectureKeys'], `Invalid lecture key: ${key}`);
    }
  }
  if (!isValidIsoDate(input.date)) {
    refuse('invalid_input', 'invalid_date', ['date'], 'Provide --date YYYY-MM-DD.');
  }
  if (!input.memo.trim()) {
    refuse('invalid_input', 'memo_required', ['memo'], 'Provide non-empty --memo for GetLectureListLog.');
  }
  if (deps.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['item_bank_usage'], 'Usage history requires live LMS read.');
  }

  const { value, lmsCalls } = await deps.withLmsClient((client) =>
    executeInStrictReadMode(() =>
      client.readLectureUsageHistory({
        schemaVersion: 'academy.lecture-use-log/1',
        lectureKeys: [...input.lectureKeys],
        date: input.date,
        keywordTitle: input.memo.trim(),
      }),
    ),
  );

  return {
    data: {
      status: value.status,
      date: value.date,
      scopeSha256: value.scopeSha256,
      histories: value.histories,
      academyWrites: 0,
    },
    cache: {
      tier: 'tier2_live',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}
