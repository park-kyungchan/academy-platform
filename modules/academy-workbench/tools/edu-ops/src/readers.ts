import { JOURNAL_HTTP_SOURCE_CONTRACT } from '../../../../../apps/academy/dc-gang-a/src/lms/lessonJournalHttp.ts';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  AcademyHttpClient,
  OwnerSessionCache,
  executeWithOwnerSession,
  sourceDomParser,
  type AcademyCredential,
  type AcademyPrincipal,
  type SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CISM_PATH,
  cismMonthDates,
  parseCismReport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol.ts';
import { compactBookReportSummary } from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport.ts';
import { VENDOR_REPORT_TYPES } from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';
import {
  dayRecordMainBody,
  parseDayRecordHistoryPage,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts';
import {
  COURSE_D_MANAGE_PATH,
  OBJECT_SELECT_PATH,
  REG_APP_COMMAND_PATH,
  TESTPAGE_SELECT_EX_PATH,
} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {
  attendanceWindows,
  isLmsLoginPage,
  parseAttendance,
} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts';
import {
  paperNoQualified,
  type PaperPrintCase,
} from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';
import {
  COURSE_DMANAGE_PATH,
  PRESTUDY_SUMMARY_PATH,
  parsePrestudyReport,
  parsePrestudySummary,
  prestudyAiReportPath,
  prestudyDirectDetail,
  prestudyDirectRows,
  prestudyRowsForStudent,
} from '../../../../../apps/academy/dc-gang-a/src/lms/prestudyRead.ts';
import { decodePaperCode, encodePaperCode, normalizePaperCode } from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';
import {
  TEXTBOOK_CATALOG_PATH,
  TEXTBOOK_SCHOOL_LEVELS,
  parseTextbookCatalog,
  type TextbookSchoolLevel,
} from '../../../../../apps/academy/dc-gang-a/src/lms/textbookCatalogRead.ts';
import {
  AcademyReadCache,
  type AlimtalkDispatchRow,
  type AssessmentResultRow,
  type AttendanceSnapshotRow,
  type CismWeeklyRecordRow,
  type LessonRecordRow,
  type PrestudySnapshotRow,
  type TextbookUnitCatalogRow,
} from './cache.ts';
import {
  buildAttemptFromStudyResult,
  buildAttemptFromTestingDetail,
  buildSummaryFromCachedRows,
  correlateBatchStudyResults,
  countPaperTypesForTestingDetail,
  formatWrongOrdinalsCsv,
  parsePaperItems,
  toAttemptItemRows,
  toPaperItemRows,
  type AttemptItemSummary,
  type PaperItemMeta,
} from './attempt-items.ts';
import {
  computeItemCardPreviews,
  computeItemCardUrl,
  readItemBankCategories,
  readItemBankList,
} from './item-bank.ts';
import {
  ISO_MONTH,
  KEY_DIGITS,
  UNIT_CODE,
  addDays,
  assertNoTestpageCreateFlags,
  executeInStrictReadMode,
  guardReadOnlyRequest,
  redactSensitive,
  refuse,
  resolveDateInput,
  seoulDateString,
  type CacheMeta,
} from './types.ts';

const DAY_RECORD_PATH = '/servlet/controller.cct.tutor.DayRecordServlet';
const ALIMTALK_PATH = '/servlet/controller.appui.alimtalk.AlimtalkServlet';

export interface ReaderRuntime {
  cache: AcademyReadCache;
  principal: AcademyPrincipal;
  credential: () => AcademyCredential;
  transport?: SourceTransport;
  sessionCache?: OwnerSessionCache | null;
  noSessionCache?: boolean;
  fresh?: boolean;
  cacheOnly?: boolean;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? (v.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Record<
        string,
        unknown
      >[])
    : [];
const keyStr = (v: unknown): string | null =>
  typeof v === 'number' && Number.isSafeInteger(v)
    ? String(v)
    : typeof v === 'string' && /^[0-9]{1,16}$/.test(v)
      ? v
      : null;

/**
 * Wraps any SourceTransport with R10 (read-only route guard) + R11 (no Drive operational reads)
 * + exact outbound LMS request counting.
 */
export function createGuardedReadTransport(baseTransport: SourceTransport = fetch): {
  transport: SourceTransport;
  getCount: () => number;
} {
  let count = 0;
  const transport: SourceTransport = async (url, init) => {
    guardReadOnlyRequest(url, init);
    count++;
    return baseTransport(url, init);
  };
  return { transport, getCount: () => count };
}

export async function withReadOnlyLmsClient<T>(
  rt: ReaderRuntime,
  fn: (client: AcademyHttpClient) => Promise<T>,
): Promise<{ value: T; lmsCalls: number }> {
  const { transport, getCount } = createGuardedReadTransport(rt.transport ?? fetch);
  const value = await executeInStrictReadMode(() =>
    executeWithOwnerSession({
      mode: 'read',
      principal: rt.principal,
      credential: rt.credential,
      transport,
      sessionCache: rt.sessionCache ?? null,
      noSessionCache: rt.noSessionCache ?? !rt.sessionCache,
      run: fn,
    }),
  );
  return { value, lmsCalls: getCount() };
}

async function directPost(
  client: AcademyHttpClient,
  servletPath: string,
  nameParam: 'reqCmd' | 'p_process',
  name: string,
  params: Record<string, string>,
  okValues: readonly string[] = ['OK', 'ok'],
): Promise<Record<string, unknown>> {
  if (servletPath === TESTPAGE_SELECT_EX_PATH && params.condition) {
    assertNoTestpageCreateFlags(params.condition);
  }
  const answer = rec(
    await client.callDirectServlet({
      servletPath,
      nameParam,
      name,
      method: 'POST',
      params,
      expectedFormat: 'json',
    }),
  );
  const result = answer.result;
  if (typeof result !== 'string' || !okValues.includes(result)) {
    refuse(
      'parser_drift',
      'direct_result_not_ok',
      [name],
      `Upstream ${name} returned a non-OK result code.`,
    );
  }
  return answer;
}

const MAX_STUDY_RESULT_BATCH = 10;
const MAX_ASSESSMENT_ITEMS_HYDRATE = 50;
const MAX_PAPER_META_FETCH = 20;

function isAuthOrWriteGuardError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.constructor.name : '';
  return (
    name === 'StaleSessionError' ||
    msg === 'authentication_required' ||
    /^direct_(stale_session|http_auth_failure|session_result_code)$/.test(msg) ||
    msg === 'write_forbidden' ||
    msg === 'write_forbidden_direct_read' ||
    msg === 'direct_mobile_redirect_forbidden' ||
    msg === 'drive_read_forbidden'
  );
}

async function fetchSingleStudyResultPrint(
  client: AcademyHttpClient,
  studentKey: string,
  studentName: string | null,
  testingNo: string,
): Promise<Record<string, unknown> | undefined> {
  // The score view of one attempt (`score.create` 1 asks for the score view and creates nothing; every other create is 0).
  const singleCond = JSON.stringify({
    testing_no: Number(testingNo),
    pri_no: Number(studentKey),
    ...(studentName ? { student_name: studentName } : {}),
    score: { create: 1 },
    incorrect: { create: 0 },
    similar: { create: 0 },
    advance: { create: 0 },
    report: { create: 0 },
  });
  const detailAns = await directPost(
    client,
    TESTPAGE_SELECT_EX_PATH,
    'p_process',
    'getStudyResultSingleTestingSingleUser',
    { condition: singleCond },
  );
  return arr(detailAns.print_list)[0];
}

async function fetchStudyResultPrintsBatched(
  client: AcademyHttpClient,
  params: {
    studentKey: string;
    studentName: string | null;
    requests: readonly { testingNo: string; title: string }[];
  },
): Promise<{
  prints: Map<string, { print: Record<string, unknown> | undefined; sourceCall: 'getStudyResultSingleTestingSingleUser' | 'getStudyResultMultiTestingMultiUser' }>;
  fallbacks: string[];
}> {
  const prints = new Map<
    string,
    { print: Record<string, unknown> | undefined; sourceCall: 'getStudyResultSingleTestingSingleUser' | 'getStudyResultMultiTestingMultiUser' }
  >();
  const fallbacks: string[] = [];

  for (let chunkIdx = 0; chunkIdx * MAX_STUDY_RESULT_BATCH < params.requests.length; chunkIdx++) {
    const chunk = params.requests.slice(chunkIdx * MAX_STUDY_RESULT_BATCH, (chunkIdx + 1) * MAX_STUDY_RESULT_BATCH);
    if (chunk.length === 1) {
      const req = chunk[0]!;
      const p = await fetchSingleStudyResultPrint(client, params.studentKey, params.studentName, req.testingNo);
      prints.set(req.testingNo, { print: p, sourceCall: 'getStudyResultSingleTestingSingleUser' });
      continue;
    }

    let fallbackReason: string | null = null;
    try {
      const condition = JSON.stringify({
        score: { create: 1 },
        incorrect: { create: 0 },
        similar: { create: 0 },
        advance: { create: 0 },
        report: { create: 0 },
        user_list: [
          {
            pri_no: Number(params.studentKey),
            student_name: '',
            testing_list: chunk.map((r) => ({ testing_no: Number(r.testingNo) })),
          },
        ],
      });
      const detail = await directPost(
        client,
        TESTPAGE_SELECT_EX_PATH,
        'p_process',
        'getStudyResultMultiTestingMultiUser',
        { condition },
      );
      const corr = correlateBatchStudyResults({
        studentKey: params.studentKey,
        studentName: params.studentName,
        requested: chunk,
        prints: arr(detail.print_list),
      });
      if ('fallbackReason' in corr) {
        fallbackReason = corr.fallbackReason;
      } else {
        for (const req of chunk) {
          prints.set(req.testingNo, {
            print: corr.matched.get(req.testingNo),
            sourceCall: 'getStudyResultMultiTestingMultiUser',
          });
        }
      }
    } catch (error) {
      if (isAuthOrWriteGuardError(error)) throw error;
      fallbackReason = 'batch_error';
    }

    if (fallbackReason) {
      fallbacks.push(`batch_ox_fallback:${fallbackReason}:chunk_${chunkIdx}`);
      for (const req of chunk) {
        const p = await fetchSingleStudyResultPrint(client, params.studentKey, params.studentName, req.testingNo);
        prints.set(req.testingNo, { print: p, sourceCall: 'getStudyResultSingleTestingSingleUser' });
      }
    }
  }

  return { prints, fallbacks };
}

/**
 * Resolves Tier 0 paper item metadata (`patNo`, `maxScore`, `lectureKey`, `type`).
 * Reads from `object_paper_item` (or legacy `paper:*` Tier 0 envelopes) first; fetches live only if
 * `fetchIfMissing` is true, and persists the result into both `object_paper_item` and the Tier 0 envelope.
 */
async function resolvePaperItemsTier0(
  client: AcademyHttpClient | null,
  cache: AcademyReadCache,
  paperNo: string | null,
  observedAt: string,
  fetchIfMissing: boolean,
): Promise<PaperItemMeta[]> {
  if (!paperNo || !paperNoQualified(paperNo)) return [];
  const cached = cache.queryPaperItems(paperNo);
  if (cached.length > 0 || !fetchIfMissing || !client) return cached;

  try {
    const list = await directPost(client, TESTPAGE_SELECT_EX_PATH, 'p_process', 'getTestExamList', {
      p_no: paperNo,
      p_option_type: '2',
    });
    const exams = arr(list.exam_list).map(redactSensitive);
    if (exams.length === 0) return [];
    const scoreAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actExamofScoreList', {
      p_no: paperNo,
    });
    const scoreList = arr(scoreAns.score_list).map(redactSensitive);
    const { exam_list: _e, result: _r, ...header } = list;

    const parsed = parsePaperItems(paperNo, exams, scoreList);
    cache.upsertPaperItems(toPaperItemRows(parsed, observedAt));
    cache.putEnvelope({
      cacheKey: `paper:${paperNo}:2`,
      tier: 'tier0_immutable',
      entityKind: 'item_bank_entry',
      scopeKey: `paper_${paperNo}`,
      payload: {
        paperNo,
        paperCode: encodePaperCode(paperNo),
        printCase: '2',
        header: redactSensitive(header),
        examList: exams,
        scoreList,
        totalCount: exams.length,
        observedAt,
      },
    });
    return parsed;
  } catch (error) {
    if (isAuthOrWriteGuardError(error)) throw error;
    return [];
  }
}

export interface StudentSelector {
  studentKey?: string;
  studentName?: string;
}

export interface ResolvedStudent {
  studentKey: string;
  studentName: string | null;
  onRoster: boolean;
  source: 'roster' | 'name_search' | 'explicit_key';
}

const MEMORY_SLUG_RE = /^[a-z]+(?:-[a-z0-9]+)+$/;

export function parseStudentSelectorArg(raw: string | undefined): StudentSelector {
  if (!raw || !raw.trim()) return {};
  const trimmed = raw.trim();
  if (KEY_DIGITS.test(trimmed)) return { studentKey: trimmed };
  if (MEMORY_SLUG_RE.test(trimmed)) {
    refuse(
      'invalid_input',
      'student_slug_not_supported',
      ['student'],
      `Pass a numeric studentKey or Korean studentName instead of the academy-memory slug "${trimmed}".`,
    );
  }
  return { studentName: trimmed };
}

export async function resolveStudentLive(
  client: AcademyHttpClient,
  principal: AcademyPrincipal,
  input: StudentSelector,
  opts: { teacherKey?: string; branchWide?: boolean } = {},
): Promise<ResolvedStudent> {
  const { studentKey, studentName } = input;
  if (studentKey === undefined && (!studentName || !studentName.trim())) {
    refuse(
      'invalid_input',
      'student_selector_required',
      ['student'],
      'Pass a numeric studentKey or studentName.',
    );
  }
  if (studentKey !== undefined && !KEY_DIGITS.test(studentKey)) {
    refuse('invalid_input', 'student_key_invalid', ['studentKey'], 'studentKey must be decimal digits.');
  }

  const rosterAnswer = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getStudentList', {
    pri_no: opts.teacherKey ?? principal.teacherKey,
    clg_no: principal.collegeKey,
    search_type: opts.branchWide ? '1' : '0',
  });
  const roster = arr(rosterAnswer.student_list);
  if (studentKey !== undefined) {
    const byKey = roster.find((r) => keyStr(r.user_key) === studentKey);
    const rosterName = typeof byKey?.user_name === 'string' ? byKey.user_name : null;
    if (studentName && rosterName && rosterName !== studentName) {
      refuse(
        'invalid_input',
        'student_key_name_conflict',
        ['getStudentList'],
        'studentKey and studentName refer to different students.',
      );
    }
    return {
      studentKey,
      studentName: rosterName ?? studentName ?? null,
      onRoster: Boolean(byKey),
      source: byKey ? 'roster' : 'explicit_key',
    };
  }

  const matches = roster.filter((r) => r.user_name === studentName);
  if (matches.length === 1) {
    return {
      studentKey: keyStr(matches[0]!.user_key)!,
      studentName: studentName!,
      onRoster: true,
      source: 'roster',
    };
  }
  if (matches.length > 1) {
    refuse(
      'invalid_input',
      'student_name_ambiguous',
      ['getStudentList'],
      'Multiple roster students share this name; pass numeric studentKey.',
    );
  }
  const foundAns = await directPost(client, OBJECT_SELECT_PATH, 'reqCmd', 'getStudentList', {
    studentName: studentName!,
  });
  const found = arr(foundAns.student_list).filter((r) => r.student_name === studentName);
  if (found.length === 1 && keyStr(found[0]!.pri_no)) {
    return {
      studentKey: keyStr(found[0]!.pri_no)!,
      studentName: studentName!,
      onRoster: false,
      source: 'name_search',
    };
  }
  if (found.length > 1) {
    refuse(
      'invalid_input',
      'student_name_ambiguous',
      ['ObjectSelectServlet.getStudentList'],
      'Multiple students share this name; pass numeric studentKey.',
    );
  }
  refuse(
    'no_data',
    'student_not_found',
    ['RegAppCommandServlet.getStudentList', 'ObjectSelectServlet.getStudentList'],
    'Student not found; verify spelling or pass numeric studentKey.',
  );
}

