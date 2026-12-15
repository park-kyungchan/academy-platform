import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  parseGrandUnitTitle,
  legacyOpenAttempts,
  isTeacherScore,
  prestudyCheckedOn,
  resolveSectionLabel,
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
import { DAILYRECORD_RULES, compareFacts, parseTeacherNotes, textUnits, validateRecord, validateTextField } from '../src/dailyrecord-rules.ts';
import { resolveStructureBook } from '../src/dailyrecord-structure.ts';
import { shouldDelegateToWorker } from '../src/delegate.ts';
import { createHash } from 'node:crypto';
import { legacyExecutionKey, legacyLedgerGroup } from '../src/legacy-workflow-read.ts';

/** Test fixture writer for the retired legacy MCP DailyRecord workflow store format (exact SHA-256 key layout). */
class LegacyWorkflowFixtureStore {
  constructor(readonly root: string) {
    for (const d of ['', 'execution', 'outcome', 'reconciliation', 'ledger', 'locks']) {
      mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    }
  }
  #sha(t: string): string {
    return createHash('sha256').update(t, 'utf8').digest('hex');
  }
  addToLedger(group: string, key: string): void {
    const dir = join(this.root, 'ledger', this.#sha(group));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, this.#sha(key) + '.json'), JSON.stringify({ group, key }) + '\n', { mode: 0o600 });
  }
  publishOnce(kind: string, id: string, record: unknown): void {
    writeFileSync(join(this.root, kind, this.#sha(kind + '\n' + id) + '.json'), JSON.stringify({ kind, id, record }) + '\n', { mode: 0o600 });
  }
}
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

function readers(results: unknown[], log: string[] = [], records: ReturnType<typeof dr>[] = RECORDS, prestudy: unknown[] = []): DraftReaders {
  return {
    readAssessments: (async () => (log.push('assessments'), { data: { student: { studentKey: SK }, results }, cache: meta })) as unknown as DraftReaders['readAssessments'],
    readStudent: (async () => (log.push('student'), { data: { courses: COURSES }, cache: meta })) as unknown as DraftReaders['readStudent'],
    readDailyRecord: (async (_rt: ReaderRuntime, input: { dates?: string[]; forWrite?: boolean }) => {
      log.push('dailyrecord:' + (input.dates ?? []).length + ':' + (input.forWrite ? 'for-write' : 'cache'));
      for (const d of input.dates ?? []) log.push('date:' + d);
      return { data: { records: records.filter((r) => (input.dates ?? []).includes(r.lessonDate)) }, cache: meta };
    }) as unknown as DraftReaders['readDailyRecord'],
    readPrestudy: (async () => ({ data: { completed: prestudy }, cache: meta })) as unknown as DraftReaders['readPrestudy'],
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
  recordKey: string;
  /** Called on every journal state read (tests move the clock with it). */
  onRead: () => void;
  /** A write that is lost: the request fails (transport uncertain) and the value does not change. */
  loseWrites: boolean;
  /** After a write, the next row read names this record instead (another record with the same text). */
  switchRecordAfterWrite: string | null;
}
function source(over: Partial<Source> = {}): Source {
  return { fields: { progress: '', homework: '', lessonMemo: '', attendance: '', dailyTestAssessment: '-1', previousHomeworkAssessment: '-1' }, previousDate: PREV, previousKey: '12', writes: [], logins: 0, failReadbackAfterWrite: false, wrote: false, recordKey: '13', onRead: () => {}, loseWrites: false, switchRecordAfterWrite: null, ...over };
}
const TARGET = { studentName: NAME, date: DATE, groupId: '3', teacherKey: '99001', studentKey: SK, courseKey: '5', recordKey: '13', membershipKey: '8' };
function port(s: Source): JournalSourcePort {
  const tgt = () => ({ ...TARGET, recordKey: s.recordKey });
  const state = () => {
    s.onRead();
    if (s.failReadbackAfterWrite && s.wrote) throw new Error('synthetic_readback_unavailable');
    const { previousHomeworkAssessment, ...rest } = s.fields;
    return { target: tgt(), fields: s.previousKey ? { ...s.fields } : rest, previousRecordKey: s.previousKey, previousDate: s.previousDate, wireDigest: 'a'.repeat(64) };
  };
  const row = (date: string) => {
    if (date === DATE) return { ...tgt(), fields: { progress: s.fields.progress!, homework: s.fields.homework!, lessonMemo: s.fields.lessonMemo!, attendance: s.fields.attendance! } };
    return { ...tgt(), date, recordKey: s.previousKey!, fields: { progress: '', homework: '', lessonMemo: '', attendance: 'Y' } };
  };
  const p = {
    authenticate: async () => {
      s.logins++;
    },
    discoverDayRecordGroups: async () => ({ groups: [{ groupId: '3' }] }),
    execute: async (input: { date: string }) => {
      if (s.wrote && s.switchRecordAfterWrite) s.recordKey = s.switchRecordAfterWrite;
      return { dayRecords: [row(input.date)] };
    },
    journalState: async () => state(),
    applyJournalAction: async (action: any, admission: any) =>
      applyJournalHttpAction(action, {
        ...admission,
        read: async () => state(),
        write: async (a: { field: string; after: string }) => {
          s.writes.push(a.field);
          if (s.loseWrites) throw new Error('synthetic_transport_reset');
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

function overrides(base: string, s: Source, results: unknown[], now: number | (() => number) = NOW): CliRuntimeOverrides {
  const clock = typeof now === 'number' ? () => now : now;
  return { principal: PRINCIPAL, credential, now: clock, storeDir: join(base, 'store'), dailyrecord: { readers: readers(results), journal: opener(s), ledgerPath: null, reprintRoot: null, ledgerRoot: join(base, 'ledger'), legacyStore: null } };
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

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: a chapter assessment title in either LMS form ("6단원 <title>" or "6 <title> 대단원 총괄") composes the same line', () => {
    const books = COURSES.map((c) => resolveStructureBook(c.course_name)!);
    for (const title of ['[대단원총괄평가] [가우스] 6단원 다각형의 둘레와 넓이', '[대단원총괄평가] [가우스] 6 다각형의 둘레와 넓이 대단원 총괄']) {
      expect(parseGrandUnitTitle(title)).toMatchObject({ brand: '가우스', chapter: '6' });
      const comp = composeFromFacts({
        date: DATE,
        books,
        unresolvedCourses: [],
        attempts: [{ testingNo: '81020', title, takenDate: DATE, score: 40, itemCount: 25, wrongOrdinals: [3, 4] }],
        clinics: [],
        givenDt: [],
        prestudyChecked: [],
      });
      expect(comp.unmapped).toEqual([]);
      expect(comp.progress.map((l) => l.text)).toEqual(['- ' + G512 + ', 6단원 대단원총괄평가(교재 내) 40점']);
    }
    // A chapter number no student book has stays unmapped.
    expect(composeFromFacts({ date: DATE, books, unresolvedCourses: [], attempts: [{ testingNo: '81021', title: '[대단원총괄평가] [가우스] 9 없는 단원 대단원 총괄', takenDate: DATE, score: 40, itemCount: 25, wrongOrdinals: [] }], clinics: [], givenDt: [], prestudyChecked: [] }).unmapped[0]!.reason).toBe('chapter_book_unresolved');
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

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: no notes means no code change and no memo; [progress:only] keeps only the teacher lines', () => {
    const obs = { target: { recordKey: '13', courseKey: '5', membershipKey: '8' }, previous: { lessonDate: PREV, recordKey: '12' }, fields: { progress: '', homework: '', lessonMemo: '', attendance: '', dailyTestAssessment: '-1', previousHomeworkAssessment: '-1' }, wireDigest: 'a'.repeat(64), observedAt: '2031-03-10T09:00:00.000Z' };
    const facts = { date: DATE, books: COURSES.map((c) => resolveStructureBook(c.course_name)!), unresolvedCourses: [], attempts: [{ testingNo: '81010', title: '[필수예제] [가우스] 6-5 마름모와 사다리꼴의 넓이', takenDate: DATE, score: 80, itemCount: 4, wrongOrdinals: [] }], clinics: [], givenDt: [], prestudyChecked: [] };
    const base = { nowMs: NOW, date: DATE, studentKey: SK, observation: obs, previousLesson: findPreviousLesson(RECORDS, DATE), facts, lmsCalls: 0, unavailable: [], factsView: {} };
    const plain = buildDailyRecordDraft({ ...base, notes: null });
    expect(plain.changes.map((c) => c.field)).toEqual(['progress']);
    const replaced = buildDailyRecordDraft({ ...base, notes: parseTeacherNotes('[progress:only]\n- 하브루타 완료\n') });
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
    expect(existsSync(join(base, 'ledger', 'approvals', plan.planSha256 + '.json'))).toBe(false);
    expect(readdirSync(join(base, 'ledger', 'attempts'))).toEqual([]);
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


describe('edu_ops_dailyrecord_g3_review_r1_repairs', () => {
  const draftBase = (fields: Record<string, string>, notes: string | null) => {
    const obs = { target: { recordKey: '13', courseKey: '5', membershipKey: '8' }, previous: { lessonDate: PREV, recordKey: '12' }, fields: { progress: '', homework: '', lessonMemo: '', attendance: '', dailyTestAssessment: '-1', previousHomeworkAssessment: '-1', ...fields }, wireDigest: 'a'.repeat(64), observedAt: '2031-03-10T09:00:00.000Z' };
    const facts = { date: DATE, books: COURSES.map((c) => resolveStructureBook(c.course_name)!), unresolvedCourses: [], attempts: [], clinics: [], givenDt: [], prestudyChecked: [] };
    return buildDailyRecordDraft({ nowMs: NOW, date: DATE, studentKey: SK, observation: obs as never, previousLesson: findPreviousLesson(RECORDS, DATE), facts, notes: notes === null ? null : parseTeacherNotes(notes), lmsCalls: 0, unavailable: [], factsView: {} });
  };

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: an edited expiresAt breaks the sha; an approval that expires during the save writes nothing', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    // expiresAt is hashed: moving it later no longer matches the approved sha.
    const later = { ...plan, expiresAt: '2031-03-11T00:00:00.000Z' };
    const lpath = join(base, 'later.json');
    writeFileSync(lpath, JSON.stringify(later));
    const l = await runCli(['dailyrecord', 'apply', '--plan', lpath, '--approve', plan.planSha256], overrides(base, s, ONE_SECTION));
    expect(JSON.parse(l.stdout).reasonCode).toBe('approval_plan_mismatch');
    // The clock passes expiresAt between the fresh re-read and the first field's approval: no write, refused approval_expired.
    const clock = { t: NOW };
    s.onRead = () => {
      clock.t = NOW + 16 * 60_000;
    };
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, ONE_SECTION, () => clock.t));
    expect(res.exitCode).toBe(EXIT_REFUSED);
    const out = JSON.parse(res.stdout);
    expect(out.reasonCode).toBe('approval_expired');
    expect(out.data.lmsWrites).toBe(0);
    expect(out.data.fields[0]).toMatchObject({ status: 'approval_expired', transport: 'not_invoked' });
    expect(s.writes).toEqual([]);
    expect(readdirSync(join(base, 'ledger', 'attempts'))).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: an open attempt of a field refuses every plan of that field under any sha and any --store-dir until reconcile settles it', async () => {
    const base = tmp();
    const s = source({ failReadbackAfterWrite: true });
    const first = await draftFile(base, s, ONE_SECTION);
    const res = await runCli(['dailyrecord', 'apply', '--plan', first.path, '--approve', first.plan.planSha256, '--store-dir', join(base, 'store-a')], overrides(base, s, ONE_SECTION));
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const written = first.plan.changes[0]!.field;
    expect(s.writes).toEqual([written]);
    // A new draft (new sha) of the same student, date and fields, applied with another --store-dir: refused before any LMS request.
    s.failReadbackAfterWrite = false;
    s.wrote = false;
    const second = await draftFile(base, s, ONE_SECTION, NOTES + '[progress:replace]\n- 하브루타 완료\n');
    expect(second.plan.changes.map((c) => c.field)).toContain(written);
    expect(second.plan.planSha256).not.toBe(first.plan.planSha256);
    const logins = s.logins;
    const blocked = await runCli(['dailyrecord', 'apply', '--plan', second.path, '--approve', second.plan.planSha256, '--store-dir', join(base, 'store-b')], overrides(base, s, ONE_SECTION));
    expect(blocked.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ reasonCode: 'dailyrecord_attempt_unsettled', checked: [written] });
    expect(s.logins).toBe(logins);
    expect(s.writes).toEqual([written]);
    // Reconcile (read-only) settles the open attempt; the new plan's apply then runs.
    const rec = await runCli(['dailyrecord', 'reconcile', '--plan', first.path], overrides(base, s, ONE_SECTION));
    expect(JSON.parse(rec.stdout).data.fields[0]).toEqual({ field: written, outcome: 'persisted' });
    const ok = await runCli(['dailyrecord', 'apply', '--plan', second.path, '--approve', second.plan.planSha256, '--store-dir', join(base, 'store-b')], overrides(base, s, ONE_SECTION));
    expect(ok.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(ok.stdout).data.status).toBe('saved');
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: pairing matches only on date and record; every date between an older LMS pairing and the window is read', async () => {
    expect(comparePairing({ lessonDate: PREV, recordKey: '12' }, { date: PREV, recordKey: null, attendance: 'Y', homework: '', progress: '', lessonMemo: '' }).status).toBe('mismatch');
    expect(comparePairing({ lessonDate: PREV, recordKey: '12' }, { date: PREV, recordKey: '19', attendance: 'Y', homework: '', progress: '', lessonMemo: '' }).status).toBe('mismatch');
    // The LMS pairs 2031-02-10; the window (02-25..03-10) has no lesson; a lesson on 2031-02-20 lies between them.
    const older = [dr('2031-02-10', '5', { attendance: 'Y', progress: '- 진도', homework: '- 숙제', lessonMemo: '' }), dr('2031-02-20', '6', { attendance: 'Y', progress: '- 진도', homework: '- 숙제', lessonMemo: '' }), dr(DATE, '13', { attendance: '', progress: '', homework: '', lessonMemo: '' })];
    const run = async (records: ReturnType<typeof dr>[]) => {
      const base = tmp();
      const log: string[] = [];
      const s = source({ previousDate: '2031-02-10', previousKey: '5' });
      return { log, plan: await runDailyRecordDraft(runtime(join(base, 'store')), { studentKey: SK, date: DATE, notesText: NOTES }, { readers: readers(ONE_SECTION, log, records), journal: opener(s), ledgerPath: null, reprintRoot: null, lessonApprovalsDir: null }) };
    };
    const between = await run(older);
    for (const d of ['2031-02-10', '2031-02-15', '2031-02-20', '2031-02-24']) expect(between.log).toContain('date:' + d);
    expect(between.plan.previousLesson?.date).toBe('2031-02-20');
    expect(between.plan.pairing.status).toBe('mismatch');
    expect(between.plan.changes.some((c) => c.field === 'previousHomeworkAssessment')).toBe(false);
    const only = await run(older.filter((r) => r.lessonDate !== '2031-02-20'));
    expect(only.plan.pairing.status).toBe('match');
    expect(only.plan.changes.find((c) => c.field === 'previousHomeworkAssessment')).toMatchObject({ effectRecordKey: '5' });
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: reconcile leaves a field unsettled when the record or the effect record changed', async () => {
    const base = tmp();
    const s = source({ failReadbackAfterWrite: true });
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, ONE_SECTION));
    s.failReadbackAfterWrite = false;
    s.previousKey = '14';
    const effect = JSON.parse((await runCli(['dailyrecord', 'reconcile', '--plan', path], overrides(base, s, ONE_SECTION))).stdout).data;
    expect(effect.fields.find((f: { field: string }) => f.field === 'previousHomeworkAssessment')).toMatchObject({ field: 'previousHomeworkAssessment', outcome: 'unsettled', reason: 'effect_record_changed' });
    s.recordKey = '20';
    const drift = JSON.parse((await runCli(['dailyrecord', 'reconcile', '--plan', path], overrides(base, s, ONE_SECTION))).stdout).data;
    expect(drift.recordDrift).toBe(true);
    // A field the first reconcile already settled on record 13 stays settled; every other field is unsettled on the drifted row.
    expect(drift.fields.filter((f: { outcome: string }) => f.outcome !== 'settled_before').every((f: { outcome: string; reason: string }) => f.outcome === 'unsettled' && f.reason === 'record_drift')).toBe(true);
    expect(drift.fields.filter((f: { outcome: string }) => f.outcome === 'unsettled').length).toBeGreaterThan(0);
    expect(drift.nextAction).not.toContain('edu-academy-memory');
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: teacher lines stay byte for byte; stored text is replaced only on [<field>:replace]', () => {
    const notes = parseTeacherNotes('[lessonMemo]\n- 새 안내입니다.  \n');
    expect(notes.text.lessonMemo).toEqual(['- 새 안내입니다.  ']);
    const kept = draftBase({ lessonMemo: '- 기존 안내입니다.' }, '[lessonMemo]\n- 새 안내입니다.\n');
    expect(kept.changes.some((c) => c.field === 'lessonMemo')).toBe(false);
    expect(kept.refusals).toContainEqual(expect.objectContaining({ field: 'lessonMemo', reasonCode: 'existing_text_needs_replace' }));
    const replaced = draftBase({ lessonMemo: '- 기존 안내입니다.' }, '[lessonMemo:replace]\n- 새 안내입니다.\n');
    expect(replaced.changes).toContainEqual(expect.objectContaining({ field: 'lessonMemo', before: '- 기존 안내입니다.', after: '- 새 안내입니다.' }));
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: a unit needs its catalog title; prestudy is checked only from a scored completed row', () => {
    const books = COURSES.map((c) => resolveStructureBook(c.course_name)!);
    expect(resolveSectionLabel(books, '가우스', '6-5', '마름모와 사다리꼴의 넓이')?.label).toBe(U65);
    expect(resolveSectionLabel(books, '가우스', '6-5', '전혀 다른 단원')).toBeNull();
    expect(resolveSectionLabel(books, '가우스', '6-5', '')).toBeNull();
    const row = (o: Record<string, unknown>) => ({ sunitName: '6-5 마름모', updateDatetime: DATE + ' 18:00', ...o });
    expect(prestudyCheckedOn([row({ status: 'waiting', score: '90' })], DATE)).toEqual([]);
    expect(prestudyCheckedOn([row({})], DATE)).toEqual([]);
    expect(prestudyCheckedOn([row({ score: '90' })], DATE)).toEqual([{ unit: '6-5 마름모' }]);
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: a unit label or book name outside the catalog is refused; dates keep their year', () => {
    const rules = (t: string) => validateTextField('progress', t).map((x) => x.rule);
    expect(rules('- ' + G512 + ', 대단원6.다각형의 둘레와 넓이 > 소단원9.없는 단원 필수예제 풀이 완료')).toContain('unit_label_unknown');
    expect(rules('- ' + G512 + ', ' + U65.replace('가우스', '') + ' 필수예제 풀이 완료')).toEqual([]);
    expect(rules('- 가우스 초등학교 9학년 1학기(시리즈 2), 대단원1.어떤 단원 풀이 완료')).toContain('book_display_unknown');
    // a label of another book of the same brand is not this book's
    expect(rules('- ' + G512 + ', 대단원2.약수와 배수 > 약수와 배수 (2) 실력올리기 풀이 완료')).toContain('unit_label_unknown');
    const changed = compareFacts('- 2031-03-10까지', '- 2032-03-10까지', true).map((x) => x.rule);
    expect(changed).toEqual(['fact_dropped', 'fact_added']);
    expect(compareFacts('- 3월 10일에 보강합니다.', '- 화요일(2031-03-10)에 보강합니다.', true)).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: check errors name rule, field, line and offsets, never the input text', async () => {
    const base = tmp();
    const p = join(base, 'memo.txt');
    const secret = '- 합성학생 어머님께 0101234 채점 결과를 안내합니다';
    writeFileSync(p, secret + '\n');
    const res = await runCli(['dailyrecord', 'check', '--file', p, '--field', 'lessonMemo']);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(res.stdout).not.toContain('합성학생');
    expect(res.stdout).not.toContain('채점 결과');
    const v = JSON.parse(res.stdout).data.violations.find((x: { rule: string }) => x.rule === 'banned_word');
    expect(v).toMatchObject({ rule: 'banned_word', field: 'lessonMemo', line: 1, start: secret.indexOf('채점'), end: secret.indexOf('채점') + 2 });
    expect(Object.keys(v).sort()).toEqual(['end', 'field', 'line', 'rule', 'ruleId', 'severity', 'start']);
    const facts = validateRecord({ fields: { lessonMemo: '- 안내합니다.' }, notes: parseTeacherNotes('[lessonMemo]\n- 010-1234-5678로 연락 주시기 바랍니다.\n') }).violations;
    expect(JSON.stringify(facts)).not.toContain('5678');
    expect(facts).toContainEqual(expect.objectContaining({ rule: 'fact_dropped', kind: 'phone' }));
    expect(facts).toContainEqual(expect.objectContaining({ rule: 'teacher_text_missing', noteLine: 1 }));
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: each remaining rule code has its own expectation', () => {
    const rules = (f: 'progress' | 'homework' | 'lessonMemo', t: string) => validateTextField(f, t).map((x) => x.rule);
    expect(rules('progress', '- 필수예제 풀이 완료\r\n- 유형다지기 풀이 완료')).toContain('carriage_return');
    expect(rules('progress', "'''")).toContain('fence_or_table');
    expect(rules('progress', '| 진도 | 완료 |')).toContain('fence_or_table');
    expect(rules('progress', '  - 필수예제 풀이 완료')).toContain('indented_or_numbered_line');
    expect(rules('progress', '1. 필수예제 풀이 완료')).toContain('indented_or_numbered_line');
    expect(validateRecord({ fields: { lessonMemo: '- 안내합니다.' }, original: { lessonMemo: '' } }).violations.map((x) => x.rule)).toContain('empty_field_changed');
    expect(rules('progress', '- 7. 일차방정식의 풀이 완료')).toContain('list_number_period');
    expect(rules('progress', '- 초5-2 가우스 교재 풀이 완료')).toContain('book_name_form');
    expect(rules('progress', '- 필수예제를 풀었음')).toContain('progress_line_end');
    expect(rules('progress', '- "필수예제" 풀이 완료')).toContain('quoted_text');
    expect(rules('progress', '- 필수예제 필수예제 풀이 완료')).toContain('repeated_word');
    for (const ok of ['- 필수예제 풀이 완료', '- 하브루타 완료']) expect(rules('progress', ok)).toEqual([]);
  });
});

describe('edu_ops_dailyrecord_g3_review_r2_repairs', () => {
  const CODES_ONLY = '[codes]\npreviousHomeworkAssessment = 4\n';

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: an open attempt blocks by record field across lesson dates, in G3 and in the legacy MCP store', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const prev = plan.changes.find((c) => c.field === 'previousHomeworkAssessment')!;
    expect(prev.effectRecordKey).toBe('12');
    // A G3 attempt on record 12's homework grade, opened through another lesson date.
    mkdirSync(join(base, 'ledger', 'attempts'), { recursive: true });
    writeFileSync(join(base, 'ledger', 'attempts', SK + '-previousHomeworkAssessment-12.json'), JSON.stringify({ schema: 'edu-ops.dailyrecord-attempt/2', studentKey: SK, field: 'previousHomeworkAssessment', effectRecordKey: '12', lessonDate: '2031-03-09', status: 'open' }));
    const g3 = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, ONE_SECTION));
    expect(JSON.parse(g3.stdout)).toMatchObject({ reasonCode: 'dailyrecord_attempt_unsettled', checked: ['previousHomeworkAssessment'] });
    rmSync(join(base, 'ledger'), { recursive: true });
    // A legacy MCP dispatch on record 13's progress (another lesson date, no outcome recorded): unresolvedOnField blocks G3 too.
    const legacy = join(base, 'legacy-store');
    const store = new LegacyWorkflowFixtureStore(legacy);
    const scope = { sourceNamespace: 'academy.lms.dayrecord', teacherId: PRINCIPAL.teacherKey, studentId: SK, lessonDate: '2031-03-03' };
    const key = legacyExecutionKey('synthetic-request', scope, 'progress', '13', '', '- 다른 문안');
    store.addToLedger(legacyLedgerGroup(scope), key);
    store.publishOnce('execution', key, { requestRef: 'synthetic-request', scope, field: 'progress', attribution: {}, reviewDigest: 'r', attemptId: 'a', effectRecordKey: '13', beforeSha256: 'b', afterSha256: 'c', actionDigest: 'd', recordedAt: '2031-03-03T00:00:00Z' });
    const o = overrides(base, s, ONE_SECTION);
    o.dailyrecord!.legacyStore = legacy;
    const lg = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], o);
    expect(JSON.parse(lg.stdout)).toMatchObject({ reasonCode: 'dailyrecord_attempt_unsettled', checked: ['progress'] });
    expect(s.writes).toEqual([]);
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: after an uncertain transport the old value keeps the attempt open; only the teacher resolution with the printed sha settles it', async () => {
    const base = tmp();
    const s = source({ loseWrites: true });
    const { path, plan } = await draftFile(base, s, [], CODES_ONLY);
    expect(plan.changes.map((c) => c.field)).toEqual(['previousHomeworkAssessment']);
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, []));
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(s.fields.previousHomeworkAssessment).toBe('-1');
    s.loseWrites = false;
    const rec = JSON.parse((await runCli(['dailyrecord', 'reconcile', '--plan', path], overrides(base, s, []))).stdout).data;
    const f = rec.fields[0];
    expect(f).toMatchObject({ field: 'previousHomeworkAssessment', outcome: 'unsettled', reason: 'uncertain_transport_value_not_new' });
    // Still open: a new plan of the same record field is refused.
    const second = await draftFile(base, s, [], '[codes]\npreviousHomeworkAssessment = 5\n');
    expect(JSON.parse((await runCli(['dailyrecord', 'apply', '--plan', second.path, '--approve', second.plan.planSha256], overrides(base, s, []))).stdout).reasonCode).toBe('dailyrecord_attempt_unsettled');
    // The teacher's resolution needs the printed sha; a wrong one changes nothing.
    const resolve = (sha: string) => runCli(['dailyrecord', 'reconcile', '--plan', path, '--resolve', 'previousHomeworkAssessment', '--teacher-confirmed', 'not_persisted', '--approve', sha], overrides(base, s, []));
    expect(JSON.parse((await resolve('e'.repeat(64))).stdout).reasonCode).toBe('resolution_approval_mismatch');
    const logins = s.logins;
    const ok = JSON.parse((await resolve(f.resolutionSha256)).stdout).data;
    expect(ok).toMatchObject({ status: 'resolved', outcome: 'teacher_confirmed_not_persisted', basis: 'teacher_resolution', lmsWrites: 0 });
    expect(s.logins).toBe(logins);
    const again = await runCli(['dailyrecord', 'apply', '--plan', second.path, '--approve', second.plan.planSha256], overrides(base, s, []));
    expect(JSON.parse(again.stdout).data).toMatchObject({ status: 'saved' });
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: when the pairing moved reconcile reads only the lesson row and leaves the field unsettled; a teacher resolution settles what no read can', async () => {
    const base = tmp();
    const s = source({ failReadbackAfterWrite: true });
    const { path, plan } = await draftFile(base, s, [], CODES_ONLY);
    await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, []));
    s.failReadbackAfterWrite = false;
    s.previousKey = '14';
    const reads: string[] = [];
    s.onRead = () => reads.push('read');
    const rec = JSON.parse((await runCli(['dailyrecord', 'reconcile', '--plan', path], overrides(base, s, []))).stdout).data;
    // One row is read (the lesson's); it no longer pairs the homework grade with record 12, and no other row could show it.
    expect(reads.length).toBe(1);
    expect(rec.fields[0]).toMatchObject({ outcome: 'unsettled', reason: 'effect_record_changed' });
    expect(rec.nextAction).toContain('--teacher-confirmed');
    const ok = JSON.parse((await runCli(['dailyrecord', 'reconcile', '--plan', path, '--resolve', 'previousHomeworkAssessment', '--teacher-confirmed', 'persisted', '--approve', rec.fields[0].resolutionSha256], overrides(base, s, []))).stdout).data;
    expect(ok.outcome).toBe('teacher_confirmed_persisted');
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: a final readback of another record is no save: unverified, no G4', async () => {
    const base = tmp();
    const s = source({ switchRecordAfterWrite: '99' });
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], overrides(base, s, ONE_SECTION));
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    const out = JSON.parse(res.stdout);
    expect(out.data).toMatchObject({ status: 'unverified', reasonCode: 'dailyrecord_readback_record_mismatch', readback: { sameRecord: false } });
    expect(out.data.next).toBeUndefined();
    expect(out.data.fields.every((f: { readback: string }) => f.readback === 'record_mismatch')).toBe(true);
    expect(readdirSync(join(base, 'ledger', 'attempts')).length).toBe(plan.changes.length);
  });

  test('edu_ops_dailyrecord_g3_r1_draft_composes_from_server_facts: prestudy placeholders are not teacher scores', () => {
    for (const p of ['미입력', '-', '', '  ', 'null', 'N/A', '미채점']) expect(isTeacherScore(p)).toBe(false);
    for (const g of ['90', '0', 85, 'A+', 'B', '상', '95점']) expect(isTeacherScore(g)).toBe(true);
    const row = (o: Record<string, unknown>) => ({ sunitName: '6-5 마름모', updateDatetime: DATE + ' 18:00', ...o });
    expect(prestudyCheckedOn([row({ score: '미입력' }), row({ score: '-' }), row({ score: 0, status: 'waiting' })], DATE)).toEqual([]);
    expect(prestudyCheckedOn([row({ score: '80' })], DATE)).toEqual([{ unit: '6-5 마름모' }]);
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: book names without (시리즈 N) are checked from the catalog list too', () => {
    const b = resolveStructureBook('가우스 2-1')!;
    const display = b.bookDisplay!.text!;
    expect(display).not.toContain('시리즈');
    const real = b.units.find((u) => u.recordLabel?.text)!.recordLabel!.text!;
    expect(validateTextField('progress', '- ' + display + ', ' + real + ' 필수예제 풀이 완료')).toEqual([]);
    expect(validateTextField('progress', '- ' + display + ', 대단원9.없는 단원 필수예제 풀이 완료').map((x) => x.rule)).toContain('unit_label_unknown');
    expect(validateTextField('progress', '- 가우스 초등학교 2학년 3학기, 대단원1.없는 단원 풀이 완료').map((x) => x.rule)).toContain('book_display_unknown');
  });

  test('edu_ops_dailyrecord_g3_r2_check_validators: check never echoes draft input: unknown field names give the rule code only', async () => {
    const base = tmp();
    const s = source();
    const { plan } = await draftFile(base, s, ONE_SECTION);
    const MARK = 'SYNTHETIC_MARK_합성표지';
    const bad = { ...plan, changes: [...plan.changes, { field: MARK, before: '', after: MARK, effectRecordKey: '13', source: 'teacher_notes' }] };
    bad.changes[0] = { ...bad.changes[0]!, after: '- ' + MARK + ' 채점 완료' };
    const p = join(base, 'bad-draft.json');
    writeFileSync(p, JSON.stringify(bad));
    const res = await runCli(['dailyrecord', 'check', '--file', p]);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(res.stdout).not.toContain('SYNTHETIC_MARK');
    expect(res.stdout).not.toContain('합성표지');
    const data = JSON.parse(res.stdout).data;
    expect(data.violations).toContainEqual(expect.objectContaining({ rule: 'field_unknown', field: 'unknown' }));
    expect(data.input.fields.every((f: string) => ['progress', 'homework', 'lessonMemo', 'attendance', 'dailyTestAssessment', 'previousHomeworkAssessment'].includes(f))).toBe(true);
    const fj = join(base, 'fields.json');
    writeFileSync(fj, JSON.stringify({ [MARK]: MARK, progress: '- 필수예제 풀이 완료' }));
    const r2 = await runCli(['dailyrecord', 'check', '--file', fj]);
    expect(r2.stdout).not.toContain('SYNTHETIC_MARK');
    expect(JSON.parse(r2.stdout).checked).toEqual(['field_unknown']);
    const missing = await runCli(['dailyrecord', 'check', '--file', join(base, MARK + '.txt')]);
    expect(missing.stdout).not.toContain('SYNTHETIC_MARK');
  });
});

