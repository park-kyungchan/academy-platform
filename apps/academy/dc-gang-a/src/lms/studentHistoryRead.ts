/**
 * Read-only student handover history reads (docs/academy-mcp/specs/student-history.md):
 * - view `enrollment`: GetMyCourseList (via MobileRedirectServlet) -> teachers[], courses[], optional diff
 * - view `assessment`: appTestingList + GetStudentClassStatusList (+ optional GetMyCourseUnitList)
 * - view `prestudy`: GetMyPreStudyList -> prestudy[] carrying prior teacherKey, stripping video URLs/file_path
 * - view `dailyrecord`: POST DayRecordServlet p_process=Main across 1..14 dates with optional prior teacherId,
 *   explicitly marking `prior_teacher_scope_forbidden` when LMS restricts cross-teacher access.
 *
 * Fail closed on auth/session pages, off-roster students (direct_scope_refused), size/row bounds (source_rejected),
 * and structural drift (source_drift). Never mutates Academy data.
 */
import {isLmsLoginPage,LmsReadRefusal} from './lmsScheduleRead';
import {MOBILE_REDIRECT_PATH,mobileRedirectReadEffect} from './lmsRouteRegistry';

export {MOBILE_REDIRECT_PATH};
export const DAY_RECORD_PATH = '/servlet/controller.cct.tutor.DayRecordServlet';
export const STUDENT_HISTORY_VIEWS = ['enrollment', 'assessment', 'prestudy', 'dailyrecord'] as const;
export type StudentHistoryView = typeof STUDENT_HISTORY_VIEWS[number];
export const MAX_HISTORY_DATES = 14;
export const MAX_HISTORY_ROWS = 1000;
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const MAX_CELL_CHARS = 500;


export type StudentHistoryRefusalCode =
  | 'authentication_required'
  | 'direct_scope_refused'
  | 'source_rejected'
  | 'source_drift';

export class StudentHistoryRefusal extends Error {
  constructor(readonly code: StudentHistoryRefusalCode) {
    super(code);
    this.name = 'StudentHistoryRefusal';
  }
}
function refuse(code: StudentHistoryRefusalCode): never {
  throw new StudentHistoryRefusal(code);
}

export type StudentHistoryInput =
  | {
      view: 'enrollment';
      studentKey?: string;
      displayName?: string;
      knownTeacherId?: string;
      knownCourseKeys?: string[];
    }
  | {
      view: 'assessment';
      studentKey?: string;
      displayName?: string;
      date?: string;
      courseKey?: string;
      userCourseKey?: string;
      includeUnits?: boolean;
    }
  | {
      view: 'prestudy';
      studentKey?: string;
      displayName?: string;
      prestudyType?: string;
    }
  | {
      view: 'dailyrecord';
      studentKey?: string;
      displayName?: string;
      dates: string[];
      teacherId?: string;
    };

export interface EnrollmentTeacher {
  teacherKey: string;
  teacherName: string;
}
export interface EnrollmentCourse {
  courseKey: string;
  userCourseKey: string | null;
  courseName: string;
  teacherKey: string | null;
  teacherName: string | null;
  gradeNo: string | null;
  lastUnitKey: string | null;
}
export interface EnrollmentDiff {
  knownTeacherId: string | null;
  teacherChanged: boolean | null;
  observedTeacherKeys: string[];
  priorTeacherKeys: string[];
  addedCourseKeys: string[];
  removedCourseKeys: string[];
}
export interface AssessmentTestRow {
  paperNo: string;
  testingNo: string;
  testingName: string;
  date: string | null;
  teacherName: string | null;
  className: string | null;
  subjectName: string | null;
  assessmentName: string | null;
  assessmentNo: string | null;
  applyFlag: string | null;
  questionCount: number | null;
}
export interface ClassStatusRow {
  stepName: string;
  stepType: string | null;
  stepResult: string | null;
  unitName: string | null;
  dateTime: string | null;
}
export interface CourseUnitRow {
  unitKey: string | null;
  unitName: string;
  stepName: string | null;
  status: string | null;
}
export interface PrestudyHistoryRow {
  prestudyKey: string;
  type: string | null;
  version: string | null;
  studentKey: string;
  teacherKey: string | null;
  prestudyName: string;
  unitName: string | null;
  createdAt: string | null;
}
export interface DailyRecordHistoryEntry {
  lessonDate: string;
  requestedTeacherKey: string;
  recordStatus: 'observed' | 'no_record_on_date' | 'prior_teacher_scope_forbidden';
  teacherKey: string | null;
  courseId: string | null;
  membershipId: string | null;
  recordKey: string | null;
  attendance: string | null;
  progress: string | null;
  homework: string | null;
  lessonMemo: string | null;
  dailyTestAssessment: string | null;
  previousHomeworkAssessment: string | null;
}