// ---- 1. student (list | show) ------------------------------------------------------------------------

export interface StudentReadInput extends StudentSelector {
  teacherKey?: string;
  branchWide?: boolean;
  includeReserved?: boolean;
  courseKey?: string;
  includeUnits?: boolean;
}

export async function readStudent(
  rt: ReaderRuntime,
  input: StudentReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }
  if (input.courseKey !== undefined && !KEY_DIGITS.test(input.courseKey)) {
    refuse('invalid_input', 'course_key_invalid', ['courseKey'], 'courseKey must be decimal digits.');
  }
  const targetTeacher = input.teacherKey ?? rt.principal.teacherKey;
  const branchWide = input.branchWide === true;
  const includeReserved = input.includeReserved === true;
  const scopeKey = `${targetTeacher}:${branchWide ? 'branch' : 'teacher'}:${input.studentKey ?? input.studentName ?? 'list'}:${includeReserved ? 'res' : 'std'}:${input.includeUnits ? 'units' : 'base'}:${input.courseKey ?? ''}`;
  const cacheKey = `student:${scopeKey}`;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', 'student'], 'Student data not cached locally.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const todayAns = await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetTodayClassStudentList', {
      teacher_pri_no: targetTeacher,
      clg_no: rt.principal.collegeKey,
      user_id: targetTeacher,
    });
    const todayClass: Record<string, unknown>[] = arr(todayAns.total_today_student_list).flatMap((g) =>
      arr(g.today_class_student_list).map(
        (s) => redactSensitive({ ...s, groupName: g.group_name }) as Record<string, unknown>,
      ),
    );

    let reservedStudents: Record<string, unknown>[] | undefined;
    if (includeReserved) {
      const resAns = await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetReservedStudentList', {
        tutor_pri_no: targetTeacher,
      });
      reservedStudents = arr(
        resAns.reserved_student_list ?? resAns.student_list ?? rec(resAns.data).reserved_student_list,
      ).map(redactSensitive);
    }

    if (!input.studentKey && !input.studentName) {
      const rosterAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getStudentList', {
        pri_no: targetTeacher,
        clg_no: rt.principal.collegeKey,
        search_type: branchWide ? '1' : '0',
      });
      const students = arr(rosterAns.student_list).map(redactSensitive);
      return {
        mode: 'list',
        teacherKey: targetTeacher,
        branchWide,
        students,
        totalCount: students.length,
        todayClass,
        ...(reservedStudents !== undefined ? { reservedStudents } : {}),
        observedAt: new Date(rt.cache.nowMs()).toISOString(),
      };
    }

    const student = await resolveStudentLive(client, rt.principal, input, {
      teacherKey: targetTeacher,
      branchWide,
    });
    const sk = student.studentKey;
    const clg = rt.principal.collegeKey;
    const courseAns = rec(
      (await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetMyCourseList', { student_pri_no: sk, clg_no: clg }))
        .data,
    );
    const teachers: Record<string, unknown>[] = arr(courseAns.teacher_list).map((t) => ({
      ...(redactSensitive(t) as Record<string, unknown>),
      isLoggedInTeacher: keyStr(t.teacher_pri_no) === rt.principal.teacherKey,
    }));
    const courses: Record<string, unknown>[] = arr(courseAns.course_list).map((c) => ({
      ...(redactSensitive(c) as Record<string, unknown>),
      isLoggedInTeacher: keyStr(c.teacher_pri_no) === rt.principal.teacherKey,
    }));
    const workbooks = arr(
      (await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getUserWorkBookList', { pri_no: sk, clg_no: clg }))
        .workbook_list,
    ).map(redactSensitive);
    const classStatus = arr(
      (
        await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetStudentClassStatusList', {
          student_pri_no: sk,
          clg_no: clg,
        })
      ).student_class_status_list,
    ).map(redactSensitive);

    let courseUnits: Record<string, unknown>[] | undefined;
    if (input.includeUnits || input.courseKey) {
      const targets = courses
        .filter((c) => (!input.courseKey ? true : keyStr(c.course_key) === input.courseKey))
        .slice(0, 8);
      courseUnits = [];
      for (const c of targets) {
        const ck = keyStr(c.course_key);
        const uck = keyStr(c.user_course_key);
        if (!ck || !uck) continue;
        const units = await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetMyCourseUnitList', {
          student_pri_no: sk,
          clg_no: clg,
          course_key: ck,
          user_course_key: uck,
        });
        const last = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getCourseLastInfo', {
          student_pri_no: sk,
          course_key: ck,
          user_course_key: uck,
        });
        courseUnits.push(
          redactSensitive({
            courseKey: ck,
            userCourseKey: uck,
            userSunitList: rec(units.data).user_sunit_list ?? [],
            userStepList: rec(units.data).user_step_list ?? [],
            lastUnitKey: last.last_sunit_key ?? null,
          }),
        );
      }
    }

    return {
      mode: 'show',
      student,
      teachers,
      courses,
      workbooks,
      classStatus,
      ...(courseUnits !== undefined ? { courseUnits } : {}),
      todayClass: todayClass.filter((s) => keyStr(s.student_pri_no) === sk),
      ...(reservedStudents !== undefined ? { reservedStudents } : {}),
      observedAt: new Date(rt.cache.nowMs()).toISOString(),
    };
  });

  const today = seoulDateString(rt.cache.nowMs());
  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier1_watermark',
    entityKind: 'registered_book',
    scopeKey,
    payload: value,
    watermarkValue: today,
  });

  return {
    data: value,
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: today,
    },
  };
}

// ---- 2. textbook-results -----------------------------------------------------------------------------

export interface TextbookResultsInput extends StudentSelector {
  bookLabel?: string;
  courseKey?: string;
  bookNo?: string;
  unitCode?: string;
  sectionKind?: string;
  teacherKey?: string;
  includeItems?: boolean;
}

export async function readTextbookResults(
  rt: ReaderRuntime,
  input: TextbookResultsInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (input.bookNo !== undefined && !KEY_DIGITS.test(input.bookNo)) {
    refuse('invalid_input', 'book_no_invalid', ['bookNo'], 'bookNo must be decimal digits.');
  }
  if (input.courseKey !== undefined && !KEY_DIGITS.test(input.courseKey)) {
    refuse('invalid_input', 'course_key_invalid', ['courseKey'], 'courseKey must be decimal digits.');
  }
  if (input.unitCode !== undefined && !UNIT_CODE.test(input.unitCode)) {
    refuse('invalid_input', 'unit_code_invalid', ['unitCode'], 'unitCode must look like "4" or "4-5".');
  }
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }

  const scopeKey = `${input.studentKey ?? input.studentName ?? ''}:${input.teacherKey ?? ''}:${input.courseKey ?? ''}:${input.bookNo ?? input.bookLabel ?? ''}:${input.unitCode ?? ''}:${input.sectionKind ?? ''}:${input.includeItems ? 'items' : 'base'}`;
  const cacheKey = `textbook_results:v2:${scopeKey}`;
  const today = seoulDateString(rt.cache.nowMs());

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', 'textbook_results'], 'Textbook results not cached locally.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const student = await resolveStudentLive(client, rt.principal, input, {
      teacherKey: input.teacherKey,
    });
    const sk = student.studentKey;
    const clg = rt.principal.collegeKey;

    const courseAns = rec(
      (await directPost(client, COURSE_D_MANAGE_PATH, 'reqCmd', 'GetMyCourseList', { student_pri_no: sk, clg_no: clg }))
        .data,
    );
    const courses = arr(courseAns.course_list).map(redactSensitive);
    const workbooks = arr(
      (await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getUserWorkBookList', { pri_no: sk, clg_no: clg }))
        .workbook_list,
    ).map(redactSensitive);

    let courseKey = input.courseKey;
    let bookNo = input.bookNo;
    let bookLabel = input.bookLabel ?? null;

    if (!courseKey || !bookNo) {
      const targetCourse = courses.find((c) => {
        if (courseKey && keyStr(c.course_key) !== courseKey) return false;
        if (bookLabel && !String(c.course_name ?? '').includes(bookLabel)) return false;
        return true;
      });
      if (targetCourse) {
        courseKey = courseKey ?? keyStr(targetCourse.course_key) ?? undefined;
        bookNo = bookNo ?? keyStr(targetCourse.book_no ?? targetCourse.book_code) ?? undefined;
        bookLabel = bookLabel ?? String(targetCourse.course_name ?? '');
      }
    }

    const sections: Record<string, unknown>[] = [];
    let wrongNoteRows: Record<string, unknown>[] = [];

    if (courseKey && bookNo) {
      // The LMS answers getWrongAnswerNoteResult only for `answerNoteResult` with string-key lists
      // (the form of apps/academy/dc-gang-a academyReadProtocol.ts and academyHttpClient.ts); a
      // `condition` object, or number lists, answers `result: "fail"` (direct_result_not_ok,
      // docs/designs/academy-mcp-v3-optimize.md P1-1). The call creates nothing.
      const answerNoteResult = JSON.stringify({
        courseKeyList: [String(courseKey)],
        bookNoList: [String(bookNo)],
        userKeyList: [String(sk)],
      });
      const wnAns = await directPost(client, TESTPAGE_SELECT_EX_PATH, 'p_process', 'getWrongAnswerNoteResult', {
        answerNoteResult,
      });
      wrongNoteRows = arr(
        wnAns.noteResultList ?? wnAns.wrong_answer_list ?? wnAns.list ?? rec(wnAns.data).wrong_answer_list,
      ).map(redactSensitive);

      const filteredRows = wrongNoteRows.filter((row) => {
        const title = String(row.title ?? row.testing_name ?? '');
        if (input.unitCode && !title.includes(input.unitCode)) return false;
        if (input.sectionKind && !title.includes(input.sectionKind)) return false;
        return true;
      });

      const observedAt = new Date(rt.cache.nowMs()).toISOString();
      const targetRows = filteredRows.slice(0, 20);
      const batchRequests = targetRows
        .map((row) => ({
          testingNo: keyStr(row.testing_no),
          title: String(row.title ?? row.testing_name ?? ''),
        }))
        .filter((r): r is { testingNo: string; title: string } => r.testingNo !== null);

      const { prints: studyPrints } = await fetchStudyResultPrintsBatched(client, {
        studentKey: sk,
        studentName: student.studentName,
        requests: batchRequests,
      });

      const fetchedPaperNos = new Set<string>();
      for (const [idx, row] of targetRows.entries()) {
        const testingNo = keyStr(row.testing_no);
        const paperNo = keyStr(row.p_no ?? row.paper_no);
        let correctCount = typeof row.correct_count === 'number' ? row.correct_count : null;
        let itemCount = typeof row.item_count === 'number' ? row.item_count : null;
        let wrongOrdinals: string[] = [];
        let summary: AttemptItemSummary | null = null;

        if (testingNo) {
          const hit = studyPrints.get(testingNo);
          const printed = hit?.print;
          const canFetchMeta =
            input.includeItems === true &&
            paperNo !== null &&
            !fetchedPaperNos.has(paperNo) &&
            fetchedPaperNos.size < MAX_PAPER_META_FETCH;
          const paperItems = await resolvePaperItemsTier0(client, rt.cache, paperNo, observedAt, canFetchMeta);
          if (canFetchMeta && paperItems.length > 0) fetchedPaperNos.add(paperNo!);

          const rawItems = arr(
            rec(printed).exam_list ?? rec(printed).item_list,
          );
          const rawLectureKeys = rawItems
            .map((it) => keyStr(it.lecture_key))
            .filter((k): k is string => k !== null);
          const patLookup = rt.cache.lookupItemBankPatNos(rawLectureKeys);

          summary = buildAttemptFromStudyResult({
            testingNo,
            paperNo,
            studentKey: sk,
            print: printed,
            paperItems,
            itemBankPatLookup: patLookup,
            sourceCall: hit?.sourceCall ?? 'getStudyResultSingleTestingSingleUser',
            observedAt,
          });

          if (summary && summary.itemCount > 0) {
            itemCount = summary.itemCount;
            correctCount = summary.correctCount;
            wrongOrdinals = summary.wrongOrdinals.map(String);
            rt.cache.upsertAttemptItems(toAttemptItemRows(summary, '1002'));
            rt.cache.updateAssessmentItemSummary(sk, testingNo, {
              correctCount: summary.correctCount,
              itemCount: summary.itemCount,
              wrongOrdinals: formatWrongOrdinalsCsv(summary.wrongOrdinals),
            });
          } else if (rawItems.length > 0) {
            itemCount = rawItems.length;
            correctCount = rawItems.filter((it) => it.scoring_result === 'O').length;
            wrongOrdinals = rawItems
              .filter((it) => it.scoring_result === 'X')
              .map((it, i) => String(it.ordinal ?? it.exam_no ?? i + 1));
          }
        }

        sections.push({
          indexOrdinal: idx + 1,
          testingNo,
          paperNo,
          sourceTitle: String(row.title ?? row.testing_name ?? ''),
          applyDate: String(row.apply_date ?? ''),
          score: summary?.totalScore ?? null,
          correctCount,
          itemCount,
          wrongOrdinals,
          wrongLectureKeys: summary?.wrongLectureKeys ?? [],
          unscoredCount: summary?.unscoredCount ?? 0,
          items: summary?.items ?? [],
          ...(summary ? { sourceCall: summary.sourceCall, observedAt: summary.observedAt } : {}),
          graded: itemCount !== null && itemCount > 0,
        });
      }

      rt.cache.upsertRegisteredBooks([
        {
          student_id: sk,
          book_no: bookNo,
          book_label: bookLabel ?? `book:${bookNo}`,
          course_key: courseKey,
          binding_ordinal: 1,
          hint: sections[0]?.sourceTitle ? String(sections[0].sourceTitle) : null,
        },
      ]);

      const attemptRows = sections.map((sec) => ({
        key: `${sk}|${bookNo}|${String(sec.indexOrdinal)}`,
        student_id: sk,
        book: `${sk}|${bookNo}`,
        book_no: bookNo!,
        book_book_label: bookLabel ?? `book:${bookNo}`,
        index_ordinal: Number(sec.indexOrdinal),
        source_title: String(sec.sourceTitle),
        source_date_literal: sec.applyDate ? String(sec.applyDate) : null,
        source_date_precision: sec.applyDate ? 'day' : 'unknown',
        correct_count: typeof sec.correctCount === 'number' ? sec.correctCount : null,
        item_count: typeof sec.itemCount === 'number' ? sec.itemCount : null,
        graded: Boolean(sec.graded),
        wrong_ordinals: Array.isArray(sec.wrongOrdinals) ? (sec.wrongOrdinals as string[]).join(', ') : null,
      }));
      rt.cache.upsertSectionAttempts(attemptRows);
      rt.cache.commitSpoolAndWatermark({
        source: 'section_attempt',
        tier: 'tier1_watermark',
        scopeKey: `${sk}|${bookNo}`,
        partitionName: `sec_${sk}_${bookNo}`,
        watermarkValue: today,
        records: attemptRows,
      });
    }

    return {
      student,
      selectedBook: { courseKey: courseKey ?? null, bookNo: bookNo ?? null, bookLabel },
      courses,
      workbooks,
      wrongNoteRows,
      sections,
      observedAt: new Date(rt.cache.nowMs()).toISOString(),
    };
  });

  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier1_watermark',
    entityKind: 'section_attempt',
    scopeKey,
    payload: value,
    watermarkValue: today,
  });

  return {
    data: value,
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: today,
    },
  };
}