describe('edu_ops_dailyrecord_g3_review_r3_repairs', () => {
  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: the legacy store is read without creating anything, and an unreadable store refuses legacy_ledger_unreadable', () => {
    const base = tmp();
    const t = [{ field: 'progress', effectRecordKey: '13' }];
    expect(legacyOpenAttempts(join(base, 'absent'), PRINCIPAL.teacherKey, SK, DATE, t)).toEqual([]);
    expect(existsSync(join(base, 'absent'))).toBe(false);
    const empty = join(base, 'empty-store');
    mkdirSync(empty);
    expect(legacyOpenAttempts(empty, PRINCIPAL.teacherKey, SK, DATE, t)).toEqual([]);
    expect(readdirSync(empty)).toEqual([]);
    // A legacy store with an unresolved dispatch: found, and still nothing is created in it.
    const legacy = join(base, 'legacy');
    const store = new LegacyWorkflowFixtureStore(legacy);
    const scope = { sourceNamespace: 'academy.lms.dayrecord', teacherId: PRINCIPAL.teacherKey, studentId: SK, lessonDate: '2031-03-03' };
    const key = legacyExecutionKey('synthetic-request', scope, 'progress', '13', '', '- 다른 문안');
    store.addToLedger(legacyLedgerGroup(scope), key);
    store.publishOnce('execution', key, { requestRef: 'synthetic-request', scope, field: 'progress', attribution: {}, reviewDigest: 'r', attemptId: 'a', effectRecordKey: '13', beforeSha256: 'b', afterSha256: 'c', actionDigest: 'd', recordedAt: '2031-03-03T00:00:00Z' });
    rmSync(join(legacy, 'locks'), { recursive: true });
    const listing = () => readdirSync(legacy).sort().join(',');
    const was = listing();
    expect(legacyOpenAttempts(legacy, PRINCIPAL.teacherKey, SK, DATE, t)).toEqual(['progress']);
    expect(listing()).toBe(was);
    // A store that cannot be read (here: its root is a file, ENOTDIR; EACCES takes the same path) fails closed with its own code.
    const notDir = join(base, 'not-a-dir');
    writeFileSync(notDir, 'x');
    let code = '';
    try {
      legacyOpenAttempts(notDir, PRINCIPAL.teacherKey, SK, DATE, t);
    } catch (error) {
      code = (error as { reasonCode?: string }).reasonCode ?? '';
    }
    expect(code).toBe('legacy_ledger_unreadable');
    // A malformed ledger entry is not "no dispatch" either.
    const bad = join(base, 'bad');
    const badStore = new LegacyWorkflowFixtureStore(bad);
    badStore.addToLedger(legacyLedgerGroup(scope), key);
    const entryDir = join(bad, 'ledger', readdirSync(join(bad, 'ledger'))[0]!);
    writeFileSync(join(entryDir, readdirSync(entryDir)[0]!), '{not json');
    expect(() => legacyOpenAttempts(bad, PRINCIPAL.teacherKey, SK, DATE, t)).toThrow('legacy_ledger_unreadable');
  });

  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: apply refuses legacy_ledger_unreadable before any LMS request', async () => {
    const base = tmp();
    const s = source();
    const { path, plan } = await draftFile(base, s, ONE_SECTION);
    const notDir = join(base, 'legacy-file');
    writeFileSync(notDir, 'x');
    const o = overrides(base, s, ONE_SECTION);
    o.dailyrecord!.legacyStore = notDir;
    const logins = s.logins;
    const res = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], o);
    expect(res.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(res.stdout)).toMatchObject({ reasonCode: 'legacy_ledger_unreadable', causeClass: 'permission_block' });
    expect(s.logins).toBe(logins);
    expect(s.writes).toEqual([]);
    // The refusal dispatched nothing, so it releases the approval: once the store is readable the same approval applies.
    expect(existsSync(join(base, 'ledger', 'approvals', plan.planSha256 + '.json'))).toBe(false);
    o.dailyrecord!.legacyStore = null;
    const again = await runCli(['dailyrecord', 'apply', '--plan', path, '--approve', plan.planSha256], o);
    expect(JSON.parse(again.stdout).reasonCode).not.toBe('approval_already_used');
    expect(s.writes.length).toBeGreaterThan(0);
  });
});

describe('edu_ops_dailyrecord_g3_host_stores', () => {
  test('edu_ops_dailyrecord_g3_r3_apply_single_use_save_readback: the tests never open the host stores', () => {
    expect(hostStamp()).toBe(HOST_STAMP_AT_LOAD);
  });
});