export type StudentHistoryRead =
  | {
      view: 'enrollment';
      student: {studentKey: string; displayName: string | null};
      teachers: EnrollmentTeacher[];
      courses: EnrollmentCourse[];
      diff: EnrollmentDiff | null;
      otherStudentRowsOmitted: number;
    }
  | {
      view: 'assessment';
      student: {studentKey: string; displayName: string | null};
      tests: AssessmentTestRow[];
      classStatus: ClassStatusRow[];
      courseUnits?: CourseUnitRow[];
      otherStudentRowsOmitted: number;
    }
  | {
      view: 'prestudy';
      student: {studentKey: string; displayName: string | null};
      prestudy: PrestudyHistoryRow[];
      otherStudentRowsOmitted: number;
    }
  | {
      view: 'dailyrecord';
      student: {studentKey: string; displayName: string | null};
      requestedTeacherKey: string;
      principalTeacherKey: string;
      records: DailyRecordHistoryEntry[];
      otherStudentRowsOmitted: number;
    };

const NUMERIC_KEY = /^[1-9][0-9]{0,15}$/;
const PRESTUDY_TYPE = /^[0-9]{1,4}$/;
const CALENDAR_DATE = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
const URL_LIKE = /https?:\/\/|\/\/[a-z0-9.-]+\/|\.(?:mp4|m3u8|webm)\b/i;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !CALENDAR_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function cleanText(raw: unknown, maxLen = MAX_CELL_CHARS): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (!str) return null;
  if (URL_LIKE.test(str)) return null;
  return str.slice(0, maxLen);
}

function cleanKey(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return String(raw);
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (/^[0-9]{1,20}$/.test(s)) return s;
  }
  return null;
}

function cleanInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^[0-9]{1,9}$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

const VIEW_ALLOWED_MEMBERS: Record<StudentHistoryView, readonly string[]> = {
  enrollment: ['view', 'studentKey', 'displayName', 'knownTeacherId', 'knownCourseKeys'],
  assessment: ['view', 'studentKey', 'displayName', 'date', 'courseKey', 'userCourseKey', 'includeUnits'],
  prestudy: ['view', 'studentKey', 'displayName', 'prestudyType'],
  dailyrecord: ['view', 'studentKey', 'displayName', 'dates', 'teacherId'],
};