// ---- 3. assessments (Tier 1 Watermark Incremental Sync!) ---------------------------------------------

export const ASSESSMENT_TYPES = ['all', 'da', 'fa', 'na', 'dailytest', 'new_diag'] as const;
export type AssessmentType = (typeof ASSESSMENT_TYPES)[number];
const ASS_NO_BY_TYPE: Readonly<Record<'da' | 'fa' | 'na', string>> = { da: '1000', fa: '1001', na: '1002' };

export interface AssessmentsInput extends StudentSelector {
  startDate?: string;
  endDate?: string;
  testType?: AssessmentType;
  testingNo?: string;
  paperNo?: string;
  unitCode?: string;
  teacherKey?: string;
  includeAnswers?: boolean;
  includeItems?: boolean;
}

export async function readAssessments(
  rt: ReaderRuntime,
  input: AssessmentsInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  const observedAt = new Date(nowMs).toISOString();
  const testType: AssessmentType = input.testType ?? 'all';
  if (!(ASSESSMENT_TYPES as readonly string[]).includes(testType)) {
    refuse(
      'invalid_input',
      'test_type_invalid',
      ['testType'],
      `testType must be one of: ${ASSESSMENT_TYPES.join(', ')}.`,
    );
  }
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }
  if (input.testingNo !== undefined && !KEY_DIGITS.test(input.testingNo)) {
    refuse('invalid_input', 'testing_no_invalid', ['testingNo'], 'testingNo must be decimal digits.');
  }
  if (input.paperNo !== undefined && !KEY_DIGITS.test(input.paperNo)) {
    refuse('invalid_input', 'paper_no_invalid', ['paperNo'], 'paperNo must be decimal digits.');
  }
  if (input.includeItems && !input.studentKey && !input.studentName) {
    refuse(
      'invalid_input',
      'student_selector_required',
      ['student', 'items'],
      'Pass <student> key or name with --items.',
    );
  }
  const endDate = resolveDateInput(input.endDate, nowMs, 'today');
  const startDate = resolveDateInput(input.startDate, nowMs, addDays(endDate, -90));
  if (startDate > endDate) {
    refuse('invalid_input', 'date_range_inverted', ['startDate', 'endDate'], 'startDate must be <= endDate.');
  }
  const targetTeacher = input.teacherKey ?? rt.principal.teacherKey;
  const studentId = input.studentKey;

  const filterRows = (rows: AssessmentResultRow[]): AssessmentResultRow[] =>
    rows.filter((r) => {
      if (testType === 'da' || testType === 'fa' || testType === 'na') {
        if (r.ass_no !== ASS_NO_BY_TYPE[testType]) return false;
      } else if (testType === 'dailytest') {
        if (r.ass_no !== '1005') return false;
      }
      if (input.testingNo && r.testing_no !== input.testingNo) return false;
      if (input.paperNo && r.paper_no !== input.paperNo) return false;
      if (input.unitCode && !r.paper_title.includes(input.unitCode)) return false;
      return true;
    });

  const enrichRowsWithCachedItems = (
    rows: readonly AssessmentResultRow[],
    sid: string | undefined,
  ): Array<Record<string, unknown>> => {
    if (!sid || rows.length === 0) return rows.map((r) => ({ ...r }));
    const itemMap = rt.cache.queryAttemptItemsBatch(
      sid,
      rows.map((r) => r.testing_no),
    );
    return rows.map((r) => {
      const cachedItems = itemMap.get(r.testing_no);
      if (!cachedItems || cachedItems.length === 0) return { ...r };
      const summary = buildSummaryFromCachedRows(cachedItems, r.score);
      if (!summary) return { ...r };
      return {
        ...r,
        correct_count: summary.correctCount,
        item_count: summary.itemCount,
        wrong_ordinals: formatWrongOrdinalsCsv(summary.wrongOrdinals),
        items: summary.items,
        wrong_lecture_keys: summary.wrongLectureKeys,
        item_source_call: summary.sourceCall,
        item_observed_at: summary.observedAt,
      };
    });
  };

  const hydrateAttemptRowsLive = async (
    client: AcademyHttpClient,
    student: ResolvedStudent,
    rows: readonly AssessmentResultRow[],
  ): Promise<{ omissions: string[] }> => {
    const omissions: string[] = [];
    const existingMap = rt.fresh
      ? new Map<string, ReturnType<AcademyReadCache['queryAttemptItems']>>()
      : rt.cache.queryAttemptItemsBatch(
          student.studentKey,
          rows.map((r) => r.testing_no),
        );
    const missing = rows.filter((r) => !existingMap.has(r.testing_no) || existingMap.get(r.testing_no)!.length === 0);
    if (missing.length === 0) return { omissions };

    const targets = missing.slice(0, MAX_ASSESSMENT_ITEMS_HYDRATE);
    if (missing.length > MAX_ASSESSMENT_ITEMS_HYDRATE) {
      omissions.push(
        `item_hydration_capped:${MAX_ASSESSMENT_ITEMS_HYDRATE}_of_${missing.length}; narrow --since/--end-date or pass --testing-no`,
      );
    }

    const { prints } = await fetchStudyResultPrintsBatched(client, {
      studentKey: student.studentKey,
      studentName: student.studentName,
      requests: targets.map((r) => ({ testingNo: r.testing_no, title: r.paper_title })),
    });

    const fetchedPaperNos = new Set<string>();
    const skippedPaperNos = new Set<string>();
    for (const r of targets) {
      const hit = prints.get(r.testing_no);
      const paperNo = r.paper_no;
      let paperItems: PaperItemMeta[] = [];
      if (paperNo && paperNoQualified(paperNo)) {
        const cachedPaper = rt.cache.queryPaperItems(paperNo);
        if (cachedPaper.length > 0) {
          paperItems = cachedPaper;
        } else if (fetchedPaperNos.has(paperNo) || fetchedPaperNos.size < MAX_PAPER_META_FETCH) {
          paperItems = await resolvePaperItemsTier0(client, rt.cache, paperNo, observedAt, true);
          fetchedPaperNos.add(paperNo);
        } else {
          skippedPaperNos.add(paperNo);
        }
      }

      const rawExamList = arr(rec(hit?.print).exam_list);
      const rawLectureKeys = rawExamList
        .map((it) => keyStr(it.lecture_key))
        .filter((k): k is string => k !== null);
      const patLookup = rt.cache.lookupItemBankPatNos(rawLectureKeys);

      const summary = buildAttemptFromStudyResult({
        testingNo: r.testing_no,
        paperNo,
        studentKey: student.studentKey,
        print: hit?.print,
        paperItems,
        itemBankPatLookup: patLookup,
        sourceCall: hit?.sourceCall ?? 'getStudyResultSingleTestingSingleUser',
        observedAt,
      });

      if (summary && summary.itemCount > 0) {
        rt.cache.upsertAttemptItems(toAttemptItemRows(summary, r.ass_no));
        rt.cache.updateAssessmentItemSummary(student.studentKey, r.testing_no, {
          correctCount: summary.correctCount,
          itemCount: summary.itemCount,
          wrongOrdinals: formatWrongOrdinalsCsv(summary.wrongOrdinals),
        });
      }
    }
    if (skippedPaperNos.size > 0) {
      omissions.push(`paper_meta_capped:${skippedPaperNos.size}_distinct_papers_unfetched`);
    }
    return { omissions };
  };

  const canUseIncrementalCache =
    Boolean(studentId) &&
    !input.includeAnswers &&
    !input.testingNo &&
    !input.paperNo &&
    !input.unitCode &&
    !input.includeItems &&
    testType !== 'new_diag';

  const wmScope = `${studentId ?? 'all'}|${testType}|${targetTeacher}`;
  const existingWm =
    Boolean(studentId) && testType !== 'new_diag'
      ? rt.cache.getWatermark('tier1_watermark', 'assessment_result', wmScope)
      : null;

  // Fast Path A: standard Tier 1 watermark hit (0 LMS calls, <10ms), enriched with any cached attempt items!
  if (canUseIncrementalCache && !rt.fresh && existingWm && endDate <= existingWm.watermark_value) {
    const cachedRows = filterRows(rt.cache.queryAssessmentResults(studentId!, startDate, endDate));
    const enriched = enrichRowsWithCachedItems(cachedRows, studentId!);
    return {
      data: {
        student: { studentKey: studentId! },
        period: { startDate, endDate },
        testType,
        results: enriched,
        totalCount: enriched.length,
        incrementalDelta: null,
      },
      cache: {
        tier: 'tier1_watermark',
        hit: true,
        source: 'local_cache',
        lmsCalls: 0,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        watermark: existingWm.watermark_value,
      },
    };
  }

  // Fast Path B: single-attempt --testing-no hit from object_attempt_item cache (0 LMS calls, <10ms)
  if (input.testingNo && studentId && !input.includeAnswers && !rt.fresh) {
    const cachedAttemptRows = rt.cache.queryAttemptItems({ studentId, testingNo: input.testingNo });
    if (cachedAttemptRows.length > 0) {
      const matchingAssess = filterRows(rt.cache.queryAssessmentResults(studentId, startDate, endDate));
      const enriched = enrichRowsWithCachedItems(matchingAssess, studentId);
      const attemptDetail = buildSummaryFromCachedRows(
        cachedAttemptRows,
        matchingAssess[0]?.score ?? null,
      );
      return {
        data: {
          student: { studentKey: studentId },
          period: { startDate, endDate },
          testType,
          results: enriched,
          totalCount: enriched.length,
          attemptDetail,
          incrementalDelta: null,
        },
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: existingWm?.watermark_value ?? null,
        },
      };
    }
  }

  // Fast Path C: --items with warm assessment watermark -> check if all rows already have cached items,
  // or hydrate ONLY missing attempts without re-fetching the assessment list!
  if (
    input.includeItems &&
    studentId &&
    !input.includeAnswers &&
    !input.testingNo &&
    !rt.fresh &&
    existingWm &&
    endDate <= existingWm.watermark_value
  ) {
    const cachedRows = filterRows(rt.cache.queryAssessmentResults(studentId, startDate, endDate));
    const itemMap = rt.cache.queryAttemptItemsBatch(
      studentId,
      cachedRows.map((r) => r.testing_no),
    );
    const missingCount = cachedRows.filter((r) => !itemMap.has(r.testing_no)).length;
    if (missingCount === 0 || rt.cacheOnly) {
      const enriched = enrichRowsWithCachedItems(cachedRows, studentId);
      return {
        data: {
          student: { studentKey: studentId },
          period: { startDate, endDate },
          testType,
          results: enriched,
          totalCount: enriched.length,
          incrementalDelta: null,
        },
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: existingWm.watermark_value,
          ...(missingCount > 0 ? { stale: true } : {}),
        },
      };
    }

    const { value: hydVal, lmsCalls: hydCalls } = await withReadOnlyLmsClient(rt, async (client) => {
      const student: ResolvedStudent = {
        studentKey: studentId,
        studentName: input.studentName ?? null,
        onRoster: true,
        source: 'explicit_key',
      };
      const { omissions } = await hydrateAttemptRowsLive(client, student, cachedRows);
      const refreshedRows = filterRows(rt.cache.queryAssessmentResults(studentId, startDate, endDate));
      const enriched = enrichRowsWithCachedItems(refreshedRows, studentId);
      return {
        student,
        period: { startDate, endDate },
        testType,
        results: enriched,
        totalCount: enriched.length,
        incrementalDelta: true,
        ...(omissions.length > 0 ? { itemsHydrationOmissions: omissions } : {}),
        observedAt,
      };
    });
    return {
      data: hydVal,
      cache: {
        tier: 'tier1_watermark',
        hit: false,
        source: 'hybrid_incremental',
        lmsCalls: hydCalls,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        watermark: existingWm.watermark_value,
      },
    };
  }

  if (rt.cacheOnly) {
    if (studentId) {
      const cachedRows = filterRows(rt.cache.queryAssessmentResults(studentId, startDate, endDate));
      const cachedAttempt = input.testingNo
        ? buildSummaryFromCachedRows(
            rt.cache.queryAttemptItems({ studentId, testingNo: input.testingNo }),
            cachedRows[0]?.score ?? null,
          )
        : null;
      if (cachedRows.length > 0 || existingWm || cachedAttempt) {
        const enriched = enrichRowsWithCachedItems(cachedRows, studentId);
        return {
          data: {
            student: { studentKey: studentId },
            period: { startDate, endDate },
            testType,
            results: enriched,
            totalCount: enriched.length,
            ...(input.testingNo ? { attemptDetail: cachedAttempt } : {}),
          },
          cache: {
            tier: 'tier1_watermark',
            hit: true,
            source: 'local_cache',
            lmsCalls: 0,
            latencyMs: Math.round((performance.now() - started) * 100) / 100,
            watermark: existingWm?.watermark_value ?? null,
            stale: Boolean(existingWm && endDate > existingWm.watermark_value),
          },
        };
      }
    }
    refuse('invalid_input', 'cache_miss', ['academy_read', 'assessment_result'], 'Assessments not cached locally.');
  }

  // Tier 1 Incremental Delta: if watermark exists and endDate > watermark (and not --fresh),
  // query LMS ONLY for dates strictly newer than the watermark!
  const isIncrementalDelta =
    canUseIncrementalCache && !rt.fresh && existingWm !== null && endDate > existingWm.watermark_value;
  const queryStartDate = isIncrementalDelta ? addDays(existingWm!.watermark_value, 1) : startDate;

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const student =
      input.studentKey || input.studentName
        ? await resolveStudentLive(client, rt.principal, input, { teacherKey: targetTeacher })
        : undefined;

    const assList =
      testType === 'da' || testType === 'fa' || testType === 'na'
        ? ASS_NO_BY_TYPE[testType]
        : testType === 'dailytest'
          ? '1005'
          : '1000,1001,1002,1005';

    const merged = new Map<string, AssessmentResultRow>();
    const rawRows: Record<string, unknown>[] = [];

    if (student) {
      const examAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'getStudentExamResult', {
        teacher_pri_no: targetTeacher,
        clg_no: rt.principal.collegeKey,
        student_pri_no: student.studentKey,
        ass_no_list: assList,
        start_date: queryStartDate,
        end_date: endDate,
      });

      for (const r of arr(examAns.exam_result_list)) {
        const clean = redactSensitive(r);
        rawRows.push(clean);
        const assNo = String(clean.ass_no ?? '');
        const testingNo = String(clean.testing_no ?? '');
        const takenDate = /^(\d{4}-\d{2}-\d{2})/.exec(String(clean.apply_date ?? ''))?.[1] ?? endDate;
        if (KEY_DIGITS.test(assNo) && KEY_DIGITS.test(testingNo)) {
          merged.set(`${assNo}:${testingNo}`, {
            student_id: student.studentKey,
            ass_no: assNo,
            test_gubun: clean.test_gubun ? String(clean.test_gubun) : null,
            testing_no: testingNo,
            paper_no: clean.p_no ? String(clean.p_no) : null,
            paper_title: String(clean.testing_name ?? 'Untitled Assessment'),
            taken_date: takenDate,
            score: typeof clean.score === 'number' ? Math.round(clean.score) : null,
            // o_questions is the count of objective items (with s_questions, d_questions), not of correct answers;
            // getStudentExamResult carries no correct count, so it stays null until hydrated from item-level results.
            correct_count: null,
            item_count: typeof clean.questions === 'number' ? clean.questions : null,
            wrong_ordinals: typeof clean.wrong_ordinals === 'string' ? clean.wrong_ordinals : null,
            teacher_id: targetTeacher,
          });
        }
      }

      const appAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'appTestingList', {
        pri_no: student.studentKey,
        date: queryStartDate,
      });
      for (const r of arr(rec(appAns.data).testing_list)) {
        const clean = redactSensitive(r);
        const day = /^(\d{4}-\d{2}-\d{2})/.exec(String(clean.date ?? clean.apply_date ?? ''))?.[1];
        if (day && (day < queryStartDate || day > endDate)) continue;
        const assNo = String(clean.ass_no ?? '1005');
        const testingNo = String(clean.testing_no ?? '');
        if (testType === 'dailytest' && assNo !== '1005') continue;
        if ((testType === 'da' || testType === 'fa' || testType === 'na') && assNo !== ASS_NO_BY_TYPE[testType]) {
          continue;
        }
        if (KEY_DIGITS.test(assNo) && KEY_DIGITS.test(testingNo)) {
          const prev = merged.get(`${assNo}:${testingNo}`);
          merged.set(`${assNo}:${testingNo}`, {
            student_id: student.studentKey,
            ass_no: assNo,
            test_gubun: prev?.test_gubun ?? null,
            testing_no: testingNo,
            paper_no: prev?.paper_no ?? (clean.p_no ? String(clean.p_no) : null),
            paper_title: prev?.paper_title ?? String(clean.testing_name ?? clean.ass_name ?? 'Assessment'),
            taken_date: day ?? prev?.taken_date ?? endDate,
            score: prev?.score ?? (typeof clean.score === 'number' ? Math.round(clean.score) : null),
            correct_count: prev?.correct_count ?? null,
            item_count: prev?.item_count ?? (typeof clean.questions === 'number' ? clean.questions : null),
            wrong_ordinals:
              prev?.wrong_ordinals ?? (typeof clean.wrong_ordinals === 'string' ? clean.wrong_ordinals : null),
            teacher_id: targetTeacher,
          });
        }
      }
    }

    const fetchedRows = [...merged.values()];
    if (student && fetchedRows.length >= 0) {
      rt.cache.upsertAssessmentResults(fetchedRows);
      const effectiveScope = `${student.studentKey}|${testType}|${targetTeacher}`;
      const newWatermark =
        existingWm && existingWm.watermark_value > endDate ? existingWm.watermark_value : endDate;
      rt.cache.commitSpoolAndWatermark({
        source: 'assessment_result',
        tier: 'tier1_watermark',
        scopeKey: effectiveScope,
        partitionName: `assess_${student.studentKey}_${testType}`,
        watermarkValue: newWatermark,
        records: fetchedRows as unknown as Record<string, unknown>[],
      });
    }

    const combinedRows = student
      ? rt.cache.queryAssessmentResults(student.studentKey, startDate, endDate)
      : fetchedRows;
    const filteredRows = filterRows(combinedRows);

    const itemsHydrationOmissions: string[] = [];
    if (input.includeItems && student && !input.testingNo) {
      const hyd = await hydrateAttemptRowsLive(client, student, filteredRows);
      itemsHydrationOmissions.push(...hyd.omissions);
    }

    let attemptDetail: AttemptItemSummary | null | undefined;
    let attemptDetailNote: string | undefined;
    let multiStudentAttemptCount: number | undefined;
    let resolvedPaperNoForAnswers = input.paperNo;

    if (input.testingNo) {
      const matchedRow = filteredRows.find((r) => r.testing_no === input.testingNo);
      const resolvedPaperNo = input.paperNo ?? matchedRow?.paper_no ?? null;
      if (resolvedPaperNo) resolvedPaperNoForAnswers = resolvedPaperNo;

      if (student) {
        const paperItems = await resolvePaperItemsTier0(client, rt.cache, resolvedPaperNo, observedAt, true);
        const print = await fetchSingleStudyResultPrint(
          client,
          student.studentKey,
          student.studentName,
          input.testingNo,
        );
        const rawExamList = arr(rec(print).exam_list);
        const patLookup = rt.cache.lookupItemBankPatNos(
          rawExamList.map((e) => keyStr(e.lecture_key)).filter((k): k is string => k !== null),
        );
        let summary = buildAttemptFromStudyResult({
          testingNo: input.testingNo,
          paperNo: resolvedPaperNo,
          studentKey: student.studentKey,
          print,
          paperItems,
          itemBankPatLookup: patLookup,
          sourceCall: 'getStudyResultSingleTestingSingleUser',
          observedAt,
        });

        // Fallback to actTestingResultDetail when study-result print is empty and paperNo is known.
        if (!summary && resolvedPaperNo) {
          const list = await directPost(client, TESTPAGE_SELECT_EX_PATH, 'p_process', 'getTestExamList', {
            p_no: resolvedPaperNo,
            p_option_type: '2',
          });
          const exams = arr(list.exam_list).map(redactSensitive);
          const scoreAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actExamofScoreList', {
            p_no: resolvedPaperNo,
          });
          const scoreList = arr(scoreAns.score_list).map(redactSensitive);
          if (exams.length > 0) {
            rt.cache.upsertPaperItems(toPaperItemRows(parsePaperItems(resolvedPaperNo, exams, scoreList), observedAt));
          }
          const { multipleCount, subjectiveCount } = countPaperTypesForTestingDetail(exams);
          const detailAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actTestingResultDetail', {
            p_no: resolvedPaperNo,
            testing_no: input.testingNo,
            multiple_count: String(multipleCount),
            subjective_count: String(subjectiveCount),
          });
          const built = buildAttemptFromTestingDetail({
            testingNo: input.testingNo,
            paperNo: resolvedPaperNo,
            studentKey: student.studentKey,
            studentName: student.studentName,
            detail: redactSensitive(detailAns),
            examList: exams,
            scoreList,
            observedAt,
          });
          summary = built.attempt;
          attemptDetailNote = built.note;
          multiStudentAttemptCount = built.multiStudentCount;
        }

        attemptDetail = summary ?? null;
        if (summary && summary.itemCount > 0) {
          rt.cache.upsertAttemptItems(toAttemptItemRows(summary, matchedRow?.ass_no ?? null));
          rt.cache.updateAssessmentItemSummary(student.studentKey, input.testingNo, {
            correctCount: summary.correctCount,
            itemCount: summary.itemCount,
            wrongOrdinals: formatWrongOrdinalsCsv(summary.wrongOrdinals),
          });
        }
      } else {
        if (!resolvedPaperNo) {
          refuse(
            'invalid_input',
            'paper_no_required_without_student',
            ['testingNo', 'paperNo'],
            'Pass --paper-no together with --testing-no when no <student> is supplied.',
          );
        }
        const list = await directPost(client, TESTPAGE_SELECT_EX_PATH, 'p_process', 'getTestExamList', {
          p_no: resolvedPaperNo,
          p_option_type: '2',
        });
        const exams = arr(list.exam_list).map(redactSensitive);
        const scoreAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actExamofScoreList', {
          p_no: resolvedPaperNo,
        });
        const scoreList = arr(scoreAns.score_list).map(redactSensitive);
        if (exams.length > 0) {
          rt.cache.upsertPaperItems(toPaperItemRows(parsePaperItems(resolvedPaperNo, exams, scoreList), observedAt));
        }
        const { multipleCount, subjectiveCount } = countPaperTypesForTestingDetail(exams);
        const detailAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actTestingResultDetail', {
          p_no: resolvedPaperNo,
          testing_no: input.testingNo,
          multiple_count: String(multipleCount),
          subjective_count: String(subjectiveCount),
        });
        const built = buildAttemptFromTestingDetail({
          testingNo: input.testingNo,
          paperNo: resolvedPaperNo,
          studentKey: null,
          detail: redactSensitive(detailAns),
          examList: exams,
          scoreList,
          observedAt,
        });
        attemptDetail = built.attempt;
        attemptDetailNote = built.note;
        multiStudentAttemptCount = built.multiStudentCount;
        if (built.attempt && built.attempt.itemCount > 0) {
          rt.cache.upsertAttemptItems(toAttemptItemRows(built.attempt, null));
        }
      }
    }

    let answerInfo: unknown;
    if (input.includeAnswers && student && input.testingNo && resolvedPaperNoForAnswers) {
      answerInfo = redactSensitive(
        await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'appTestingAnswerInfo', {
          pri_no: student.studentKey,
          p_no: resolvedPaperNoForAnswers,
          testing_no: input.testingNo,
        }),
      );
    }

    const finalRows = student
      ? filterRows(rt.cache.queryAssessmentResults(student.studentKey, startDate, endDate))
      : filteredRows;
    const enrichedResults = enrichRowsWithCachedItems(finalRows, student?.studentKey);

    return {
      student: student ?? null,
      period: { startDate, endDate },
      queriedLmsWindow: { startDate: queryStartDate, endDate },
      incrementalDelta: isIncrementalDelta,
      testType,
      results: enrichedResults,
      totalCount: enrichedResults.length,
      ...(attemptDetail !== undefined ? { attemptDetail } : {}),
      ...(multiStudentAttemptCount !== undefined ? { multiStudentAttemptCount } : {}),
      ...(attemptDetailNote !== undefined ? { attemptDetailNote } : {}),
      ...(itemsHydrationOmissions.length > 0 ? { itemsHydrationOmissions } : {}),
      ...(answerInfo !== undefined ? { answerInfo } : {}),
      observedAt,
    };
  });

  return {
    data: value,
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: isIncrementalDelta ? 'hybrid_incremental' : 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: endDate,
    },
  };
}

