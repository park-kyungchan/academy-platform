import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcademyCredential, AcademyPrincipal } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { applyJournalHttpAction } from '../../../../../apps/academy/dc-gang-a/src/lms/lessonJournalHttp.ts';
import { AcademyReadCache } from '../src/cache.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import {
  buildDailyRecordDraft,
  comparePairing,
  composeFromFacts,
  draftSha256,
  findPreviousLesson,
  givenLineFor,
  journalSessionOver,
  runDailyRecordDraft,
  type DailyRecordDraft,
  type DraftReaders,
  type JournalOpener,
  type JournalSourcePort,
} from '../src/dailyrecord-g3.ts';
import { runDailyRecordCheck } from '../src/dailyrecord-check.ts';
import { DAILYRECORD_RULES, parseTeacherNotes, textUnits, validateRecord, validateTextField } from '../src/dailyrecord-rules.ts';
import { resolveStructureBook } from '../src/dailyrecord-structure.ts';
import { shouldDelegateToWorker } from '../src/delegate.ts';
import { buildLessonPlan } from '../src/lesson.ts';
import type { ReaderRuntime } from '../src/readers.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

// Synthetic values only: invented keys, a placeholder student label, invented record text; no network, no LMS, no host store.
// Book names and unit labels are the public textbook structure data of academy-mcp (data/textbook-structure.json).
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });
const SK = '77001';
const NAME = 'Synthetic Student';
const DATE = '2031-03-10';
const PREV = '2031-03-08';
const NOW = Date.parse('2031-03-10T09:00:00Z'); // 18:00 Asia/Seoul
const HOST_STORES = ['/var/lib/academy-read/edu-ops-cache.sqlite', '/var/lib/academy-read/edu-ops/edu-ops-cache.sqlite'];
const hostStamp = () => HOST_STORES.map((p) => (existsSync(p) ? statSync(p).mtimeMs + ':' + statSync(p).size : 'absent')).join('|');
const HOST_STAMP_AT_LOAD = hostStamp();
const G512 = '가우스 초등학교 5학년 1학기(시리즈 2)';
const D511 = '다빈치 초등학교 5학년 1학기(시리즈 1)';
const U65 = '대단원6.다각형의 둘레와 넓이 > 소단원5.마름모와 사다리꼴의 넓이';
const U64 = '대단원6.다각형의 둘레와 넓이 > 소단원4.평행사변형과 삼각형의 넓이';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-dr-g3-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const attempt = (testingNo: string, title: string, date: string, score: number) => ({ testing_no: testingNo, paper_no: '9' + testingNo, paper_title: title, taken_date: date, score, item_count: 4, items: [] });
const FULL_DAY = [
  attempt('81010', '[필수예제] [가우스] 6-5 마름모와 사다리꼴의 넓이', DATE, 80),
  attempt('81011', '[유형다지기] [가우스] 6-5 마름모와 사다리꼴의 넓이', DATE, 90),
  attempt('81012', '[DT/ZT] 1-6-4 평행사변형과 삼각형의 넓이', DATE, 100),
  attempt('81013', '[DT/ZT] [발전] 1-6-4 평행사변형과 삼각형의 넓이', DATE, 75),
  attempt('81014', '[실력올리기] [다빈치] 2-2 약수와 배수 (2)', DATE, 60),
  attempt('81015', '[단원평가] 1-5 분수의 덧셈과 뺄셈 대단원 총괄', DATE, 55),
  attempt('81001', '[필수예제] [가우스] 6-4 평행사변형과 삼각형의 넓이', PREV, 100),
];
const COURSES = [{ course_name: '(22개정) 초5-1 가우스 2권 v1' }, { course_name: '(22개정) 초5-1 다빈치 1권 v1' }, { course_name: '(22개정) 초5-2 가우스 2권 v1' }];
const meta = { tier: 'tier1_watermark' as const, hit: false, source: 'lms_live' as const, lmsCalls: 1, latencyMs: 1 };
const dr = (date: string, recordKey: string, f: Record<string, string>) => ({ lessonDate: date, recordStatus: 'observed', recordKey, courseKey: '5', fields: Object.entries(f).map(([field, value]) => ({ field, value })) });
const RECORDS = [
  dr('2031-03-05', '11', { attendance: 'Y', progress: '- 지난 진도', homework: '- 지난 숙제', lessonMemo: '' }),
  dr(PREV, '12', { attendance: 'Y', progress: '- 진도 문안', homework: '- 2031-03-10까지\n- 워크북 6-5 풀이', lessonMemo: '' }),
  dr('2031-03-09', '99', { attendance: 'N', progress: '', homework: '', lessonMemo: '' }),
  dr(DATE, '13', { attendance: '', progress: '', homework: '', lessonMemo: '' }),
];

