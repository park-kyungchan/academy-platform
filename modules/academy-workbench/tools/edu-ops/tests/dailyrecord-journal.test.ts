import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyOpenAttempts } from '../src/dailyrecord-g3.ts';
import { DailyRecordJournalBackend, type JournalAction, type JournalRow, type JournalSourcePort } from '../src/dailyrecord-journal.ts';
import { legacyExecutionKey, legacyLedgerGroup } from '../src/legacy-workflow-read.ts';

// The DailyRecord journal backend that G3 saves through (ported from the retired academy-mcp NativeDailyRecordBackend), and the
// legacy workflow store it must keep honouring, pinned by bytes written by the retired code (PR #313 review N10-N12).
// Synthetic values only.
const P = { teacherId: '99001', teacherLabel: 'Synthetic Teacher' };
const DATE = '2031-03-10';
const SCOPE = { sourceNamespace: 'academy.lms.dayrecord' as const, teacherId: '99001', studentId: '77001', lessonDate: DATE };
const SUBJECT = { displayName: 'Synthetic Student' };
const WIRE = 'a'.repeat(64);
const row = (over: Partial<JournalRow> = {}): JournalRow => ({
  studentName: 'Synthetic Student', date: DATE, groupId: 'g1', teacherKey: '99001', studentKey: '77001',
  courseKey: 'c1', recordKey: 'r9', membershipKey: 'm1', fields: {}, ...over,
});
const prev = row({ date: '2031-03-05', recordKey: 'r8' });

function port(opts: { authFail?: boolean; current?: JournalRow; previous?: JournalRow | null; wire?: string; fields?: Record<string, string>; previousKey?: string | null; apply?: (a: JournalAction) => Promise<{ status: 'persisted' | 'not_persisted'; transport: 'returned' | 'uncertain' | 'not_invoked' }> } = {}) {
  const applied: JournalAction[] = [];
  const current = opts.current ?? row();
  const previousKey = opts.previousKey === undefined ? 'r8' : opts.previousKey;
  const p: JournalSourcePort = {
    async authenticate() {
      if (opts.authFail) throw new Error('login_page_changed_raw_code');
    },
    async discoverDayRecordGroups() {
      return { groups: [{ groupId: 'g1' }] };
    },
    async execute(input) {
      const date = (input as { date: string }).date;
      if (date === DATE) return { dayRecords: [current] };
      return { dayRecords: opts.previous === null ? [] : [opts.previous ?? prev] };
    },
    async journalState(target) {
      return {
        target,
        fields: opts.fields ?? { progress: 'old progress', homework: '', previousHomeworkAssessment: '0' },
        previousRecordKey: previousKey,
        previousDate: previousKey === null ? null : '2031-03-05',
        wireDigest: opts.wire ?? WIRE,
      };
    },
    async applyJournalAction(action) {
      applied.push(action);
      return opts.apply ? opts.apply(action) : { status: 'persisted', transport: 'returned' };
    },
    close() {},
  };
  return { backend: new DailyRecordJournalBackend(p, P, () => ({ username: 'fictional', password: 'fictional' })), applied };
}
const approval = { consumeApproval: async () => ({ status: 'verified' as const, actionDigest: 'd' }) };