// ---- 4. paper (show) ---------------------------------------------------------------------------------

const LEGACY_PRINT_CASE_NUM: Readonly<Record<string, '1' | '2' | '3'>> = {
  teacher_paper: '1',
  student_paper: '2',
  answer_paper: '3',
};
const PRINT_CASE_MAP: Readonly<Record<string, '1' | '2' | '3' | PaperPrintCase>> = {
  '1': '1',
  '2': '2',
  '3': '3',
  teacher_paper: 'teacher_paper',
  student_paper: 'student_paper',
  answer_paper: 'answer_paper',
};

export interface PaperReadInput extends StudentSelector {
  paperNo?: string;
  paperCode?: string;
  testingNo?: string;
  printCase?: PaperPrintCase | '1' | '2' | '3';
}

export async function readPaper(
  rt: ReaderRuntime,
  input: PaperReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const observedAt = new Date(rt.cache.nowMs()).toISOString();
  let paperNo = input.paperNo;
  if (input.paperCode !== undefined) {
    let decoded: string;
    try {
      decoded = decodePaperCode(normalizePaperCode(input.paperCode));
    } catch {
      refuse('invalid_input', 'paper_code_invalid', ['paperCode'], 'paperCode is the printed code, with or without # (e.g., #8E9SB or 8E9SB); letters I, O and digits 0, 1 never occur.');
    }
    if (paperNo !== undefined && paperNo !== decoded) {
      refuse('invalid_input', 'paper_no_code_conflict', ['paperNo', 'paperCode'], 'Pass matching paperNo or paperCode.');
    }
    paperNo = decoded;
  }
  if (!paperNo) {
    refuse('invalid_input', 'paper_no_or_code_required', ['paperNo', 'paperCode'], 'Pass --paper-no or --paper-code.');
  }
  if (!paperNoQualified(paperNo)) {
    refuse('invalid_input', 'paper_no_invalid', ['paperNo'], 'paperNo must be 1..999999999.');
  }
  if (input.testingNo !== undefined && !KEY_DIGITS.test(input.testingNo)) {
    refuse('invalid_input', 'testing_no_invalid', ['testingNo'], 'testingNo must be decimal digits.');
  }
  if (input.studentKey !== undefined && !KEY_DIGITS.test(input.studentKey)) {
    refuse('invalid_input', 'student_key_invalid', ['studentKey'], 'studentKey must be decimal digits.');
  }
  const printCase = input.printCase ?? '2';
  if (!Object.hasOwn(PRINT_CASE_MAP, printCase)) {
    refuse('invalid_input', 'print_case_invalid', ['printCase'], 'Use teacher_paper, student_paper, answer_paper, or 1..3.');
  }
  const optionType = PRINT_CASE_MAP[printCase]!;
  // Base paper metadata is Tier 0 immutable and shared across calls with/without --testing-no.
  const baseCacheKey = `paper:${paperNo}:${optionType}`;
  const legacyBaseCacheKey = `paper:${paperNo}:${optionType}:`;

  const readCachedBasePaper = (): Record<string, unknown> | null => {
    const hit =
      rt.cache.getEnvelope<Record<string, unknown>>(baseCacheKey) ??
      rt.cache.getEnvelope<Record<string, unknown>>(legacyBaseCacheKey);
    if (hit) return { ...hit.payload, paperCode: encodePaperCode(paperNo!) };
    const legacyNum = LEGACY_PRINT_CASE_NUM[printCase];
    if (legacyNum) {
      const numHit =
        rt.cache.getEnvelope<Record<string, unknown>>(`paper:${paperNo}:${legacyNum}`) ??
        rt.cache.getEnvelope<Record<string, unknown>>(`paper:${paperNo}:${legacyNum}:`);
      if (numHit) {
        return { ...numHit.payload, paperCode: encodePaperCode(paperNo!) };
      }
    }
    return null;
  };

  let cachedBase = !rt.fresh ? readCachedBasePaper() : null;

  // Fast path: no --testing-no -> Tier 0 paper hit
  if (!input.testingNo) {
    if (cachedBase) {
      return {
        data: cachedBase,
        cache: {
          tier: 'tier0_immutable',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        },
      };
    }
    if (rt.cacheOnly) {
      refuse('invalid_input', 'cache_miss', ['academy_read', baseCacheKey], 'Paper is not cached locally.');
    }
  } else {
    // With --testing-no: check if both Tier 0 base paper and Tier 1 attempt items are already cached!
    const canLookupAttemptByKey = !input.studentName || Boolean(input.studentKey);
    const cachedAttemptRows =
      !rt.fresh && canLookupAttemptByKey
        ? rt.cache.queryAttemptItems({ studentId: input.studentKey ?? '', testingNo: input.testingNo })
        : [];
    const cachedAttempt = buildSummaryFromCachedRows(cachedAttemptRows);
    if (cachedBase && cachedAttempt) {
      return {
        data: {
          ...cachedBase,
          testingNo: input.testingNo,
          ...(input.studentKey ? { student: { studentKey: input.studentKey } } : {}),
          attemptDetail: cachedAttempt,
        },
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        },
      };
    }
    if (rt.cacheOnly) {
      refuse(
        'invalid_input',
        'cache_miss',
        ['academy_read', `attempt:${input.testingNo}`],
        'Paper or attempt item detail is not cached locally.',
      );
    }
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    let basePaper = cachedBase;
    if (!basePaper) {
      const list = await directPost(client, TESTPAGE_SELECT_EX_PATH, 'p_process', 'getTestExamList', {
        p_no: paperNo!,
        p_option_type: optionType,
      });
      const exams = arr(list.exam_list).map(redactSensitive);
      if (exams.length === 0) {
        refuse('no_data', 'paper_not_found', ['getTestExamList'], 'No exam rows found for this paper.');
      }
      const scoreAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actExamofScoreList', {
        p_no: paperNo!,
      });
      const scoreList = arr(scoreAns.score_list).map(redactSensitive);
      const { exam_list: _e, result: _r, ...header } = list;

      const parsedItems = parsePaperItems(paperNo!, exams, scoreList);
      rt.cache.upsertPaperItems(toPaperItemRows(parsedItems, observedAt));

      basePaper = {
        paperNo,
        paperCode: encodePaperCode(paperNo!),
        printCase,
        header: redactSensitive(header),
        examList: exams,
        scoreList,
        totalCount: exams.length,
        observedAt,
      };
      rt.cache.putEnvelope({
        cacheKey: baseCacheKey,
        tier: 'tier0_immutable',
        entityKind: 'item_bank_entry',
        scopeKey: `paper_${paperNo}`,
        payload: basePaper,
      });
    } else {
      // Ensure object_paper_item is populated even if basePaper came from an older envelope.
      const exams = arr(basePaper.examList);
      const scoreList = arr(basePaper.scoreList);
      if (exams.length > 0 && rt.cache.queryPaperItems(paperNo!).length === 0) {
        rt.cache.upsertPaperItems(toPaperItemRows(parsePaperItems(paperNo!, exams, scoreList), observedAt));
      }
    }

    if (!input.testingNo) {
      return basePaper;
    }

    const exams = arr(basePaper.examList);
    const scoreList = arr(basePaper.scoreList);
    const paperItems = parsePaperItems(paperNo!, exams, scoreList);

    if (input.studentKey || input.studentName) {
      const student = await resolveStudentLive(client, rt.principal, input);
      const print = await fetchSingleStudyResultPrint(
        client,
        student.studentKey,
        student.studentName,
        input.testingNo,
      );
      const patLookup = rt.cache.lookupItemBankPatNos(
        paperItems.map((p) => p.lectureKey).filter((k): k is string => k !== null),
      );
      let attemptDetail = buildAttemptFromStudyResult({
        testingNo: input.testingNo,
        paperNo: paperNo!,
        studentKey: student.studentKey,
        print,
        paperItems,
        itemBankPatLookup: patLookup,
        sourceCall: 'getStudyResultSingleTestingSingleUser',
        observedAt,
      });
      let note: string | undefined;
      let multiStudentCount: number | undefined;

      if (!attemptDetail) {
        const { multipleCount, subjectiveCount } = countPaperTypesForTestingDetail(exams);
        const detailAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actTestingResultDetail', {
          p_no: paperNo!,
          testing_no: input.testingNo,
          multiple_count: String(multipleCount),
          subjective_count: String(subjectiveCount),
        });
        const built = buildAttemptFromTestingDetail({
          testingNo: input.testingNo,
          paperNo: paperNo!,
          studentKey: student.studentKey,
          studentName: student.studentName,
          detail: redactSensitive(detailAns),
          examList: exams,
          scoreList,
          observedAt,
        });
        attemptDetail = built.attempt;
        note = built.note;
        multiStudentCount = built.multiStudentCount;
      }

      if (attemptDetail && attemptDetail.itemCount > 0) {
        rt.cache.upsertAttemptItems(toAttemptItemRows(attemptDetail, null));
        rt.cache.updateAssessmentItemSummary(student.studentKey, input.testingNo, {
          correctCount: attemptDetail.correctCount,
          itemCount: attemptDetail.itemCount,
          wrongOrdinals: formatWrongOrdinalsCsv(attemptDetail.wrongOrdinals),
        });
      }

      return {
        ...basePaper,
        testingNo: input.testingNo,
        student,
        attemptDetail,
        ...(multiStudentCount !== undefined ? { multiStudentAttemptCount: multiStudentCount } : {}),
        ...(note !== undefined ? { attemptDetailNote: note } : {}),
      };
    }

    const { multipleCount, subjectiveCount } = countPaperTypesForTestingDetail(exams);
    const detailAns = await directPost(client, REG_APP_COMMAND_PATH, 'reqCmd', 'actTestingResultDetail', {
      p_no: paperNo!,
      testing_no: input.testingNo,
      multiple_count: String(multipleCount),
      subjective_count: String(subjectiveCount),
    });
    const built = buildAttemptFromTestingDetail({
      testingNo: input.testingNo,
      paperNo: paperNo!,
      studentKey: null,
      detail: redactSensitive(detailAns),
      examList: exams,
      scoreList,
      observedAt,
    });
    if (built.attempt && built.attempt.itemCount > 0) {
      rt.cache.upsertAttemptItems(toAttemptItemRows(built.attempt, null));
    }

    return {
      ...basePaper,
      testingNo: input.testingNo,
      attemptDetail: built.attempt,
      ...(built.multiStudentCount !== undefined ? { multiStudentAttemptCount: built.multiStudentCount } : {}),
      ...(built.note !== undefined ? { attemptDetailNote: built.note } : {}),
    };
  });

  const tier = input.testingNo ? 'tier1_watermark' : 'tier0_immutable';
  return {
    data: value,
    cache: {
      tier,
      hit: false,
      source: cachedBase && input.testingNo ? 'hybrid_incremental' : 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}

// ---- 5. items (item info) ----------------------------------------------------------------------------

export async function readItems(
  rt: ReaderRuntime,
  labels: readonly string[],
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (labels.length === 0 || labels.length > 32) {
    refuse('invalid_input', 'item_labels_invalid', ['labels'], 'Provide 1 to 32 decimal item labels.');
  }
  for (const l of labels) {
    if (!KEY_DIGITS.test(l)) {
      refuse('invalid_input', 'item_labels_invalid', ['labels'], `Invalid item label: ${l}`);
    }
  }
  const unique = [...new Set(labels)].sort();
  const cacheKey = `items:${unique.join(',')}`;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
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
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', cacheKey], 'Item metadata not cached locally.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const raw = (await client.execute({
      family: 'item_answer',
      teacherLabel: rt.principal.teacherLabel,
      teacherKey: rt.principal.teacherKey,
      lectureKeys: unique,
      answerReadAdmission: true,
    })) as {
      status?: string;
      answerBlockedReason?: string | null;
      itemAnswers?: Array<{
        identity: { lectureKey: string; outerLectureKey: string };
        answerLiteral: string;
        sourceUnitName?: string;
        sourcePatternName?: string;
        sourceDifficulty?: number;
        sourcePlaySeconds?: number;
      }>;
    };
    if (raw.status === 'blocked') {
      refuse(
        'permission_block',
        raw.answerBlockedReason ?? 'item_answer_blocked',
        ['GetLectureList'],
        'Item answer lookup was blocked by read policy.',
      );
    }
    const byKey = new Map<string, NonNullable<typeof raw.itemAnswers>[number]>();
    for (const row of raw.itemAnswers ?? []) {
      byKey.set(row.identity.lectureKey, row);
    }
    const answers: Record<string, unknown>[] = [];
    const notFoundLabels: string[] = [];
    for (const label of unique) {
      const row = byKey.get(label);
      if (!row) {
        notFoundLabels.push(label);
        continue;
      }
      answers.push({
        label,
        lectureKey: row.identity.lectureKey,
        outerLectureKey: row.identity.outerLectureKey ?? null,
        answerLiteral: row.answerLiteral ?? null,
        unitName: row.sourceUnitName ?? null,
        patName: row.sourcePatternName ?? null,
        difficulty: row.sourceDifficulty ?? null,
        playSeconds: row.sourcePlaySeconds ?? null,
        cardUrl: computeItemCardUrl(label, 'obj'),
        previewUrls: computeItemCardPreviews(label),
      });
    }
    return {
      answers,
      notFoundLabels,
      totalCount: answers.length,
      observedAt: new Date(rt.cache.nowMs()).toISOString(),
    };
  });

  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier0_immutable',
    entityKind: 'item_bank_entry',
    scopeKey: `items_${unique.join('_')}`,
    payload: value,
  });

  return {
    data: value,
    cache: {
      tier: 'tier0_immutable',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}

// ---- 6. catalog (Tier 0 Immutable) -------------------------------------------------------------------

export interface CatalogReadInput {
  book?: string;
  unit?: string;
  query?: string;
  schoolLevel?: TextbookSchoolLevel;
  documentKind?: 'sample' | 'answer' | 'repair' | 'daily' | 'other' | 'all';
}

export async function readCatalog(
  rt: ReaderRuntime,
  input: CatalogReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const schoolLevel: TextbookSchoolLevel = input.schoolLevel ?? 'middle';
  if (!(TEXTBOOK_SCHOOL_LEVELS as readonly string[]).includes(schoolLevel)) {
    refuse('invalid_input', 'school_level_invalid', ['schoolLevel'], 'Use elementary, middle, or high.');
  }
  const kind = input.documentKind ?? 'all';
  const cacheKey = `catalog:${schoolLevel}`;

  let baseCatalog: {
    schoolLevel: TextbookSchoolLevel;
    catalogSha256: string;
    entries: Array<{
      documentRef: string;
      filename: string;
      kind: string;
      url: string;
      sourceLabels: string[];
    }>;
    observedAt: string;
  } | null = null;

  let hit = false;
  let lmsCalls = 0;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<typeof baseCatalog>(cacheKey);
    if (cached && cached.payload) {
      baseCatalog = cached.payload;
      hit = true;
    }
  }

  if (!baseCatalog) {
    if (rt.cacheOnly) {
      refuse('invalid_input', 'cache_miss', ['academy_read', cacheKey], 'Catalog not cached locally.');
    }
    const fetched = await withReadOnlyLmsClient(rt, async (client) => {
      const path = TEXTBOOK_CATALOG_PATH + (schoolLevel === 'middle' ? '' : `&grade=${schoolLevel}`);
      const html = await client.fetchReadPage({ path, method: 'GET' });
      const parsed = parseTextbookCatalog(html, sourceDomParser.parseFromString, schoolLevel);
      return {
        schoolLevel,
        catalogSha256: parsed.catalogSha256,
        entries: parsed.entries.map((e) => ({
          documentRef: e.documentRef,
          filename: e.filename,
          kind: e.kind,
          url: e.url,
          sourceLabels: [...e.sourceLabels],
        })),
        observedAt: new Date(rt.cache.nowMs()).toISOString(),
      };
    });
    baseCatalog = fetched.value;
    lmsCalls = fetched.lmsCalls;

    const tucRows: TextbookUnitCatalogRow[] = baseCatalog.entries.map((e, idx) => ({
      book_no: String(idx + 1),
      book_label: e.filename,
      school_level: schoolLevel,
      unit_code: e.documentRef.slice(0, 16),
      unit_title: e.sourceLabels[0] ?? e.filename,
      section_ordinal: idx + 1,
      section_kind: e.kind,
      cl1: null,
      cl2: null,
      cl3: null,
      cl4: null,
    }));
    rt.cache.upsertTextbookCatalog(tucRows);
    rt.cache.commitSpoolAndWatermark({
      source: 'textbook_unit_catalog',
      tier: 'tier0_immutable',
      scopeKey: `catalog_${schoolLevel}`,
      partitionName: `catalog_${schoolLevel}`,
      watermarkValue: baseCatalog.catalogSha256,
      records: tucRows as unknown as Record<string, unknown>[],
    });
    rt.cache.putEnvelope({
      cacheKey,
      tier: 'tier0_immutable',
      entityKind: 'textbook_unit_catalog',
      scopeKey: `catalog_${schoolLevel}`,
      payload: baseCatalog,
      watermarkValue: baseCatalog.catalogSha256,
    });
  }

  const needle = (input.query ?? input.book)?.toLocaleLowerCase();
  const matched = baseCatalog.entries.filter(
    (e) =>
      (kind === 'all' || e.kind === kind) &&
      (!needle ||
        [e.filename, ...e.sourceLabels].some((s) => s.toLocaleLowerCase().includes(needle))),
  );

  return {
    data: {
      schoolLevel: baseCatalog.schoolLevel,
      catalogSha256: baseCatalog.catalogSha256,
      entries: matched.slice(0, 100),
      totalObservedPdfLinks: baseCatalog.entries.length,
      totalMatched: matched.length,
      observedAt: baseCatalog.observedAt,
    },
    cache: {
      tier: 'tier0_immutable',
      hit,
      source: hit ? 'local_cache' : 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: baseCatalog.catalogSha256,
    },
  };
}