/** R1: strict input validation before any LMS HTTP request. */
export function studentHistoryInputIssues(value: Record<string, unknown>): {path: string[]; message: string}[] {
  const issues: {path: string[]; message: string}[] = [];
  const view = value.view;
  if (typeof view !== 'string' || !(STUDENT_HISTORY_VIEWS as readonly string[]).includes(view)) {
    issues.push({path: ['view'], message: 'invalid_view'});
    return issues;
  }
  const allowed = new Set(VIEW_ALLOWED_MEMBERS[view as StudentHistoryView]);
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && !allowed.has(k)) {
      issues.push({path: [k], message: `member_not_allowed_for_${view}`});
    }
  }
  const hasKey = value.studentKey !== undefined;
  const hasName = value.displayName !== undefined;
  if (hasKey === hasName) {
    issues.push({path: ['studentKey'], message: 'exactly_one_of_studentKey_or_displayName_required'});
  }
  if (hasKey && (typeof value.studentKey !== 'string' || !NUMERIC_KEY.test(value.studentKey))) {
    issues.push({path: ['studentKey'], message: 'invalid_studentKey'});
  }
  if (hasName && (typeof value.displayName !== 'string' || value.displayName.trim().length === 0 || value.displayName.length > 80 || /[\u0000-\u001f]/.test(value.displayName))) {
    issues.push({path: ['displayName'], message: 'invalid_displayName'});
  }

  if (view === 'enrollment') {
    if (value.knownTeacherId !== undefined && (typeof value.knownTeacherId !== 'string' || !NUMERIC_KEY.test(value.knownTeacherId))) {
      issues.push({path: ['knownTeacherId'], message: 'invalid_knownTeacherId'});
    }
    if (value.knownCourseKeys !== undefined) {
      if (!Array.isArray(value.knownCourseKeys) || value.knownCourseKeys.length > 100 || value.knownCourseKeys.some(k => typeof k !== 'string' || !NUMERIC_KEY.test(k))) {
        issues.push({path: ['knownCourseKeys'], message: 'invalid_knownCourseKeys'});
      }
    }
  } else if (view === 'assessment') {
    if (value.date !== undefined && !isCalendarDate(value.date)) {
      issues.push({path: ['date'], message: 'invalid_date'});
    }
    if (value.courseKey !== undefined && (typeof value.courseKey !== 'string' || !NUMERIC_KEY.test(value.courseKey))) {
      issues.push({path: ['courseKey'], message: 'invalid_courseKey'});
    }
    if (value.userCourseKey !== undefined && (typeof value.userCourseKey !== 'string' || !NUMERIC_KEY.test(value.userCourseKey))) {
      issues.push({path: ['userCourseKey'], message: 'invalid_userCourseKey'});
    }
    if (value.includeUnits === true && (value.courseKey === undefined || value.userCourseKey === undefined)) {
      issues.push({path: ['includeUnits'], message: 'includeUnits_requires_courseKey_and_userCourseKey'});
    }
    if (value.includeUnits !== true && (value.courseKey !== undefined || value.userCourseKey !== undefined)) {
      issues.push({path: ['includeUnits'], message: 'courseKey_and_userCourseKey_require_includeUnits_true'});
    }
  } else if (view === 'prestudy') {
    if (value.prestudyType !== undefined && (typeof value.prestudyType !== 'string' || !PRESTUDY_TYPE.test(value.prestudyType))) {
      issues.push({path: ['prestudyType'], message: 'invalid_prestudyType'});
    }
  } else if (view === 'dailyrecord') {
    if (!Array.isArray(value.dates) || value.dates.length < 1 || value.dates.length > MAX_HISTORY_DATES) {
      issues.push({path: ['dates'], message: 'dates_must_hold_1_to_14_calendar_dates'});
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < value.dates.length; i++) {
        const d = value.dates[i];
        if (!isCalendarDate(d) || seen.has(d)) {
          issues.push({path: ['dates', String(i)], message: 'invalid_or_duplicate_date'});
        } else {
          seen.add(d);
        }
      }
    }
    if (value.teacherId !== undefined && (typeof value.teacherId !== 'string' || !NUMERIC_KEY.test(value.teacherId))) {
      issues.push({path: ['teacherId'], message: 'invalid_teacherId'});
    }
  }
  return issues;
}

export function qualifyStudentHistoryInput(value: unknown): StudentHistoryInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('tool_input_invalid');
  const issues = studentHistoryInputIssues(value as Record<string, unknown>);
  if (issues.length > 0) throw Error('tool_input_invalid');
  return value as StudentHistoryInput;
}