describe('DailyRecordJournalBackend read', () => {
  test('reads the record and its previous record', async () => {
    const out = await port().backend.readDailyRecord(SCOPE, SUBJECT);
    expect(out.target).toEqual({ recordId: 'r9', courseId: 'c1', membershipId: 'm1' });
    expect(out.previousTarget).toEqual({ lessonDate: '2031-03-05', recordId: 'r8' });
    expect(out.fields.progress).toBe('old progress');
  });
  test('a failed login names source_authentication_failed, never the raw client code', async () => {
    await expect(port({ authFail: true }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('source_authentication_failed');
  });
  test('refuses a foreign scope, an identity conflict and a previous-record conflict', async () => {
    await expect(port().backend.readDailyRecord({ ...SCOPE, teacherId: '99002' }, SUBJECT)).rejects.toThrow('native_dailyrecord_scope_refused');
    await expect(port({ current: row({ studentKey: '77002' }) }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('native_dailyrecord_identity_conflict');
    await expect(port({ previous: row({ date: '2031-03-05', recordKey: 'r7' }) }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('native_dailyrecord_previous_conflict');
  });
  test('refuses a read whose wire digest, identifiers or values are malformed', async () => {
    await expect(port({ wire: 'not-a-digest' }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('native_dailyrecord_read_invalid');
    await expect(port({ current: row({ recordKey: 'r\u00019' }) }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('native_dailyrecord_read_invalid');
    await expect(port({ fields: { progress: 'x'.repeat(8193) } }).backend.readDailyRecord(SCOPE, SUBJECT)).rejects.toThrow('native_dailyrecord_read_invalid');
  });
});

describe('DailyRecordJournalBackend save', () => {
  test('a stale before stops every field before any action', async () => {
    const t = port();
    const out = await t.backend.saveDailyRecord(SCOPE, [{ field: 'progress', value: 'new', before: 'something else', wireDigest: WIRE }], approval, SUBJECT);
    expect(out).toEqual([{ field: 'progress', status: 'before_drift', dispatched: false, transport: 'not_invoked' }]);
    expect(t.applied.length).toBe(0);
  });
  test('a thrown action is unresolved and stops the later fields', async () => {
    const t = port({ apply: async () => { throw new Error('socket closed'); } });
    const out = await t.backend.saveDailyRecord(SCOPE, [
      { field: 'progress', value: 'new', before: 'old progress', wireDigest: WIRE },
      { field: 'homework', value: 'hw', before: '', wireDigest: WIRE },
    ], approval, SUBJECT);
    expect(out.map((f) => [f.field, f.status, f.dispatched])).toEqual([['progress', 'unresolved', true], ['homework', 'not_attempted', false]]);
    expect(t.applied.length).toBe(1);
  });
  test('previousHomeworkAssessment lands on the previous record, and refuses when there is none', async () => {
    const t = port();
    await t.backend.saveDailyRecord(SCOPE, [{ field: 'previousHomeworkAssessment', value: '4', before: '0', wireDigest: WIRE }], approval, SUBJECT);
    expect(t.applied[0]!.effectRecordKey).toBe('r8');
    const none = port({ previousKey: null, fields: { progress: 'old progress' } });
    await expect(none.backend.saveDailyRecord(SCOPE, [{ field: 'previousHomeworkAssessment', value: '4', before: '0', wireDigest: WIRE }], approval, SUBJECT)).rejects.toThrow('dailyrecord_previous_record_absent');
    expect(none.applied.length).toBe(0);
  });
  test('refuses an identity conflict before any action', async () => {
    const t = port({ current: row({ teacherKey: '99003' }) });
    await expect(t.backend.saveDailyRecord(SCOPE, [{ field: 'progress', value: 'n', before: 'old progress', wireDigest: WIRE }], approval, SUBJECT)).rejects.toThrow('native_dailyrecord_identity_conflict');
    expect(t.applied.length).toBe(0);
  });
});

describe('legacy workflow store, pinned by bytes of the retired writer', () => {
  // File names and keys below were computed with the retired academy-mcp dailyrecord-workflow.ts algorithm (its own
  // canonicalJson and sha256 layout, academy-platform 69b783f1); they are literals so a drift in the new reader fails here.
  const LOCK = "{\"sourceNamespace\":\"academy.lms.dayrecord\",\"studentId\":\"77001\",\"teacherId\":\"99001\"}";
  const KEY = "{\"afterSha256\":\"e805724f049cb9981cb092f7d537f7252f134081ba7af4db1736e60f6dd829cd\",\"beforeSha256\":\"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\",\"effectRecordKey\":\"55001\",\"field\":\"homework\",\"requestRef\":\"rq-golden\",\"student\":\"{\\\"sourceNamespace\\\":\\\"academy.lms.dayrecord\\\",\\\"studentId\\\":\\\"77001\\\",\\\"teacherId\\\":\\\"99001\\\"}\"}";
  const LEDGER_DIR = '4fc097ce508d54a164017021ff8dc1b74f6cc380bc474c8884d24492ab558d6d';
  const LEDGER_FILE = '9a0166abaf4145c912081d31a6b810e67b4c827c5810d1cfa8687b90da704dc9';
  const EXEC_FILE = 'b6e9ee7661488da0809d39e151a149d8faa1c6e63466fb239dee7d5c524c7402';
  const write = (root: string, withOutcome: boolean) => {
    mkdirSync(join(root, 'ledger', LEDGER_DIR), { recursive: true });
    mkdirSync(join(root, 'execution'), { recursive: true });
    mkdirSync(join(root, 'outcome'), { recursive: true });
    writeFileSync(join(root, 'ledger', LEDGER_DIR, LEDGER_FILE + '.json'), JSON.stringify({ group: LOCK, key: KEY }) + '\n');
    writeFileSync(join(root, 'execution', EXEC_FILE + '.json'), JSON.stringify({ kind: 'execution', id: KEY, record: { field: 'homework', effectRecordKey: '55001' } }) + '\n');
    if (withOutcome) {
      const { createHash } = require('node:crypto') as typeof import('node:crypto');
      const name = createHash('sha256').update('outcome\n' + KEY, 'utf8').digest('hex');
      writeFileSync(join(root, 'outcome', name + '.json'), JSON.stringify({ kind: 'outcome', id: KEY, record: { status: 'persisted' } }) + '\n');
    }
  };
  test('the new key functions give the retired literals', () => {
    expect(legacyLedgerGroup(SCOPE)).toBe(LOCK);
    expect(legacyExecutionKey('rq-golden', SCOPE, 'homework', '55001', '', 'Synthetic homework')).toBe(KEY);
  });
  test('an open dispatch written by the retired server blocks the same field; a settled one does not', () => {
    const root = mkdtempSync(join(tmpdir(), 'legacy-golden-'));
    try {
      write(root, false);
      expect(legacyOpenAttempts(root, '99001', '77001', DATE, [{ field: 'homework', effectRecordKey: '55001' }, { field: 'progress', effectRecordKey: '55001' }])).toEqual(['homework']);
      write(root, true);
      expect(legacyOpenAttempts(root, '99001', '77001', DATE, [{ field: 'homework', effectRecordKey: '55001' }])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