function readers(results: unknown[], log: string[] = []): DraftReaders {
  return {
    readAssessments: (async () => (log.push('assessments'), { data: { student: { studentKey: SK }, results }, cache: meta })) as unknown as DraftReaders['readAssessments'],
    readStudent: (async () => (log.push('student'), { data: { courses: COURSES }, cache: meta })) as unknown as DraftReaders['readStudent'],
    readDailyRecord: (async (_rt: ReaderRuntime, input: { dates?: string[]; forWrite?: boolean }) => {
      log.push('dailyrecord:' + (input.dates ?? []).length + ':' + (input.forWrite ? 'for-write' : 'cache'));
      return { data: { records: RECORDS.filter((r) => (input.dates ?? []).includes(r.lessonDate)) }, cache: meta };
    }) as unknown as DraftReaders['readDailyRecord'],
    readPrestudy: (async () => ({ data: { completed: [] }, cache: meta })) as unknown as DraftReaders['readPrestudy'],
  };
}

/** A synthetic LMS record source behind the legacy backend: only the HTTP side is fake; the save runs applyJournalHttpAction. */
interface Source {
  fields: Record<string, string>;
  previousDate: string | null;
  previousKey: string | null;
  writes: string[];
  logins: number;
  failReadbackAfterWrite: boolean;
  wrote: boolean;
}
function source(over: Partial<Source> = {}): Source {
  return { fields: { progress: '', homework: '', lessonMemo: '', attendance: '', dailyTestAssessment: '-1', previousHomeworkAssessment: '-1' }, previousDate: PREV, previousKey: '12', writes: [], logins: 0, failReadbackAfterWrite: false, wrote: false, ...over };
}
const TARGET = { studentName: NAME, date: DATE, groupId: '3', teacherKey: '99001', studentKey: SK, courseKey: '5', recordKey: '13', membershipKey: '8' };
function port(s: Source): JournalSourcePort {
  const state = () => {
    if (s.failReadbackAfterWrite && s.wrote) throw new Error('synthetic_readback_unavailable');
    const { previousHomeworkAssessment, ...rest } = s.fields;
    return { target: { ...TARGET }, fields: s.previousKey ? { ...s.fields } : rest, previousRecordKey: s.previousKey, previousDate: s.previousDate, wireDigest: 'a'.repeat(64) };
  };
  const row = (date: string) => {
    if (date === DATE) return { ...TARGET, fields: { progress: s.fields.progress!, homework: s.fields.homework!, lessonMemo: s.fields.lessonMemo!, attendance: s.fields.attendance! } };
    return { ...TARGET, date, recordKey: s.previousKey!, fields: { progress: '', homework: '', lessonMemo: '', attendance: 'Y' } };
  };
  const p = {
    authenticate: async () => {
      s.logins++;
    },
    discoverDayRecordGroups: async () => ({ groups: [{ groupId: '3' }] }),
    execute: async (input: { date: string }) => ({ dayRecords: [row(input.date)] }),
    journalState: async () => state(),
    applyJournalAction: async (action: any, admission: any) =>
      applyJournalHttpAction(action, {
        ...admission,
        read: async () => state(),
        write: async (a: { field: string; after: string }) => {
          s.writes.push(a.field);
          s.fields[a.field] = a.after;
          s.wrote = true;
        },
      }),
    close: () => {},
  };
  return p as unknown as JournalSourcePort;
}
const opener = (s: Source): JournalOpener => (async (rt, _mode, fn) => ({ value: await fn(journalSessionOver(port(s), rt, async () => ({ studentKey: SK, studentName: NAME }))), lmsCalls: 0 })) as JournalOpener;