/** Build POST form body for one read-only MobileRedirectServlet app call. */
export function mobileRedirectBody(servlet: string, reqCmd: string, params: Record<string, string>): string {
  // Only the six read pairs of lmsRouteRegistry.ts (STUDENT_HISTORY_MOBILE_READ_COMMANDS) are ever built.
  if (mobileRedirectReadEffect('POST', servlet, reqCmd) !== 'read') refuse('source_drift');
  const form = new URLSearchParams();
  form.set('request_servlet', servlet);
  form.set('reqCmd', reqCmd);
  for (const [k, v] of Object.entries(params)) {
    if (k === 'request_servlet' || k === 'reqCmd') refuse('source_drift');
    form.set(k, v);
  }
  return form.toString();
}

/** Build POST form body for read-only DayRecordServlet Main for one date and teacher key. */
export function dayRecordHistoryBody(date: string, teacherKey: string): string {
  if (!isCalendarDate(date) || !NUMERIC_KEY.test(teacherKey)) throw Error('tool_input_invalid');
  return new URLSearchParams({
    p_process: 'Main',
    std_ymd: date.replaceAll('-', ''),
    grp_seq: '0',
    teacher_pri_no: teacherKey,
  }).toString();
}

function parseAppJson(raw: string): Record<string, unknown> {
  if (Buffer.byteLength(raw, 'utf8') > MAX_HISTORY_BYTES) refuse('source_rejected');
  if (isLmsLoginPage(raw)) refuse('authentication_required');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('source_drift');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refuse('source_drift');
  const obj = parsed as Record<string, unknown>;
  const resultCode = obj.resultCode ?? obj.result_code;
  if (resultCode === 101 || resultCode === 102 || resultCode === '101' || resultCode === '102') {
    refuse('authentication_required');
  }
  if (obj.result !== undefined && String(obj.result).toUpperCase() !== 'OK') {
    refuse('source_drift');
  }
  return obj;
}

function asArrayBounded(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) refuse('source_drift');
  if (value.length > MAX_HISTORY_ROWS) refuse('source_rejected');
  return value;
}

/** R2: Parse getStudentList roster response; throws direct_scope_refused when malformed. */
export function parseRosterKeys(raw: string): Set<string> {
  if (Buffer.byteLength(raw, 'utf8') > MAX_HISTORY_BYTES) refuse('source_rejected');
  if (isLmsLoginPage(raw)) refuse('authentication_required');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('direct_scope_refused');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refuse('direct_scope_refused');
  const obj = parsed as Record<string, unknown>;
  const resultCode = obj.resultCode ?? obj.result_code;
  if (resultCode === 101 || resultCode === 102 || resultCode === '101' || resultCode === '102') {
    refuse('authentication_required');
  }
  const container = (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data))
    ? (obj.data as Record<string, unknown>)
    : obj;
  const list = container.student_list;
  if (!Array.isArray(list)) refuse('direct_scope_refused');
  if (list.length > MAX_HISTORY_ROWS) refuse('source_rejected');
  const roster = new Set<string>();
  for (const row of list) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('direct_scope_refused');
    const key = cleanKey((row as Record<string, unknown>).user_key);
    if (!key) refuse('direct_scope_refused');
    roster.add(key);
  }
  return roster;
}

/** Direct roster read (SH-R1, DR-R6): the answer of `RegAppCommandServlet` `getStudentList` called directly, no `MobileRedirectServlet` pre-gate.
 * The 26-byte `SERVER_RET_SESSION_INVALID` body of the mobile gateway is an authentication refusal, never `direct_scope_refused` (F01). */
export function parseDirectRosterKeys(answer: unknown): Set<string> {
  if (typeof answer === 'string') {
    if (/SERVER_RET_SESSION_(INVALID|INACTIVE)/.test(answer)) refuse('authentication_required');
    return parseRosterKeys(answer);
  }
  return parseRosterKeys(JSON.stringify(answer ?? null));
}