// ---- 7. prestudy (Tier 2 Live, 10m TTL + --fresh) ----------------------------------------------------

export interface PrestudyReadInput extends StudentSelector {
  status?: 'all' | 'waiting' | 'completed';
  prestudyKey?: string;
  analysisKey?: string;
  teacherKey?: string;
}

export async function readPrestudy(
  rt: ReaderRuntime,
  input: PrestudyReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const status = input.status ?? 'all';
  if (!['all', 'waiting', 'completed'].includes(status)) {
    refuse('invalid_input', 'status_invalid', ['status'], 'status must be all, waiting, or completed.');
  }
  if (input.prestudyKey && !KEY_DIGITS.test(input.prestudyKey)) {
    refuse('invalid_input', 'prestudy_key_invalid', ['prestudyKey'], 'prestudyKey must be decimal digits.');
  }
  if (input.analysisKey && !KEY_DIGITS.test(input.analysisKey)) {
    refuse('invalid_input', 'analysis_key_invalid', ['analysisKey'], 'analysisKey must be decimal digits.');
  }
  const targetTeacher = input.teacherKey ?? rt.principal.teacherKey;
  const scopeKey = `${input.studentKey ?? input.studentName ?? 'teacher'}:${targetTeacher}:${status}:${input.prestudyKey ?? ''}:${input.analysisKey ?? ''}`;
  const cacheKey = `prestudy:${scopeKey}`;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached && rt.cache.isTier2Fresh(cached.syncedAtMs)) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier2_live',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          stale: false,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse(
      'invalid_input',
      'cache_stale_or_missing',
      ['academy_read', 'prestudy'],
      'Tier 2 prestudy snapshot is missing or expired (>10m); re-run without --cache-only.',
    );
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    if (input.prestudyKey || input.analysisKey) {
      let detail: Record<string, unknown> | null = null;
      let analysisKey = input.analysisKey ?? null;
      let useAi = analysisKey !== null;
      let videoExpired: boolean | undefined;

      if (input.prestudyKey) {
        const raw = await client.callDirectServlet({
          servletPath: COURSE_DMANAGE_PATH,
          nameParam: 'reqCmd',
          name: 'GetPreStudyInfo',
          method: 'POST',
          params: { prestudy_key: input.prestudyKey },
          expectedFormat: 'json',
        });
        const parsed = prestudyDirectDetail(raw);
        detail = parsed.detail;
        videoExpired = parsed.videoExpired;
        if (analysisKey === null) {
          analysisKey = parsed.analysisKey;
          useAi = parsed.useAiReport && analysisKey !== null;
        }
      }

      let aiReport: { scores: number[]; sections: unknown[] } | null = null;
      if (analysisKey && useAi) {
        try {
          const html = await client.fetchReadPage({
            path: prestudyAiReportPath(analysisKey),
            method: 'GET',
          });
          const report = parsePrestudyReport(html, sourceDomParser.parseFromString);
          aiReport = { scores: report.scores, sections: report.sections };
        } catch (err) {
          if (!(err instanceof Error && err.message === 'prestudy_report_not_ready')) throw err;
        }
      }

      return {
        mode: 'detail',
        detail,
        ...(videoExpired !== undefined ? { videoExpired } : {}),
        analysisKey,
        aiReport,
        observedAt: new Date(rt.cache.nowMs()).toISOString(),
      };
    }

    const student =
      input.studentKey || input.studentName
        ? await resolveStudentLive(client, rt.principal, input, { teacherKey: targetTeacher })
        : null;

    let studentPrestudy: Record<string, unknown>[] | null = null;
    if (student) {
      const raw = await client.callDirectServlet({
        servletPath: COURSE_DMANAGE_PATH,
        nameParam: 'reqCmd',
        name: 'GetMyPreStudyList',
        method: 'POST',
        params: { school_key: rt.principal.collegeKey, user_key: student.studentKey, type: '2' },
        expectedFormat: 'json',
      });
      studentPrestudy = prestudyDirectRows(raw, 'prestudy_list');

      const snapshots: PrestudySnapshotRow[] = studentPrestudy
        .filter((r) => KEY_DIGITS.test(String(r.prestudyKey ?? '')))
        .map((r) => ({
          student_id: student.studentKey,
          prestudy_key: String(r.prestudyKey),
          analysis_key: r.analysisKey ? String(r.analysisKey) : null,
          status: String(r.status ?? 'observed'),
          video_expired: String(r.encodingResult ?? '').toUpperCase() === 'EXPIRED',
          has_ai_report: Boolean(r.analysisKey),
          score: typeof r.score === 'number' ? Math.round(r.score) : null,
          lesson_date: /^(\d{4}-\d{2}-\d{2})/.exec(String(r.lessonDate ?? r.regDate ?? ''))?.[1] ?? null,
          teacher_id: targetTeacher,
        }));
      rt.cache.upsertPrestudySnapshots(snapshots);
      rt.cache.commitSpoolAndWatermark({
        source: 'prestudy_snapshot',
        tier: 'tier2_live',
        scopeKey: student.studentKey,
        partitionName: `prestudy_${student.studentKey}`,
        watermarkValue: new Date(rt.cache.nowMs()).toISOString().slice(0, 19) + 'Z',
        records: snapshots as unknown as Record<string, unknown>[],
      });
    }

    const mine = student ? new Set((studentPrestudy ?? []).map((r) => String(r.prestudyKey))) : null;
    const filterForStudent = (list: Record<string, unknown>[]) =>
      !student
        ? list
        : list.filter(
            (r) =>
              mine!.has(String(r.prestudyKey)) ||
              (student.studentName !== null && r.name === student.studentName),
          );

    const waiting =
      status !== 'completed'
        ? filterForStudent(
            prestudyDirectRows(
              await client.callDirectServlet({
                servletPath: COURSE_DMANAGE_PATH,
                nameParam: 'reqCmd',
                name: 'GetUnPreStudyListInfo',
                method: 'POST',
                params: { teacher_pri_no: targetTeacher, condition: '0' },
                expectedFormat: 'json',
              }),
              'unprestudy_list_info',
            ),
          )
        : undefined;

    const completed =
      status !== 'waiting'
        ? filterForStudent(
            prestudyDirectRows(
              await client.callDirectServlet({
                servletPath: COURSE_DMANAGE_PATH,
                nameParam: 'reqCmd',
                name: 'GetCtPreStudyListInfo',
                method: 'POST',
                params: { teacher_pri_no: targetTeacher, condition: '0' },
                expectedFormat: 'json',
              }),
              'ctprestudy_list_info',
            ),
          )
        : undefined;

    let summary: unknown[] | undefined;
    if (targetTeacher === rt.principal.teacherKey && (!student || student.studentName)) {
      try {
        const html = await client.fetchReadPage({ path: PRESTUDY_SUMMARY_PATH, method: 'GET' });
        const all = parsePrestudySummary(html, sourceDomParser.parseFromString);
        summary = student?.studentName ? prestudyRowsForStudent(all, student.studentName) : all;
      } catch {
        // summary is optional enrichment
      }
    }

    return {
      mode: 'list',
      ...(student ? { student } : {}),
      ...(studentPrestudy ? { studentPrestudy } : {}),
      ...(waiting ? { waiting } : {}),
      ...(completed ? { completed } : {}),
      ...(summary ? { summary } : {}),
      observedAt: new Date(rt.cache.nowMs()).toISOString(),
    };
  });

  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier2_live',
    entityKind: 'prestudy_snapshot',
    scopeKey,
    payload: value,
  });

  return {
    data: value,
    cache: {
      tier: 'tier2_live',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      stale: false,
    },
  };
}