const runtime = (storeDir: string, now = NOW): ReaderRuntime => ({ cache: new AcademyReadCache({ storeDir, ontRunner: null, now: () => now }), principal: PRINCIPAL, credential, sessionCache: null, noSessionCache: true });

function lessonStage(storeDir: string, clinics: unknown[], dtSources: unknown[]): void {
  const dir = join(storeDir, 'edu-ops-lesson', 'approvals');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'c'.repeat(64) + '.json'), JSON.stringify({ schema: 'edu-ops.lesson-approval/1', planSha256: 'c'.repeat(64), studentKey: SK, date: DATE, status: 'done', stage: { schema: 'edu-ops.lesson-stage/1', planG1: 'c'.repeat(64), studentKey: SK, date: DATE, clinics, dtSources, dtErrors: [], uncertain: false, lmsWrites: 1, lmsReads: 1 } }));
}

const NOTES = ['[homework]', '- 2031-03-12까지', '- 워크북 6-5 1~4쪽 풀이', '[lessonMemo]', '- 수요일(2031-03-12)에 대단원총괄평가를 진행할 예정입니다.', '[codes]', 'attendance = Y', 'dailyTestAssessment = suggested', 'previousHomeworkAssessment = 4', ''].join('\n');

function overrides(base: string, s: Source, results: unknown[], now = NOW): CliRuntimeOverrides {
  return { principal: PRINCIPAL, credential, now: () => now, storeDir: join(base, 'store'), dailyrecord: { readers: readers(results), journal: opener(s), ledgerPath: null, reprintRoot: null } };
}
async function draftFile(base: string, s: Source, results: unknown[], notes = NOTES): Promise<{ path: string; plan: DailyRecordDraft }> {
  const notesPath = join(base, 'notes.txt');
  writeFileSync(notesPath, notes);
  const path = join(base, 'draft-' + Math.random().toString(16).slice(2, 8) + '.json');
  const res = await runCli(['dailyrecord', 'draft', SK, '--date', DATE, '--teacher-notes', notesPath, '--out', path, '--store-dir', join(base, 'store')], overrides(base, s, results));
  expect(res.exitCode).toBe(EXIT_OK);
  return { path, plan: JSON.parse(readFileSync(path, 'utf8')) as DailyRecordDraft };
}
const ONE_SECTION = [attempt('81010', '[필수예제] [가우스] 6-5 마름모와 사다리꼴의 넓이', DATE, 80), attempt('81012', '[DT/ZT] 1-6-4 평행사변형과 삼각형의 넓이', DATE, 100)];