/** R5: Parse GetMyCourseList JSON response into teachers[], courses[], and optional diff. */
export function parseEnrollmentHistory(
  raw: string,
  studentKey: string,
  displayName: string | null,
  knownTeacherId?: string,
  knownCourseKeys?: string[],
): Extract<StudentHistoryRead, {view: 'enrollment'}> {
  const obj = parseAppJson(raw);
  const data = (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data))
    ? (obj.data as Record<string, unknown>)
    : obj;
  if (data.teacher_list === undefined && data.course_list === undefined) refuse('source_drift');

  const teachers: EnrollmentTeacher[] = [];
  const seenTeachers = new Set<string>();
  for (const row of asArrayBounded(data.teacher_list)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
    const r = row as Record<string, unknown>;
    const teacherKey = cleanKey(r.teacher_pri_no);
    const teacherName = cleanText(r.teacher_name, 120) ?? '';
    if (!teacherKey) refuse('source_drift');
    if (!seenTeachers.has(teacherKey)) {
      seenTeachers.add(teacherKey);
      teachers.push({teacherKey, teacherName});
    }
  }

  let otherStudentRowsOmitted = 0;
  const courses: EnrollmentCourse[] = [];
  for (const row of asArrayBounded(data.course_list)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
    const r = row as Record<string, unknown>;
    const rowStudent = cleanKey(r.student_pri_no ?? r.pri_no);
    if (rowStudent && rowStudent !== studentKey) {
      otherStudentRowsOmitted++;
      continue;
    }
    const courseKey = cleanKey(r.course_key);
    if (!courseKey) refuse('source_drift');
    const teacherKey = cleanKey(r.teacher_pri_no);
    if (teacherKey && !seenTeachers.has(teacherKey)) {
      seenTeachers.add(teacherKey);
      teachers.push({teacherKey, teacherName: cleanText(r.teacher_name, 120) ?? ''});
    }
    courses.push({
      courseKey,
      userCourseKey: cleanKey(r.user_course_key),
      courseName: cleanText(r.course_name, 200) ?? '',
      teacherKey,
      teacherName: cleanText(r.teacher_name, 120),
      gradeNo: cleanKey(r.grade_no),
      lastUnitKey: cleanKey(r.last_sunit_key),
    });
  }

  let diff: EnrollmentDiff | null = null;
  if (knownTeacherId !== undefined || knownCourseKeys !== undefined) {
    const observedTeacherKeys = [...new Set(teachers.map(t => t.teacherKey))];
    const priorTeacherKeys = knownTeacherId
      ? observedTeacherKeys.filter(k => k !== knownTeacherId)
      : [];
    const observedCourseSet = new Set(courses.map(c => c.courseKey));
    const knownCourseSet = new Set(knownCourseKeys ?? []);
    const addedCourseKeys = knownCourseKeys ? [...observedCourseSet].filter(k => !knownCourseSet.has(k)) : [];
    const removedCourseKeys = knownCourseKeys ? [...knownCourseSet].filter(k => !observedCourseSet.has(k)) : [];
    diff = {
      knownTeacherId: knownTeacherId ?? null,
      teacherChanged: knownTeacherId !== undefined
        ? priorTeacherKeys.length > 0 || (observedTeacherKeys.length > 0 && !observedTeacherKeys.includes(knownTeacherId))
        : null,
      observedTeacherKeys,
      priorTeacherKeys,
      addedCourseKeys,
      removedCourseKeys,
    };
  }

  return {
    view: 'enrollment',
    student: {studentKey, displayName},
    teachers,
    courses,
    diff,
    otherStudentRowsOmitted,
  };
}