// ---- 8. dailyrecord get (Tier 1 Past Dates / Tier 2 Today + --for-write bypass) ----------------------

export interface DailyRecordGetInput extends StudentSelector {
  date?: string;
  dates?: string[];
  teacherKey?: string;
  forWrite?: boolean;
}

export async function readDailyRecord(
  rt: ReaderRuntime,
  input: DailyRecordGetInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  const today = seoulDateString(nowMs);
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }

  const raws = [...(input.date ? [input.date] : []), ...(input.dates ?? [])];
  const dates: string[] = [];
  for (const raw of raws.length > 0 ? raws : ['today']) {
    const d = resolveDateInput(raw, nowMs, 'today');
    if (!dates.includes(d)) dates.push(d);
  }
  if (dates.length > 14) {
    refuse('invalid_input', 'dates_over_14', ['dates'], 'At most 14 dates per dailyrecord get call.');
  }
  dates.sort();

  const requestedTeacher = input.teacherKey ?? rt.principal.teacherKey;
  const includesToday = dates.some((d) => d >= today);
  const tier = includesToday ? 'tier2_live' : 'tier1_watermark';
  const bypassCache = rt.fresh === true || input.forWrite === true;
  const scopeKey = `${input.studentKey ?? input.studentName ?? ''}:${requestedTeacher}:${dates.join(',')}`;
  // v2: envelopes carry records[].reportSeq/reportState; older envelopes lack them and are not served.
  const cacheKey = `dailyrecord:v2:${scopeKey}`;

  if (!bypassCache) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached && (tier === 'tier1_watermark' || rt.cache.isTier2Fresh(cached.syncedAtMs))) {
      return {
        // Envelopes cached before the labels existed get them here (a past-date envelope never expires).
        data: withCodeLabels(cached.payload),
        cache: {
          tier,
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
          stale: false,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse(
      'invalid_input',
      includesToday ? 'cache_stale_or_missing' : 'cache_miss',
      ['academy_read', 'dailyrecord'],
      'DailyRecord is not cached locally (or today snapshot expired).',
    );
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const student = await resolveStudentLive(client, rt.principal, input, {
      teacherKey: requestedTeacher,
    });
    const records: Record<string, unknown>[] = [];
    const lessonRowsToPersist: LessonRecordRow[] = [];

    for (const date of dates) {
      const html = await client.fetchReadPage({
        path: DAY_RECORD_PATH,
        method: 'POST',
        body: dayRecordMainBody(date, requestedTeacher),
      });
      const page = parseDayRecordHistoryPage(html, sourceDomParser.parseFromString);
      if (page.date !== null && page.date !== date) {
        refuse('parser_drift', 'day_record_scope_conflict', ['DayRecordServlet'], 'Returned date differed from requested date.');
      }

      const crossTeacher = requestedTeacher !== rt.principal.teacherKey;
      const echoed = crossTeacher && page.teacherKey !== null && page.teacherKey !== requestedTeacher;
      if (crossTeacher && !page.forbiddenMarker && page.teacherKey === null) {
        refuse('parser_drift', 'source_drift', ['DayRecordServlet'], 'Prior-teacher DayRecord page omitted teacher key.');
      }
      if (crossTeacher && (page.forbiddenMarker || echoed)) {
        records.push({
          lessonDate: date,
          teacherKey: requestedTeacher,
          recordStatus: 'prior_teacher_scope_forbidden',
          causeClass: 'permission_block',
          reasonCode: 'prior_teacher_scope_forbidden',
          fields: [],
        });
        continue;
      }

      const mine = page.rows.filter((r) => r.studentKey === student.studentKey);
      if (mine.length === 0) {
        records.push({
          lessonDate: date,
          teacherKey: requestedTeacher,
          recordStatus: 'no_record_on_date',
          causeClass: 'no_data',
          reasonCode: 'no_record_on_date',
          fields: [],
        });
        continue;
      }

      for (const [ord, row] of mine.entries()) {
        records.push({
          lessonDate: date,
          teacherKey: requestedTeacher,
          recordStatus: 'observed',
          courseKey: row.courseKey,
          membershipKey: row.membershipKey,
          recordKey: row.recordKey,
          // StudyReport key for `alimtalk plan --target`; null until the report is created (report_seq 0 on the page).
          reportSeq: row.reportState === 'created' ? (row.reportSeq ?? null) : null,
          reportState: row.reportState ?? 'no_control',
          fields: row.fields.map(withAssessmentLabel),
        });

        const fieldVal = (name: string) => row.fields.find((f) => f.field === name)?.value ?? '';
        const fieldLabel = (name: string) => row.fields.find((f) => f.field === name)?.label ?? '';
        if (KEY_DIGITS.test(student.studentKey) && row.membershipKey && KEY_DIGITS.test(row.membershipKey)) {
          lessonRowsToPersist.push({
            source_namespace: 'studyq:day_record',
            student_id: student.studentKey,
            lesson_date: date,
            row_ordinal: ord,
            course_id: row.courseKey ?? '0',
            course_label: row.courseKey ?? 'course',
            membership_key: row.membershipKey,
            record_key: row.recordKey ?? null,
            attendance: fieldVal('attendance'),
            attendance_label: fieldLabel('attendance') || fieldVal('attendance'),
            progress: fieldVal('progress'),
            homework: fieldVal('homework'),
            lesson_memo: fieldVal('lessonMemo'),
            daily_test_assessment: fieldVal('dailyTestAssessment'),
            previous_homework_assessment: fieldVal('previousHomeworkAssessment'),
            cut_fields: 0,
          });
        }
      }
    }

    if (lessonRowsToPersist.length > 0) {
      rt.cache.upsertLessonRecords(lessonRowsToPersist);
      const maxDate = dates[dates.length - 1]!;
      rt.cache.commitSpoolAndWatermark({
        source: 'lesson_record',
        tier,
        scopeKey: `${student.studentKey}|${requestedTeacher}`,
        partitionName: `lesson_${student.studentKey}_${maxDate}`,
        watermarkValue: maxDate,
        records: lessonRowsToPersist as unknown as Record<string, unknown>[],
      });
    }

    return {
      student,
      dates,
      teacherKey: requestedTeacher,
      forWrite: input.forWrite === true,
      records,
      assessmentCodeLabels: ASSESSMENT_CODE_LABELS,
      totalCount: records.length,
      observedAt: new Date(nowMs).toISOString(),
    };
  });

  const latestDate = dates[dates.length - 1]!;
  rt.cache.putEnvelope({
    cacheKey,
    tier,
    entityKind: 'lesson_record',
    scopeKey,
    payload: value,
    watermarkValue: latestDate,
  });

  return {
    data: value,
    cache: {
      tier,
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: latestDate,
      stale: false,
    },
  };
}

// ---- 9. cism get (Tier 1 Watermarked, colleague --teacher allowed) -----------------------------------

export interface CismReadInput {
  date?: string;
  month?: string;
  teacherKey?: string;
}

export async function readCism(
  rt: ReaderRuntime,
  input: CismReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }
  if (input.month !== undefined && !ISO_MONTH.test(input.month)) {
    refuse('invalid_input', 'month_invalid', ['month'], 'month must be YYYY-MM.');
  }
  const targetTeacher = input.teacherKey ?? rt.principal.teacherKey;
  const colleagueMode = targetTeacher !== rt.principal.teacherKey;
  const resolvedDate = input.month ? undefined : resolveDateInput(input.date, nowMs, 'today');
  const scopeKey = `${targetTeacher}:${input.month ?? resolvedDate}`;
  const cacheKey = `cism:${scopeKey}`;
  const wmValue = input.month ?? resolvedDate!;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: cached.watermarkValue,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', cacheKey], 'CISM report not cached locally.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const teacher = {
      teacherKey: targetTeacher,
      teacherLabel: colleagueMode ? '' : rt.principal.teacherLabel,
    };
    const fetchWeek = async (date: string) => {
      const path =
        CISM_PATH + '?' + new URLSearchParams({ reqCmd: 'CismChartMain', tutor_pri_no: targetTeacher, the_date: date });
      const html = await client.fetchReadPage({ path, method: 'GET' });
      return parseCismReport(
        html,
        sourceDomParser.parseFromString,
        date,
        teacher,
        colleagueMode ? { colleagueMode: true } : undefined,
      );
    };

    const cismRows: CismWeeklyRecordRow[] = [];
    if (input.month) {
      const dates = cismMonthDates(input.month);
      const monthReports = [];
      for (const [idx, d] of dates.entries()) {
        const rep = await fetchWeek(d);
        monthReports.push(rep);
        cismRows.push({
          teacher_id: targetTeacher,
          month: input.month,
          week_index: String(idx + 1),
          lesson_date: d,
          entry_count: rep.fields.length,
          summary_sha256: createHash('sha256').update(JSON.stringify(rep.fields)).digest('hex'),
        });
      }
      rt.cache.upsertCismWeeklyRecords(cismRows);
      rt.cache.commitSpoolAndWatermark({
        source: 'cism_weekly_record',
        tier: 'tier1_watermark',
        scopeKey: `${targetTeacher}|${input.month}`,
        partitionName: `cism_${targetTeacher}_${input.month}`,
        watermarkValue: input.month,
        records: cismRows as unknown as Record<string, unknown>[],
      });
      return {
        mode: 'month',
        month: input.month,
        teacherKey: targetTeacher,
        monthReports,
        totalCount: monthReports.length,
        observedAt: new Date(nowMs).toISOString(),
      };
    }

    const weekReport = await fetchWeek(resolvedDate!);
    cismRows.push({
      teacher_id: targetTeacher,
      month: resolvedDate!.slice(0, 7),
      week_index: resolvedDate!,
      lesson_date: resolvedDate!,
      entry_count: weekReport.fields.length,
      summary_sha256: createHash('sha256').update(JSON.stringify(weekReport.fields)).digest('hex'),
    });
    rt.cache.upsertCismWeeklyRecords(cismRows);
    rt.cache.commitSpoolAndWatermark({
      source: 'cism_weekly_record',
      tier: 'tier1_watermark',
      scopeKey: `${targetTeacher}|${resolvedDate!}`,
      partitionName: `cism_${targetTeacher}_${resolvedDate!}`,
      watermarkValue: resolvedDate!,
      records: cismRows as unknown as Record<string, unknown>[],
    });
    return {
      mode: 'week',
      date: resolvedDate!,
      teacherKey: targetTeacher,
      weekReport,
      observedAt: new Date(nowMs).toISOString(),
    };
  });

  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier1_watermark',
    entityKind: 'cism_weekly_record',
    scopeKey,
    payload: value,
    watermarkValue: wmValue,
  });

  return {
    data: value,
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: wmValue,
    },
  };
}