describe('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts', () => {
  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: course names resolve to one structure book each', () => {
    expect(resolveStructureBook('(22개정) 초5-1 가우스 2권 v1')?.book).toBe('가우스 5-1-2');
    expect(resolveStructureBook('(22개정) 초5-1 가우스 2권 v1')?.bookDisplay?.text).toBe(G512);
    expect(resolveStructureBook('no such book at all')).toBeNull();
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: the 직전 수업일 skips absences and the pairing is compared with the LMS record', () => {
    const prev = findPreviousLesson(RECORDS, DATE)!;
    expect(prev).toMatchObject({ date: PREV, recordKey: '12', attendance: 'Y' });
    expect(prev.homework).toBe('- 2031-03-10까지\n- 워크북 6-5 풀이');
    expect(comparePairing({ lessonDate: PREV, recordKey: '12' }, prev).status).toBe('match');
    expect(comparePairing({ lessonDate: '2031-03-05', recordKey: '11' }, prev).status).toBe('mismatch');
    expect(comparePairing(null, prev).status).toBe('first_lesson');
    expect(comparePairing({ lessonDate: PREV, recordKey: '12' }, null).status).toBe('unconfirmed');
    // Attendance unset with lesson text counts (a makeup lesson is a record like any other).
    const makeup = [...RECORDS, dr('2031-03-09', '98', { attendance: '', progress: '- 보강 진도', homework: '', lessonMemo: '' })];
    expect(findPreviousLesson(makeup, DATE)!.date).toBe('2031-03-09');
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: lines in M5/M7/M12 form, given materials, unmapped families', () => {
    const books = COURSES.map((c) => resolveStructureBook(c.course_name)!);
    const comp = composeFromFacts({
      date: DATE,
      books,
      unresolvedCourses: [],
      attempts: FULL_DAY.map((a) => ({ testingNo: a.testing_no, title: a.paper_title, takenDate: a.taken_date, score: a.score, itemCount: 4, wrongOrdinals: [] })),
      clinics: [{ testingNo: '81001', savedAt: DATE, attemptId: null, confirmedItems: 2, source: 'lesson_apply' }],
      givenDt: [{ section: '1-6-5', variant: 'basic', paperNo: '6600053', paperCode: null }, { section: '1-6-5', variant: '발전', paperNo: '6600055', paperCode: null }],
      prestudyChecked: [],
    });
    expect(comp.progress.map((l) => l.text)).toEqual([
      '- ' + G512 + ', ' + U65 + ' 필수예제·유형다지기 풀이 완료',
      '- ' + G512 + ', ' + U64 + ' DailyTest 기본 100점·발전 75점',
      '- ' + D511 + ', 대단원2.약수와 배수 > 약수와 배수 (2) 실력올리기 풀이 완료',
    ]);
    expect(comp.given.map((l) => l.text)).toEqual(['- 가우스 5-1-2, 유사클리닉 2문항', '- ' + G512 + ', ' + U65 + ' DailyTest 기본·발전']);
    expect(comp.unmapped).toEqual([{ testingNo: '81015', title: '[단원평가] 1-5 분수의 덧셈과 뺄셈 대단원 총괄', family: 'unit_test', reason: 'family_not_composed' }]);
    // Every composed line passes the rules; written in progress too, the given lines push the field past F9, which the validator reports.
    const progress = comp.progress.map((l) => l.text).join('\n');
    expect(textUnits(progress)).toBeLessThanOrEqual(400);
    expect(validateTextField('progress', progress)).toEqual([]);
    const withGiven = [...comp.progress.map((l) => l.text), ...comp.given.map((l) => givenLineFor(l, 'progress'))].join('\n');
    expect(validateTextField('progress', withGiven).map((x) => x.rule)).toEqual(['length_over_400', 'unit_repeated']);
    expect(validateTextField('homework', comp.given.map((l) => givenLineFor(l, 'homework')).join('\n'))).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: draft reads for-write, keeps teacher words verbatim, suggests codes, 0 writes, 0600 plan', async () => {
    const base = tmp();
    const s = source();
    lessonStage(join(base, 'store'), [{ testingNo: '81001', label: '가우스 6-4 필수예제', status: 'saved', confirmedItems: 2, predictedItems: 2 }], []);
    const log: string[] = [];
    const notesPath = join(base, 'notes.txt');
    writeFileSync(notesPath, NOTES);
    const out = join(base, 'draft.json');
    const o = overrides(base, s, ONE_SECTION);
    o.dailyrecord!.readers = readers([...ONE_SECTION, FULL_DAY[6]!], log);
    const res = await runCli(['dailyrecord', 'draft', SK, '--date', DATE, '--teacher-notes', notesPath, '--out', out, '--store-dir', join(base, 'store')], o);
    expect(res.exitCode).toBe(EXIT_OK);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(log).toContain('dailyrecord:14:for-write');
    const plan = JSON.parse(readFileSync(out, 'utf8')) as DailyRecordDraft;
    expect(s.writes).toEqual([]);
    expect(plan.pairing.status).toBe('match');
    expect(plan.previousLesson?.date).toBe(PREV);
    const byField = Object.fromEntries(plan.changes.map((c) => [c.field, c]));
    expect(byField.progress!.after).toBe(['- ' + G512 + ', ' + U65 + ' 필수예제 풀이 완료', '- ' + G512 + ', ' + U64 + ' DailyTest 기본 100점'].join('\n'));
    expect(byField.homework!.after).toBe(['- 2031-03-12까지', '- 가우스 5-1-2, 유사클리닉 2문항 풀이', '- 워크북 6-5 1~4쪽 풀이'].join('\n'));
    expect(byField.lessonMemo!.after).toBe('- 수요일(2031-03-12)에 대단원총괄평가를 진행할 예정입니다.');
    expect(byField.attendance).toMatchObject({ after: 'Y', source: 'teacher_notes' });
    expect(byField.dailyTestAssessment).toMatchObject({ after: '10', source: 'teacher_notes' });
    expect(byField.previousHomeworkAssessment).toMatchObject({ after: '4', effectRecordKey: '12' });
    expect(plan.validators.ok).toBe(true);
    expect(plan.planSha256).toBe(draftSha256(plan));
    expect(plan.needsTeacher.map((n) => n.code)).toContain('given_material_placement');
    expect(plan.suggestions.find((x) => x.field === 'previousHomeworkAssessment')).toMatchObject({ value: null, needsTeacher: true });
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: a mismatched pairing refuses previousHomeworkAssessment only; a DT below 100 needs the teacher', async () => {
    const base = tmp();
    const s = source({ previousDate: '2031-03-05', previousKey: '11' });
    const { plan } = await draftFile(base, s, FULL_DAY.slice(0, 4));
    expect(plan.pairing.status).toBe('mismatch');
    expect(plan.refusals).toContainEqual(expect.objectContaining({ field: 'previousHomeworkAssessment', reasonCode: 'previous_record_pairing_mismatch' }));
    expect(plan.changes.some((c) => c.field === 'previousHomeworkAssessment')).toBe(false);
    const dt = plan.suggestions.find((x) => x.field === 'dailyTestAssessment')!;
    expect(dt).toMatchObject({ value: '9', needsTeacher: true });
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: no notes means no code change and no memo; replace mode keeps only the teacher lines', () => {
    const obs = { target: { recordKey: '13', courseKey: '5', membershipKey: '8' }, previous: { lessonDate: PREV, recordKey: '12' }, fields: { progress: '', homework: '', lessonMemo: '', attendance: '', dailyTestAssessment: '-1', previousHomeworkAssessment: '-1' }, wireDigest: 'a'.repeat(64), observedAt: '2031-03-10T09:00:00.000Z' };
    const facts = { date: DATE, books: COURSES.map((c) => resolveStructureBook(c.course_name)!), unresolvedCourses: [], attempts: [{ testingNo: '81010', title: '[필수예제] [가우스] 6-5 마름모와 사다리꼴의 넓이', takenDate: DATE, score: 80, itemCount: 4, wrongOrdinals: [] }], clinics: [], givenDt: [], prestudyChecked: [] };
    const base = { nowMs: NOW, date: DATE, studentKey: SK, observation: obs, previousLesson: findPreviousLesson(RECORDS, DATE), facts, lmsCalls: 0, unavailable: [], factsView: {} };
    const plain = buildDailyRecordDraft({ ...base, notes: null });
    expect(plain.changes.map((c) => c.field)).toEqual(['progress']);
    const replaced = buildDailyRecordDraft({ ...base, notes: parseTeacherNotes('[progress:replace]\n- 하브루타 완료\n') });
    expect(replaced.changes).toEqual([expect.objectContaining({ field: 'progress', after: '- 하브루타 완료', source: 'teacher_notes' })]);
    expect(buildDailyRecordDraft({ ...base, notes: null }).planSha256).not.toBe(buildDailyRecordDraft({ ...base, nowMs: NOW + 1, notes: null }).planSha256);
  });
});