/** R6: Parse appTestingList + GetStudentClassStatusList (+ optional GetMyCourseUnitList). */
export function parseAssessmentHistory(
  testingRaw: string,
  classStatusRaw: string,
  studentKey: string,
  displayName: string | null,
  unitRaw?: string,
): Extract<StudentHistoryRead, {view: 'assessment'}> {
  const testingObj = parseAppJson(testingRaw);
  const testingData = (testingObj.data && typeof testingObj.data === 'object' && !Array.isArray(testingObj.data))
    ? (testingObj.data as Record<string, unknown>)
    : testingObj;
  if (testingData.testing_list === undefined) refuse('source_drift');

  let otherStudentRowsOmitted = 0;
  const tests: AssessmentTestRow[] = [];
  for (const row of asArrayBounded(testingData.testing_list)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
    const r = row as Record<string, unknown>;
    const rowStudent = cleanKey(r.pri_no ?? r.student_pri_no);
    if (rowStudent && rowStudent !== studentKey) {
      otherStudentRowsOmitted++;
      continue;
    }
    const paperNo = cleanKey(r.p_no);
    const testingNo = cleanKey(r.testing_no);
    if (!paperNo || !testingNo) refuse('source_drift');
    tests.push({
      paperNo,
      testingNo,
      testingName: cleanText(r.testing_name, 200) ?? '',
      date: cleanText(r.date, 40),
      teacherName: cleanText(r.teacher_name, 120),
      className: cleanText(r.cls_name, 120),
      subjectName: cleanText(r.subject_name, 120),
      assessmentName: cleanText(r.ass_name, 120),
      assessmentNo: cleanKey(r.ass_no),
      applyFlag: cleanText(r.apply_flg, 20),
      questionCount: cleanInt(r.questions),
    });
  }

  const statusObj = parseAppJson(classStatusRaw);
  const statusData = (statusObj.data && typeof statusObj.data === 'object' && !Array.isArray(statusObj.data))
    ? (statusObj.data as Record<string, unknown>)
    : statusObj;
  if (statusData.student_class_status_list === undefined) refuse('source_drift');

  const classStatus: ClassStatusRow[] = [];
  for (const row of asArrayBounded(statusData.student_class_status_list)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
    const r = row as Record<string, unknown>;
    const rowStudent = cleanKey(r.student_pri_no ?? r.pri_no);
    if (rowStudent && rowStudent !== studentKey) {
      otherStudentRowsOmitted++;
      continue;
    }
    classStatus.push({
      stepName: cleanText(r.step_name, 200) ?? '',
      stepType: cleanText(r.step_type, 80),
      stepResult: cleanText(r.step_result, 80),
      unitName: cleanText(r.sunit_name, 200),
      dateTime: cleanText(r.date_time, 60),
    });
  }

  let courseUnits: CourseUnitRow[] | undefined;
  if (unitRaw !== undefined) {
    const unitObj = parseAppJson(unitRaw);
    const unitData = (unitObj.data && typeof unitObj.data === 'object' && !Array.isArray(unitObj.data))
      ? (unitObj.data as Record<string, unknown>)
      : unitObj;
    const rawUnits = unitData.course_unit_list ?? unitData.unit_list ?? unitData.sunit_list;
    if (rawUnits === undefined) refuse('source_drift');
    courseUnits = [];
    for (const row of asArrayBounded(rawUnits)) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
      const r = row as Record<string, unknown>;
      courseUnits.push({
        unitKey: cleanKey(r.sunit_key ?? r.unit_key),
        unitName: cleanText(r.sunit_name ?? r.unit_name, 200) ?? '',
        stepName: cleanText(r.step_name, 120),
        status: cleanText(r.step_result ?? r.reserved_status ?? r.status, 80),
      });
    }
  }

  return {
    view: 'assessment',
    student: {studentKey, displayName},
    tests,
    classStatus,
    ...(courseUnits !== undefined ? {courseUnits} : {}),
    otherStudentRowsOmitted,
  };
}

/** R6 & R9: Parse GetMyPreStudyList preserving teacher_pri_no and stripping video URLs/file_path. */
export function parsePrestudyHistory(
  raw: string,
  studentKey: string,
  displayName: string | null,
): Extract<StudentHistoryRead, {view: 'prestudy'}> {
  const obj = parseAppJson(raw);
  const data = (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data))
    ? (obj.data as Record<string, unknown>)
    : obj;
  if (data.prestudy_list === undefined) refuse('source_drift');

  let otherStudentRowsOmitted = 0;
  const prestudy: PrestudyHistoryRow[] = [];
  for (const row of asArrayBounded(data.prestudy_list)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) refuse('source_drift');
    const r = row as Record<string, unknown>;
    const rowStudent = cleanKey(r.student_pri_no ?? r.user_key);
    if (rowStudent && rowStudent !== studentKey) {
      otherStudentRowsOmitted++;
      continue;
    }
    const prestudyKey = cleanKey(r.prestudy_key);
    if (!prestudyKey) refuse('source_drift');
    prestudy.push({
      prestudyKey,
      type: cleanText(r.type, 40),
      version: cleanText(r.version, 40),
      studentKey: rowStudent ?? studentKey,
      teacherKey: cleanKey(r.teacher_pri_no),
      prestudyName: cleanText(r.prestudy_name, 200) ?? '',
      unitName: cleanText(r.sunit_name, 200),
      createdAt: cleanText(r.create_datetime, 60),
    });
  }

  return {
    view: 'prestudy',
    student: {studentKey, displayName},
    prestudy,
    otherStudentRowsOmitted,
  };
}