// ---- 10. attendance (Tier 2 Live, 10m TTL + --fresh) -------------------------------------------------

export interface AttendanceReadInput {
  date?: string;
  month?: string;
  startDate?: string;
  endDate?: string;
  groupKey?: string;
}

export async function readAttendance(
  rt: ReaderRuntime,
  input: AttendanceReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  if (input.groupKey !== undefined && !KEY_DIGITS.test(input.groupKey)) {
    refuse('invalid_input', 'group_key_invalid', ['groupKey'], 'groupKey must be decimal digits.');
  }
  if (input.month !== undefined && !ISO_MONTH.test(input.month)) {
    refuse('invalid_input', 'month_invalid', ['month'], 'month must be YYYY-MM.');
  }

  let windowSpec: { from?: string; through?: string; month?: string } = {};
  if (input.startDate || input.endDate) {
    const a = resolveDateInput(input.startDate ?? input.endDate, nowMs, 'today');
    const b = resolveDateInput(input.endDate ?? input.startDate, nowMs, 'today');
    if (a > b) refuse('invalid_input', 'date_range_inverted', ['startDate', 'endDate'], 'startDate must be <= endDate.');
    windowSpec = { from: a, through: b };
  } else if (input.date) {
    const d = resolveDateInput(input.date, nowMs, 'today');
    windowSpec = { from: d, through: d };
  } else if (input.month) {
    windowSpec = { month: input.month };
  }

  const scopeKey = `${windowSpec.month ?? `${windowSpec.from ?? 'current'}..${windowSpec.through ?? ''}`}:${input.groupKey ?? ''}`;
  const cacheKey = `attendance:${scopeKey}`;

  if (!rt.fresh) {
    const cached = rt.cache.getEnvelope<Record<string, unknown>>(cacheKey);
    if (cached && rt.cache.isTier2Fresh(cached.syncedAtMs)) {
      return {
        data: cached.payload,
        cache: {
          tier: 'tier2_live',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          stale: false,
        },
      };
    }
  }
  if (rt.cacheOnly) {
    refuse(
      'invalid_input',
      'cache_stale_or_missing',
      ['academy_read', cacheKey],
      'Tier 2 attendance snapshot is missing or expired (>10m).',
    );
  }

  let windows;
  try {
    windows = attendanceWindows({
      ...(windowSpec.from ? { from: windowSpec.from, through: windowSpec.through } : {}),
      ...(windowSpec.month ? { month: windowSpec.month } : {}),
      ...(input.groupKey ? { groupKey: input.groupKey } : {}),
    });
  } catch {
    refuse('invalid_input', 'date_range_over_31_days_or_invalid', ['attendance'], 'Attendance range must be <= 31 days.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const rows: Record<string, unknown>[] = [];
    let groups: Array<{ groupKey: string; groupName: string; selected: boolean }> = [];
    let students: Array<{ studentKey: string; studentName: string }> = [];

    for (const w of windows) {
      const html = await client.fetchReadPage({ path: w.request.path, method: 'GET' });
      const page = parseAttendance(html, sourceDomParser.parseFromString, rt.principal.teacherKey, {
        month: w.month,
        ...(w.range ? { range: w.range } : {}),
      });
      rows.push(...(page.rows as unknown as Record<string, unknown>[]));
      if (groups.length === 0) {
        groups = page.groups.map((g) => ({ groupKey: g.key, groupName: g.label, selected: g.selected }));
        students = page.students.map((s) => ({ studentKey: s.key, studentName: s.label }));
      }
    }

    const snapshots: AttendanceSnapshotRow[] = rows
      .filter((r) => typeof r.lessonDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.lessonDate))
      .map((r, idx) => ({
        student_id: students[idx]?.studentKey && KEY_DIGITS.test(students[idx]!.studentKey) ? students[idx]!.studentKey : String(idx + 1),
        lesson_date: String(r.lessonDate),
        attendance_code: String(r.attendanceStatus ?? 'unknown').slice(0, 32),
        attendance_label: String(r.attendanceStatus ?? 'unknown').slice(0, 64),
        group_label: groups.find((g) => g.selected)?.groupName ?? null,
        teacher_id: rt.principal.teacherKey,
      }));
    if (snapshots.length > 0) {
      rt.cache.upsertAttendanceSnapshots(snapshots);
      rt.cache.commitSpoolAndWatermark({
        source: 'attendance_snapshot',
        tier: 'tier2_live',
        scopeKey,
        partitionName: `attendance_${rt.principal.teacherKey}`,
        watermarkValue: new Date(nowMs).toISOString().slice(0, 19) + 'Z',
        records: snapshots as unknown as Record<string, unknown>[],
      });
    }

    return {
      rows,
      groups,
      students,
      totalCount: rows.length,
      observedAt: new Date(nowMs).toISOString(),
    };
  });

  rt.cache.putEnvelope({
    cacheKey,
    tier: 'tier2_live',
    entityKind: 'attendance_snapshot',
    scopeKey,
    payload: value,
  });

  return {
    data: value,
    cache: {
      tier: 'tier2_live',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      stale: false,
    },
  };
}

// ---- 11. alimtalk list (Tier 1 Watermarked, zero message bodies in cache!) ---------------------------

export interface AlimtalkListInput extends StudentSelector {
  startDate?: string;
  endDate?: string;
}

const ALIMTALK_NO_DATA =
  /^(?:조회된\s*데이터가\s*없습니다|데이터가\s*없습니다|검색\s*결과가\s*없습니다|내역이\s*없습니다|no\s*data)\.?$/i;

function cleanAlimtalkCell(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b(?:jsessionid|cookie|user_jumin)\s*[=:]\s*\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function parseAlimtalkTable(html: string): Array<{
  alimKey: string;
  reportDate: string | null;
  sentDatetime: string | null;
  status: string;
  templateKind: string | null;
  isReserve: boolean;
}> {
  if (Buffer.byteLength(html, 'utf8') > 2 * 1024 * 1024) {
    refuse('parser_drift', 'source_rejected', ['AlimtalkList'], 'AlimtalkList response exceeded 2 MiB.');
  }
  if (isLmsLoginPage(html)) {
    throw Error('authentication_required');
  }
  const doc = sourceDomParser.parseFromString(html, 'text/html');
  const tables = [...doc.querySelectorAll('table')];
  if (tables.length === 0) {
    refuse('parser_drift', 'source_drift', ['AlimtalkList'], 'AlimtalkList HTML contained no table.');
  }
  const rows: Array<{
    alimKey: string;
    reportDate: string | null;
    sentDatetime: string | null;
    status: string;
    templateKind: string | null;
    isReserve: boolean;
  }> = [];

  let syntheticIdx = 1;
  for (const table of tables) {
    for (const tr of [...table.querySelectorAll('tr')]) {
      const tds = [...tr.querySelectorAll('td')];
      if (tds.length === 0) continue;
      if (tds.length === 1) {
        const txt = cleanAlimtalkCell(tds[0]!.textContent ?? '');
        if (!txt || ALIMTALK_NO_DATA.test(txt)) continue;
      }
      const cells = tds.map((td) => cleanAlimtalkCell(td.textContent ?? ''));
      // Cell text without control labels: a reserved row carries a cancel button (`취소`) that is not a state.
      const stateCells = tds.map((td) => {
        const copy = td.cloneNode(true) as Element;
        for (const b of [...copy.querySelectorAll('button')]) b.remove();
        return cleanAlimtalkCell(copy.textContent ?? '');
      });
      if (cells.every((c) => !c)) continue;

      const sentCell = cells.find((c) => /\b20\d{2}[-./]\d{2}[-./]\d{2}\b/.test(c)) ?? null;
      const dateMatch = sentCell ? /(20\d{2})[-./](\d{2})[-./](\d{2})/.exec(sentCell) : null;
      const reportDate = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null;
      const explicitKey = tr.getAttribute('data-alim-key') ?? cells.find((c) => /^[1-9][0-9]{3,15}$/.test(c));
      const alimKey = explicitKey && KEY_DIGITS.test(explicitKey) ? explicitKey : String(900000 + syntheticIdx++);
      // Live AlimtalkList rows: cells[2] is the masked recipient phone (never stored), cells[3] the template title
      // (`스터디 리포트`, `예습영상 Ai분석`). No cell carries a delivery state, so the state is read from the row:
      // a cancelled or reserved marker anywhere in it, else a listed (sent) dispatch.
      const templateKind = cells[3] || null;
      // The student-name cell (cells[1]) and the masked phone (cells[2]) never carry the state.
      const rowText = stateCells.filter((_, i) => i !== 1 && i !== 2).join(' ');
      const isCancelled = /취소|cancel/i.test(rowText);
      const isReserve = !isCancelled && /예약|reserve|scheduled|발송대기/i.test(rowText);
      const status = isCancelled ? 'cancelled' : isReserve ? 'scheduled' : 'sent';

      rows.push({
        alimKey,
        reportDate,
        sentDatetime: sentCell,
        status,
        templateKind,
        isReserve,
      });
    }
  }
  return rows;
}

export async function readAlimtalkList(
  rt: ReaderRuntime,
  input: AlimtalkListInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  const endDate = input.endDate ? resolveDateInput(input.endDate, nowMs, 'today') : seoulDateString(nowMs);
  const startDate = input.startDate ? resolveDateInput(input.startDate, nowMs, 'today') : undefined;
  if (startDate && startDate > endDate) {
    refuse('invalid_input', 'date_range_inverted', ['startDate', 'endDate'], 'startDate must be <= endDate.');
  }
  const wmScope = `${input.studentKey ?? 'all'}|${rt.principal.teacherKey}`;
  const existingWm = rt.cache.getWatermark('tier1_watermark', 'alimtalk_dispatch', wmScope);

  if (!rt.fresh && existingWm && endDate <= existingWm.watermark_value) {
    const cachedRows = rt.cache.queryAlimtalkDispatches({
      studentId: input.studentKey,
      startDate,
      endDate,
    });
    return {
      data: {
        period: { startDate: startDate ?? null, endDate },
        rows: cachedRows,
        totalCount: cachedRows.length,
      },
      cache: {
        tier: 'tier1_watermark',
        hit: true,
        source: 'local_cache',
        lmsCalls: 0,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        watermark: existingWm.watermark_value,
      },
    };
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['academy_read', 'alimtalk_dispatch'], 'Alimtalk history not cached locally.');
  }

  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, async (client) => {
    const html = await client.fetchReadPage({
      path: `${ALIMTALK_PATH}?p_process=AlimtalkList`,
      method: 'GET',
    });
    const parsed = parseAlimtalkTable(html);
    const dispatchRows: AlimtalkDispatchRow[] = parsed
      .filter((r) => r.reportDate !== null)
      .map((r) => ({
        alim_key: r.alimKey,
        student_id: input.studentKey && KEY_DIGITS.test(input.studentKey) ? input.studentKey : '0',
        report_seq: null,
        report_date: r.reportDate!,
        is_reserve: r.isReserve,
        sent_datetime: r.sentDatetime,
        status: r.status,
        template_kind: r.templateKind,
        teacher_id: rt.principal.teacherKey,
      }));

    rt.cache.upsertAlimtalkDispatches(dispatchRows);
    rt.cache.commitSpoolAndWatermark({
      source: 'alimtalk_dispatch',
      tier: 'tier1_watermark',
      scopeKey: wmScope,
      partitionName: `alimtalk_${input.studentKey ?? 'all'}`,
      watermarkValue: endDate,
      records: dispatchRows as unknown as Record<string, unknown>[],
    });

    const filtered = dispatchRows.filter((r) => {
      if (startDate && r.report_date < startDate) return false;
      if (r.report_date > endDate) return false;
      return true;
    });

    return {
      period: { startDate: startDate ?? null, endDate },
      rows: filtered,
      totalCount: filtered.length,
      observedAt: new Date(nowMs).toISOString(),
    };
  });

  return {
    data: value,
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: 'lms_live',
      lmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: endDate,
    },
  };
}

// ---- 12. brief (Composite local sql_student_cache_brief fast path + live hydration) ------------------

export interface BriefReadInput extends StudentSelector {
  date?: string;
  assessmentDays?: number;
  bookLabel?: string;
  teacherKey?: string;
}

export async function readBrief(
  rt: ReaderRuntime,
  input: BriefReadInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const nowMs = rt.cache.nowMs();
  const assessmentDays = input.assessmentDays ?? 30;
  if (!Number.isInteger(assessmentDays) || assessmentDays < 1 || assessmentDays > 90) {
    refuse('invalid_input', 'assessment_days_invalid', ['assessmentDays'], 'assessmentDays must be 1..90.');
  }
  if (input.teacherKey !== undefined && !KEY_DIGITS.test(input.teacherKey)) {
    refuse('invalid_input', 'teacher_key_invalid', ['teacherKey'], 'teacherKey must be decimal digits.');
  }
  const date = resolveDateInput(input.date, nowMs, 'today');

  // Local <10ms fast path via native sql_student_cache_brief when studentKey is known & cached!
  const crossTeacher = Boolean(input.teacherKey && input.teacherKey !== rt.principal.teacherKey);
  if (!rt.fresh && !crossTeacher && input.studentKey && KEY_DIGITS.test(input.studentKey) && !input.bookLabel) {
    const sqlBrief = rt.cache.sqlStudentCacheBrief(input.studentKey);
    const totalCached =
      sqlBrief.books_count +
      sqlBrief.sections_count +
      sqlBrief.lesson_records_count +
      sqlBrief.assessments_count +
      sqlBrief.alimtalk_count +
      sqlBrief.prestudy_count;
    if (totalCached > 0 || rt.cacheOnly) {
      if (totalCached === 0 && rt.cacheOnly) {
        refuse('invalid_input', 'cache_miss', ['sql_student_cache_brief'], 'No cached records for student.');
      }
      const sinceDate = addDays(date, -(assessmentDays - 1));
      const wrongBank = rt.cache.sqlStudentWrongBank(input.studentKey, sinceDate);
      const wrongItems = rt.cache.sqlStudentWrongItems(input.studentKey, sinceDate);
      return {
        data: {
          student: { studentKey: input.studentKey },
          date,
          assessmentDays,
          cacheBrief: sqlBrief,
          wrongBank,
          wrongItems,
        },
        cache: {
          tier: 'tier1_watermark',
          hit: true,
          source: 'local_cache',
          lmsCalls: 0,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          watermark: sqlBrief.latest_assessment_date || sqlBrief.latest_lesson_date || null,
        },
      };
    }
  }

  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['sql_student_cache_brief'], 'Pass numeric studentKey for --cache-only brief.');
  }

  let totalLmsCalls = 0;
  const studentRes = await readStudent(rt, {
    studentKey: input.studentKey,
    studentName: input.studentName,
    teacherKey: input.teacherKey,
  });
  totalLmsCalls += studentRes.cache.lmsCalls;
  const resolved = rec(studentRes.data.student);
  const sk = String(resolved.studentKey ?? input.studentKey ?? '');

  const startDate = addDays(date, -(assessmentDays - 1));
  const assessRes = await readAssessments(rt, {
    studentKey: sk,
    startDate,
    endDate: date,
    testType: 'all',
    teacherKey: input.teacherKey,
  });
  totalLmsCalls += assessRes.cache.lmsCalls;

  const drRes = await readDailyRecord(rt, { studentKey: sk, date, teacherKey: input.teacherKey });
  totalLmsCalls += drRes.cache.lmsCalls;

  const psRes = await readPrestudy(rt, { studentKey: sk, status: 'all', teacherKey: input.teacherKey });
  totalLmsCalls += psRes.cache.lmsCalls;

  const sqlBrief = KEY_DIGITS.test(sk) ? rt.cache.sqlStudentCacheBrief(sk) : null;
  const wrongBank = KEY_DIGITS.test(sk) ? rt.cache.sqlStudentWrongBank(sk, startDate) : [];
  const wrongItems = KEY_DIGITS.test(sk) ? rt.cache.sqlStudentWrongItems(sk, startDate) : [];

  return {
    data: {
      student: resolved,
      date,
      assessmentDays,
      cacheBrief: sqlBrief,
      wrongBank,
      wrongItems,
      courses: studentRes.data.courses ?? [],
      dailyRecord: drRes.data,
      prestudy: psRes.data,
      assessments: assessRes.data,
      observedAt: new Date(nowMs).toISOString(),
    },
    cache: {
      tier: 'tier2_live',
      hit: false,
      source: totalLmsCalls > 0 ? 'lms_live' : 'local_cache',
      lmsCalls: totalLmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      watermark: date,
    },
  };
}