describe('edu_ops_dailyrecord_g3_r2_check_validators', () => {
  test('edu_ops_dailyrecord_g3_r2_check_validators: each writing rule has a rule code and a rule ID', () => {
    const codes = DAILYRECORD_RULES.map((r) => r.code);
    expect(new Set(codes).size).toBe(codes.length);
    const doc = readFileSync(join(import.meta.dir, '../../../../../content/skills/academy-dailyrecord-authoring/references/writing-rules.md'), 'utf8');
    expect(codes.filter((c) => !doc.includes('\x60' + c + '\x60'))).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: format, tone, vocabulary, old form, literal backslash-n and length', () => {
    const rules = (field: 'progress' | 'homework' | 'lessonMemo', text: string) => validateTextField(field, text).map((x) => x.rule);
    expect(rules('progress', '- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 개념예제 풀이 완료')).toContain('old_unit_form');
    expect(rules('progress', '- 필수예제 풀이 완료\\n- 유형다지기 풀이 완료')).toContain('literal_backslash_n');
    expect(rules('progress', '- 필수예제 풀이 완료\n\n- 유형다지기 풀이 완료')).toContain('blank_line');
    expect(rules('progress', '필수예제 풀이 완료')).toContain('line_prefix_missing');
    expect(rules('progress', '- 오답 채점 완료')).toContain('banned_word');
    expect(rules('progress', '- 22개정 가우스 교재 완료')).toContain('banned_word');
    expect(rules('progress', '- ' + G512 + ', ' + U65 + ' 필수예제 풀이 완료')).toEqual([]);
    expect(rules('progress', '- Daily Test 기본/발전 완료')).toEqual(expect.arrayContaining(['vocabulary_form', 'slash_joiner']));
    expect(rules('progress', '- 단원평가 10문제 중 9정답 완료')).toContain('count_unit');
    expect(rules('lessonMemo', '- 12월 3일(수)에 보강합니다.')).toContain('old_date_form');
    expect(rules('homework', '- 2031-03-12(수)까지 워크북 풀이')).toContain('deadline_line_form');
    expect(rules('homework', '- 2031-03-12까지')).toContain('deadline_order');
    expect(rules('progress', '- 가우스 5-1-2')).toContain('book_alone_line');
    expect(rules('progress', '- 대단원 총괄평가:')).toEqual(expect.arrayContaining(['heading_line', 'vocabulary_form']));
    expect(rules('progress', '- 2*3 계산 완료')).toContain('asterisk');
    expect(rules('progress', '- 오답클리닉을 완료했습니다.\n- 하브루타 완료')).toContain('progress_mixed_forms');
    expect(rules('lessonMemo', '- 다음 시간 보강')).toContain('memo_sentence_end');
    expect(rules('progress', '- ' + G512 + ', ' + U65 + ' 필수예제 풀이 완료\n- ' + G512 + ', ' + U65 + ' 유형다지기 풀이 완료')).toContain('unit_repeated');
    expect(rules('progress', '- ' + '가'.repeat(201))).toContain('length_over_400');
    expect(rules('progress', '- ' + '가'.repeat(199))).not.toContain('length_over_400');
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: facts of the notes and of the original are kept; code fields keep their scale and need a teacher word', () => {
    const notes = parseTeacherNotes('[lessonMemo]\n- 금요일(2031-03-14) 19:30에 보강합니다.\n');
    const missing = validateRecord({ fields: { lessonMemo: '- 금요일에 보강합니다.' }, notes }).violations.map((x) => x.rule);
    expect(missing).toEqual(expect.arrayContaining(['teacher_text_missing', 'fact_dropped']));
    const aligned = validateRecord({ fields: { progress: '- 단원평가 10문항 중 9문항 정답 85점' }, original: { progress: '- 단원평가(10문제 중 9정답) 85점' } });
    expect(aligned.violations.filter((x) => x.rule.startsWith('fact_'))).toEqual([]);
    const added = validateRecord({ fields: { progress: '- 단원평가 90점' }, original: { progress: '- 단원평가 85점' } }).violations.map((x) => x.rule);
    expect(added).toEqual(expect.arrayContaining(['fact_dropped', 'fact_added']));
    expect(validateRecord({ fields: { dailyTestAssessment: '80' } }).violations.map((x) => x.rule)).toEqual(['code_value_invalid']);
    expect(validateRecord({ fields: { attendance: 'Y' }, codeChanges: [{ field: 'attendance', source: 'server_facts' }] }).violations.map((x) => x.rule)).toEqual(['code_change_without_teacher_word']);
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: dailyrecord check exits 2 with the rule codes, 0 on clean text, runs as root without the worker', async () => {
    const base = tmp();
    const bad = join(base, 'bad.txt');
    writeFileSync(bad, '- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 Daily Test 완료\n');
    const res = await runCli(['dailyrecord', 'check', '--file', bad]);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    const out = JSON.parse(res.stdout);
    expect(out.reasonCode).toBe('dailyrecord_rules_failed');
    expect(out.checked).toEqual(expect.arrayContaining(['old_unit_form', 'vocabulary_form']));
    const good = join(base, 'good.txt');
    writeFileSync(good, '- ' + G512 + ', ' + U65 + ' 필수예제 풀이 완료\n');
    const ok = await runCli(['dailyrecord', 'check', '--file', good]);
    expect(ok.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(ok.stdout).data).toMatchObject({ ok: true, errors: 0 });
    expect(runDailyRecordCheck({ file: good, field: 'homework' }).violations.map((x) => x.rule)).toEqual(['homework_line_end']);
    expect(shouldDelegateToWorker(['dailyrecord', 'check', '--file', good], 0)).toBe(false);
    expect(shouldDelegateToWorker(['dailyrecord', 'draft', SK], 0)).toBe(true);
    expect(shouldDelegateToWorker(['dailyrecord', 'apply', '--plan', good], 0)).toBe(true);
  });
});