type ParseDom = (html: string, mime: DOMParserSupportedType) => Document;

const HANDLER_TUPLE = /\bon(?:Attn|FoPrg|FoHw|FoMm)\s*\(\s*['"]?([0-9]+)['"]?\s*,\s*['"]?([0-9]+)['"]?\s*,\s*['"]?([0-9]+)['"]?\s*,\s*['"]?([0-9]+)['"]?\s*,\s*['"]?([0-9]+)['"]?\s*\)/;

function readFieldValue(row: Element, selectors: readonly string[]): string | null {
  for (const sel of selectors) {
    const el = row.querySelector(sel);
    if (!el) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'select') {
      const selected = el.querySelector('option[selected]') ?? el.querySelector('option');
      const v = selected?.getAttribute('value') ?? selected?.textContent ?? '';
      const cleaned = cleanText(v);
      if (cleaned) return cleaned;
    } else if (tag === 'textarea') {
      const cleaned = cleanText(el.textContent);
      if (cleaned) return cleaned;
    } else if (tag === 'input') {
      const cleaned = cleanText(el.getAttribute('value'));
      if (cleaned) return cleaned;
    } else {
      const cleaned = cleanText(el.textContent);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

/** R7: Parse one DayRecordServlet Main HTML page for a student, explicitly flagging cross-teacher scope blocks. */
export function parseDailyRecordHistoryPage(
  html: string,
  parseDom: ParseDom,
  lessonDate: string,
  studentKey: string,
  requestedTeacherKey: string,
  principalTeacherKey: string,
): {entry: DailyRecordHistoryEntry; otherStudentRowsOmitted: number} {
  if (Buffer.byteLength(html, 'utf8') > MAX_HISTORY_BYTES) refuse('source_rejected');
  if (isLmsLoginPage(html)) refuse('authentication_required');

  const doc = parseDom(html, 'text/html');
  const form = doc.querySelector('form[name="form1"], form#form1, form[name="dayRecordForm"]');
  const userFormTeacher = cleanKey(doc.querySelector('form[name="userForm"] input[name="pri_no"]')?.getAttribute('value'));
  const formTeacher = cleanKey(
    doc.querySelector('input[name="teacher_pri_no"], input[name="tutor_pri_no"], input[name="g_pri_no"]')?.getAttribute('value'),
  );
  const pageTeacher = formTeacher ?? userFormTeacher;

  const emptyEntry = (recordStatus: DailyRecordHistoryEntry['recordStatus']): DailyRecordHistoryEntry => ({
    lessonDate,
    requestedTeacherKey,
    recordStatus,
    teacherKey: pageTeacher,
    courseId: null,
    membershipId: null,
    recordKey: null,
    attendance: null,
    progress: null,
    homework: null,
    lessonMemo: null,
    dailyTestAssessment: null,
    previousHomeworkAssessment: null,
  });

  if (/권한이 없|접근이 제한|unauthorized|forbidden/i.test(html) && requestedTeacherKey !== principalTeacherKey) {
    return {entry: emptyEntry('prior_teacher_scope_forbidden'), otherStudentRowsOmitted: 0};
  }
  if (!form && !doc.querySelector('table')) refuse('source_drift');
  // MJ-3: a page of a prior teacher that names no teacher at all cannot show whose rows it holds (the LMS may have answered with the logged-in teacher's page): parser drift,
  // never `observed` under the prior teacher and never `prior_teacher_scope_forbidden` (a permission block) for a parse that found nothing.
  if (requestedTeacherKey !== principalTeacherKey && pageTeacher === null) refuse('source_drift');

  const rows = [...doc.querySelectorAll('table tbody tr, table tr')];
  if (rows.length > MAX_HISTORY_ROWS) refuse('source_rejected');

  let matched: DailyRecordHistoryEntry | null = null;
  let otherStudentRowsOmitted = 0;

  for (const row of rows) {
    const htmlSnippet = row.innerHTML ?? '';
    const m = HANDLER_TUPLE.exec(htmlSnippet);
    const attrStu = cleanKey(row.getAttribute('data-stu-pri-no'));
    const rowStudent = m?.[3] ?? attrStu;
    if (!rowStudent) continue;
    if (rowStudent !== studentKey) {
      otherStudentRowsOmitted++;
      continue;
    }
    const courseId = m?.[2] ?? cleanKey(row.getAttribute('data-course-seq'));
    const recordKey = m?.[4] ?? cleanKey(row.getAttribute('data-record-seq'));
    const membershipId = m?.[5] ?? cleanKey(row.getAttribute('data-cm-seq'));
    // The first row of the student is answered; a later row of the same student (another course) is not counted as another student's.
    if (matched) continue;
    const rowTeacher = cleanKey(row.getAttribute('data-teacher-pri-no')) ?? pageTeacher;

    matched = {
      lessonDate,
      requestedTeacherKey,
      recordStatus: 'observed',
      teacherKey: rowTeacher,
      courseId,
      membershipId,
      recordKey,
      attendance: readFieldValue(row, ['select[name^="attn"]', '[data-field="attendance"]', 'td.attendance']),
      progress: readFieldValue(row, ['textarea[name^="prg"]', 'input[name^="prg"]', '[data-field="progress"]']),
      homework: readFieldValue(row, ['textarea[name^="hw"]', 'input[name^="hw"]', '[data-field="homework"]']),
      lessonMemo: readFieldValue(row, ['textarea[name^="memo"]', 'input[name^="memo"]', '[data-field="lessonMemo"]']),
      dailyTestAssessment: readFieldValue(row, ['[data-field="dailyTestAssessment"]', 'input[name^="daily_test"]']),
      previousHomeworkAssessment: readFieldValue(row, ['[data-field="previousHomeworkAssessment"]', 'input[name^="hw_rate"]']),
    };
    // No break: every later row of another student is still counted in otherStudentRowsOmitted.
  }

  if (matched) {
    // If caller asked for a different teacher, verify LMS did not silently fall back to the principal teacher's row
    if (requestedTeacherKey !== principalTeacherKey && matched.teacherKey && matched.teacherKey !== requestedTeacherKey) {
      return {entry: emptyEntry('prior_teacher_scope_forbidden'), otherStudentRowsOmitted};
    }
    return {entry: matched, otherStudentRowsOmitted};
  }

  // No row found for the student on this date:
  // R7: when asking for a prior teacher and the server echoed the logged-in principal teacher's page, do not pretend it is an empty day.
  if (requestedTeacherKey !== principalTeacherKey && pageTeacher !== requestedTeacherKey) {
    return {entry: emptyEntry('prior_teacher_scope_forbidden'), otherStudentRowsOmitted};
  }

  return {entry: emptyEntry('no_record_on_date'), otherStudentRowsOmitted};
}

/** Normalize LmsReadRefusal and StudentHistoryRefusal to public refusal code strings. */
export function studentHistoryErrorCode(error: unknown): string | null {
  if (error instanceof StudentHistoryRefusal) return error.code;
  if (error instanceof LmsReadRefusal) return error.code;
  if (error instanceof Error && ['authentication_required', 'direct_scope_refused', 'source_rejected', 'source_drift', 'owner_account_busy'].includes(error.message)) {
    return error.message;
  }
  return null;
}