// ---- 13. report book & report official (JSON reads, R3) ----------------------------------------------

/** The PDF input of a course-book report for `edu-ops pdf report` (StudyQReport type 22): the server
 * answer verbatim as block data and no report-info keys, as academy_book_report_get renders it. */
/** `report book --out`: the course_book PDF input, created new (`wx`, never through an existing file or symlink) with mode 0600. */
export function writeBookReportPdfInput(outPath: string, raw: Record<string, unknown>): void {
  try {
    writeFileSync(outPath, JSON.stringify(bookReportPdfInput(raw)) + '\n', { mode: 0o600, flag: 'wx' });
  } catch {
    refuse('invalid_input', 'output_exists_or_unwritable', ['--out'], 'Pass a new --out path the worker can write.');
  }
}

export function bookReportPdfInput(raw: Record<string, unknown>): {
  reportType: 'course_book';
  keys: Record<string, never>;
  blockData: Record<string, unknown>;
} {
  return { reportType: 'course_book', keys: {}, blockData: raw };
}

/** Reads one course-book report with an authenticated client. The report is verified against the
 * student's roster name (getCourseBookReport echoes it in block1), so a missing --student-name is
 * resolved from the branch-wide roster by key; the key itself is never sent as the name. */
export async function readBookReportWithClient(
  client: Pick<AcademyHttpClient, 'callDirectServlet' | 'readCourseBookReport'>,
  principal: AcademyPrincipal,
  input: { studentKey: string; studentName?: string; courseKey: string; bookNo: string },
): Promise<{ student: ResolvedStudent; report: Awaited<ReturnType<AcademyHttpClient['readCourseBookReport']>> }> {
  const student = await resolveStudentLive(
    client as AcademyHttpClient,
    principal,
    { studentKey: input.studentKey, ...(input.studentName ? { studentName: input.studentName } : {}) },
    { branchWide: true },
  );
  if (!student.studentName) {
    refuse(
      'invalid_input',
      'student_name_unresolved',
      ['RegAppCommandServlet.getStudentList'],
      'The student key is not on the branch roster; pass --student-name with the LMS name.',
    );
  }
  const report = await client.readCourseBookReport({
    teacherLabel: principal.teacherLabel,
    studentKey: input.studentKey,
    studentName: student.studentName!,
    courseKey: input.courseKey,
    bookNo: input.bookNo,
  });
  return { student, report };
}

/** The PDF input of an attempt as the LMS prints it (`edu-ops report formative`): the report type the vendor's report request names
 * (paperPrintRead.ts parseReportItem: 16 ganga, 17 formative, 18 na_score, 20 diag), the keys of that request and the block data of
 * that type's ReportViewServlet view as the server sent it. Created new (`wx`), mode 0600. */
const VENDOR_VIEWS = { ganga: 'GaReportView', formative: 'FaView', na_score: 'NaScoreResultView', diag: 'DiagReportView' } as const;
/** The report request and view reads of `readPrintedReport` with an authenticated client (the roster name is the request's `student_name`). */
export async function readPrintedReportWithClient(
  client: Pick<AcademyHttpClient, 'callDirectServlet' | 'readReportItem' | 'readReportView'>,
  principal: AcademyPrincipal,
  input: { studentKey: string; studentName?: string; testingNo: string; classNo: string },
): Promise<{ item: { reportType: 16 | 17 | 18 | 20; classNo: string }; reportType: (typeof VENDOR_REPORT_TYPES)[16 | 17 | 18 | 20]; raw: Record<string, unknown> }> {
  const student = await resolveStudentLive(
    client as AcademyHttpClient,
    principal,
    { studentKey: input.studentKey, ...(input.studentName ? { studentName: input.studentName } : {}) },
    { branchWide: true },
  );
  if (!student.studentName) {
    refuse('invalid_input', 'student_name_unresolved', ['RegAppCommandServlet.getStudentList'], 'Pass --student-name with the LMS roster name.');
  }
  const item = await client.readReportItem(input.testingNo, input.studentKey, student.studentName!);
  const reportType = VENDOR_REPORT_TYPES[item.reportType];
  // The class key of the LMS item, not the caller's default: the attempt's view is read and keyed as the LMS prints it.
  const raw = await client.readReportView(VENDOR_VIEWS[reportType], { testingNo: input.testingNo, studentKey: input.studentKey, classNo: item.classNo });
  return { item, reportType, raw };
}

export async function readPrintedReport(
  rt: ReaderRuntime,
  input: { studentKey: string; studentName?: string; testingNo: string; classNo?: string; outPath?: string },
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const classNo = input.classNo ?? '0';
  if (!KEY_DIGITS.test(input.studentKey) || !KEY_DIGITS.test(input.testingNo) || !/^(0|[1-9][0-9]{0,15})$/.test(classNo)) {
    refuse('invalid_input', 'report_keys_invalid', ['studentKey', 'testingNo', 'classNo'], 'Pass numeric student key, --testing-no and --class-no.');
  }
  if (rt.cacheOnly) refuse('invalid_input', 'cache_miss', ['report_formative'], 'The printed report requires a live LMS read.');
  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, (client) =>
    readPrintedReportWithClient(client, rt.principal, { ...input, classNo }),
  );
  let pdfInputPath: string | undefined;
  if (input.outPath) {
    try {
      writeFileSync(
        input.outPath,
        JSON.stringify({ reportType: value.reportType, keys: { testingNo: input.testingNo, studentKey: input.studentKey, classNo: value.item.classNo }, blockData: value.raw }) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
    } catch {
      refuse('invalid_input', 'output_exists_or_unwritable', ['--out'], 'Pass a new --out path the worker can write.');
    }
    pdfInputPath = input.outPath;
  }
  return {
    data: {
      vendorReportType: value.item.reportType,
      classNo: value.item.classNo,
      reportType: value.reportType,
      view: VENDOR_VIEWS[value.reportType],
      blocks: Object.keys(value.raw).filter((k) => /^block[0-9]+$/.test(k)).length,
      ...(pdfInputPath
        ? { pdfInput: { savedToPath: pdfInputPath, reportType: value.reportType, next: 'edu-ops pdf report --input <savedToPath> --output <pdf>' } }
        : {}),
    },
    cache: { tier: 'tier2_live', hit: false, source: 'lms_live', lmsCalls, latencyMs: Math.round((performance.now() - started) * 100) / 100, watermark: null },
  };
}

export async function readBookReport(
  rt: ReaderRuntime,
  input: { studentKey: string; studentName?: string; courseKey: string; bookNo: string; outPath?: string },
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (!KEY_DIGITS.test(input.studentKey) || !KEY_DIGITS.test(input.courseKey) || !KEY_DIGITS.test(input.bookNo)) {
    refuse('invalid_input', 'report_keys_invalid', ['studentKey', 'courseKey', 'bookNo'], 'Pass numeric student, course-key, and book-no.');
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['report_book'], 'Book report requires live LMS read.');
  }
  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, (client) =>
    readBookReportWithClient(client, rt.principal, input),
  );
  const raw = value.report.raw;
  let pdfInputPath: string | undefined;
  if (input.outPath) {
    writeBookReportPdfInput(input.outPath, raw);
    pdfInputPath = input.outPath;
  }
  return {
    data: {
      studentSource: value.student.source,
      summary: compactBookReportSummary(raw as unknown as Record<string, unknown>),
      raw: redactSensitive(raw),
      ...(pdfInputPath
        ? { pdfInput: { savedToPath: pdfInputPath, reportType: 'course_book', next: 'edu-ops pdf report --input <savedToPath> --output <pdf>' } }
        : {}),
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

export async function readOfficialReport(
  rt: ReaderRuntime,
  input: { view: string; params: Record<string, string> },
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (!input.view.trim()) {
    refuse('invalid_input', 'report_view_required', ['view'], 'Pass --view <report_view_name>.');
  }
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_miss', ['report_official'], 'Official report requires live LMS read.');
  }
  const { value, lmsCalls } = await withReadOnlyLmsClient(rt, (client) =>
    client.readReportView(input.view, input.params),
  );
  return {
    data: {
      view: input.view,
      report: redactSensitive(value),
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

// ---- 14. sync (--tier 0|1|2|all) ---------------------------------------------------------------------

export interface SyncInput {
  tiers: Array<0 | 1 | 2>;
  studentKey?: string;
  since?: string;
  date?: string;
  schoolLevel?: TextbookSchoolLevel;
  cl1?: number;
  cl2?: number;
  cl3?: number;
  patNo?: string;
  includeItems?: boolean;
}

export async function runSync(
  rt: ReaderRuntime,
  input: SyncInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  if (rt.cacheOnly) {
    refuse('invalid_input', 'cache_only_sync_conflict', ['sync'], 'Cannot run edu-ops sync with --cache-only.');
  }
  let totalLmsCalls = 0;
  const synced: string[] = [];

  if (input.tiers.includes(0)) {
    const cat = await readCatalog(rt, { schoolLevel: input.schoolLevel ?? 'middle' });
    totalLmsCalls += cat.cache.lmsCalls;
    synced.push(`tier0:catalog:${input.schoolLevel ?? 'middle'}`);
    if (input.cl1 !== undefined) {
      const ibDeps = {
        cache: rt.cache,
        withLmsClient: <T>(fn: (c: AcademyHttpClient) => Promise<T>) => withReadOnlyLmsClient(rt, fn),
        fresh: rt.fresh,
        cacheOnly: false,
      };
      const cats = await readItemBankCategories(ibDeps, {
        cl1: input.cl1,
        cl2: input.cl2,
        cl3: input.cl3,
      });
      totalLmsCalls += cats.cache.lmsCalls;
      synced.push(`tier0:item_bank_categories:${input.cl1}`);
      if (input.cl2 && input.cl3 && input.patNo) {
        const list = await readItemBankList(ibDeps, {
          cl1: input.cl1,
          cl2: input.cl2,
          cl3: input.cl3,
          patNo: input.patNo,
        });
        totalLmsCalls += list.cache.lmsCalls;
        synced.push(`tier0:item_bank_list:${input.patNo}`);
      }
    }
  }

  if (input.tiers.includes(1) && input.studentKey) {
    const assess = await readAssessments(rt, {
      studentKey: input.studentKey,
      startDate: input.since,
      endDate: input.date,
      includeItems: input.includeItems,
    });
    totalLmsCalls += assess.cache.lmsCalls;
    synced.push(`tier1:assessment_result:${input.studentKey}${input.includeItems ? ':items' : ''}`);

    const alim = await readAlimtalkList(rt, {
      studentKey: input.studentKey,
      startDate: input.since,
      endDate: input.date,
    });
    totalLmsCalls += alim.cache.lmsCalls;
    synced.push(`tier1:alimtalk_dispatch:${input.studentKey}`);
  }

  if (input.tiers.includes(2)) {
    if (input.studentKey) {
      const ps = await readPrestudy({ ...rt, fresh: true }, { studentKey: input.studentKey });
      totalLmsCalls += ps.cache.lmsCalls;
      synced.push(`tier2:prestudy_snapshot:${input.studentKey}`);
    }
    const att = await readAttendance({ ...rt, fresh: true }, { date: input.date });
    totalLmsCalls += att.cache.lmsCalls;
    synced.push('tier2:attendance_snapshot');
  }

  const watermarks = rt.cache.sqlCacheTierHealth();
  return {
    data: {
      tiers: input.tiers,
      synced,
      watermarks,
      totalWatermarks: watermarks.length,
    },
    cache: {
      tier: 'tier1_watermark',
      hit: false,
      source: totalLmsCalls > 0 ? 'hybrid_incremental' : 'local_cache',
      lmsCalls: totalLmsCalls,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}

/**
 * The DayRecord page's own radio labels, by code, for the two assessment fields (the same table the
 * write path qualifies, dc-gang-a lessonJournalHttp.ts). A code field's label comes from this table,
 * never from memory: previousHomeworkAssessment has C, B, B+, A, A+ and no C+.
 */
export const ASSESSMENT_CODE_LABELS: Readonly<Record<'dailyTestAssessment' | 'previousHomeworkAssessment', Readonly<Record<string, string>>>> = {
  dailyTestAssessment: JOURNAL_HTTP_SOURCE_CONTRACT.assessmentLabels.daily_test_radio,
  previousHomeworkAssessment: JOURNAL_HTTP_SOURCE_CONTRACT.assessmentLabels.homework_radio,
};

export function withAssessmentLabel<T extends { field: string; value?: unknown; label?: unknown }>(f: T): T {
  if (f.field !== 'dailyTestAssessment' && f.field !== 'previousHomeworkAssessment') return f;
  // A label the page itself gave is kept; a missing, null or empty one is filled from the table.
  if (typeof f.label === 'string' && f.label.length > 0) return f;  const table = ASSESSMENT_CODE_LABELS[f.field] as Readonly<Record<string, string>>;
  const value = typeof f.value === 'string' ? f.value : '';
  return Object.hasOwn(table, value) ? { ...f, label: table[value] } : f;
}

/** A dailyrecord get payload with the code labels on (for payloads cached before they existed). */
export function withCodeLabels(payload: Record<string, unknown>): Record<string, unknown> {
  const records = Array.isArray(payload.records)
    ? (payload.records as Array<Record<string, unknown>>).map((r) =>
        Array.isArray(r.fields)
          ? { ...r, fields: (r.fields as Array<{ field: string; value?: unknown; label?: unknown }>).map(withAssessmentLabel) }
          : r,
      )
    : payload.records;
  return { ...payload, records, assessmentCodeLabels: ASSESSMENT_CODE_LABELS };
}