describe('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback', () => {
  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: refusals before any LMS request', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const apply = (approve: string, now = NOW) => runCli(['dailyrecord', 'apply', '--plan', path, '--approve', approve, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION, now));
    const logins = s.logins;
    expect(JSON.parse((await apply('nope')).stdout).reasonCode).toBe('user_approval_required');
    expect(JSON.parse((await apply('b'.repeat(64))).stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(JSON.parse((await apply(plan.planSha256, NOW + 16 * 60_000)).stdout).reasonCode).toBe('approval_expired');
    // A plan whose text breaks a rule is refused even with a matching sha.
    const tampered = structuredClone(plan);
    tampered.changes.find((c) => c.field === 'progress')!.after = '- 오답 채점 완료';
    tampered.planSha256 = draftSha256(tampered);
    const tpath = join(base, 'tampered.json');
    writeFileSync(tpath, JSON.stringify(tampered));
    const t = await runCli(['dailyrecord', 'apply', '--plan', tpath, '--approve', tampered.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(t.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(t.stdout)).toMatchObject({ reasonCode: 'dailyrecord_rules_failed', checked: ['banned_word'] });
    expect(s.logins).toBe(logins);
    expect(s.writes).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: the legacy save path writes each field once, reads back, prints memory and G4; a second apply replays with 0 writes', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(res.exitCode).toBe(EXIT_OK);
    const data = JSON.parse(res.stdout).data;
    expect(data.status).toBe('saved');
    expect(s.writes).toEqual(plan.changes.map((c) => c.field));
    expect(data.fields.every((f: { status: string; readback: string }) => f.status === 'persisted' && f.readback === 'match')).toBe(true);
    expect(data.readback.allFieldsMatch).toBe(true);
    expect(data.lmsWrites).toBe(plan.changes.length);
    expect(data.memory).toContain('edu-academy-memory observed <slug> dailyrecord ' + DATE);
    expect(data.next).toMatchObject({ gate: 'G4', command: 'edu-ops alimtalk plan --date ' + DATE + ' --student ' + SK + ' --out <plan file>' });
    for (const c of plan.changes) expect(s.fields[c.field]).toBe(c.after);
    const again = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(again.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(again.stdout).data).toMatchObject({ status: 'saved', lmsWrites: 0, approval: { replay: true } });
    expect(s.writes.length).toBe(plan.changes.length);
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: a record changed since the draft is refused with no write and the approval is released', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    s.fields.lessonMemo = '- 다른 세션이 쓴 안내입니다.';
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(res.stdout)).toMatchObject({ reasonCode: 'dailyrecord_drift', checked: ['lessonMemo'] });
    expect(s.writes).toEqual([]);
    expect(existsSync(join(base, 'store', 'edu-ops-dailyrecord', 'approvals', plan.planSha256 + '.json'))).toBe(false);
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: an uncertain save stops, exits 3 without retry, blocks the approval, and reconcile classifies it read-only', async () => {
    const base = tmp();
    const s = source({ failReadbackAfterWrite: true });
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ status: 'unverified', reasonCode: 'dailyrecord_save_unverified', automaticRetryAllowed: false });
    expect(s.writes).toEqual([plan.changes[0]!.field]);
    expect(out.data.fields.slice(1).every((f: { status: string }) => f.status === 'not_attempted')).toBe(true);
    const again = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(JSON.parse(again.stdout).reasonCode).toBe('approval_already_used');
    expect(s.writes.length).toBe(1);
    s.failReadbackAfterWrite = false;
    const rec = await runCli(['dailyrecord', 'reconcile', '--plan', path, '--store-dir', join(base, 'store')], overrides(base, s, ONE_SECTION));
    expect(rec.exitCode).toBe(EXIT_OK);
    const fields = JSON.parse(rec.stdout).data.fields as { field: string; outcome: string }[];
    expect(fields[0]).toEqual({ field: plan.changes[0]!.field, outcome: 'persisted' });
    expect(fields.slice(1).every((f) => f.outcome === 'not_persisted')).toBe(true);
    expect(s.writes.length).toBe(1);
  });
});

describe('edu_ops_dailyrecord_g3_r4_lesson_plan_names_g3', () => {
  test('edu_ops_dailyrecord_g3_r4_lesson_plan_names_g3: the lesson plan names G3 after G2 as a pointer, outside the G1/G2 hashes', () => {
    const plan = buildLessonPlan({ date: DATE, nowMs: NOW, studentKey: SK, previousLesson: null, todayRecords: [], prestudyWaiting: [], sections: [], since: '2031-02-24', dt: { status: 'searched', sem: 1, unit: 6, papers: [], notFound: [], reads: 0, readPaperNos: [] } as never, lmsCalls: 0 });
    expect(plan.gates.G3).toMatchObject({ kind: 'dailyrecord' });
    expect(plan.gates.G3!.draft).toBe('edu-ops dailyrecord draft ' + SK + ' --date ' + DATE + ' --teacher-notes <notes file> --out <draft file>');
  });
});

describe('edu_ops_dailyrecord_g3_host_stores', () => {
  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: the tests never open the host stores', () => {
    expect(hostStamp()).toBe(HOST_STAMP_AT_LOAD);
  });
});
