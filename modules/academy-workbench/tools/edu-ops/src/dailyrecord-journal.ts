import { randomUUID } from 'node:crypto';
import type { DailyRecordField } from './dailyrecord-rules.ts';
import { DAILYRECORD_FIELDS } from './dailyrecord-rules.ts';

/**
 * Focused DailyRecord LMS journal read/save backend for `edu-ops` gate G3 (`dailyrecord-g3.ts`),
 * extracted from the retired legacy MCP `NativeDailyRecordBackend` with zero MCP or `zod` dependencies.
 */

const OWNER_HOME = '/opt/data/profiles/dc-gang-a-dev';
/** Canonical owner-private artifacts root on the host (shared across clinic-write, cism-weekly, dailyrecord-workflow, print-pdfs, session). */
export const NATIVE_OWNER_ARTIFACTS_ROOT = OWNER_HOME + '/artifacts/';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface JournalTarget {
  studentName: string;
  date: string;
  groupId: string;
  teacherKey: string;
  studentKey: string;
  courseKey: string;
  recordKey: string;
  membershipKey: string;
}

export type JournalRow = JournalTarget & { fields: Record<string, string> };

export type JournalSaveFieldStatus =
  | 'persisted'
  | 'noop'
  | 'not_persisted'
  | 'conflict'
  | 'unresolved'
  | 'not_attempted'
  | 'before_drift';

export interface JournalAction {
  readonly attemptId: string;
  readonly target: JournalTarget;
  readonly field: string;
  readonly effectRecordKey: string;
  readonly before: string;
  readonly after: string;
  readonly wireDigest: string;
}

export interface JournalActionApproval {
  consumeApproval(action: JournalAction): Promise<{ status: 'verified'; actionDigest: string } | { status: 'rejected' }>;
}

export interface JournalSourcePort {
  authenticate(credential: { username: string; password: string }): Promise<unknown>;
  discoverDayRecordGroups(input: { teacherLabel: string; date: string }): Promise<{ groups: { groupId: string }[] }>;
  execute(input: unknown): Promise<{ dayRecords: JournalRow[] }>;
  journalState(target: JournalTarget): Promise<{
    target: JournalTarget;
    fields: Record<string, string>;
    previousRecordKey: string | null;
    previousDate: string | null;
    wireDigest: string;
  }>;
  applyJournalAction?(
    action: JournalAction,
    admission: JournalActionApproval,
  ): Promise<{ status: JournalSaveFieldStatus; transport: 'returned' | 'uncertain' | 'not_invoked' }>;
  close(): void;
}

export interface DailyRecordScope {
  sourceNamespace: 'academy.lms.dayrecord';
  teacherId: string;
  studentId: string;
  lessonDate: string;
}

export interface DailyRecordJournalPrincipal {
  teacherId: string;
  teacherLabel: string;
  collegeKey?: string;
}

export interface DailyRecordReadResult {
  target: { recordId: string; courseId: string; membershipId: string };
  previousTarget: { lessonDate: string; recordId: string } | null;
  fields: Record<DailyRecordField, string | null>;
  wireDigest: string;
  observedAt: string;
}

const targetOf = (row: JournalTarget): JournalTarget => ({
  studentName: row.studentName,
  date: row.date,
  groupId: row.groupId,
  teacherKey: row.teacherKey,
  studentKey: row.studentKey,
  courseKey: row.courseKey,
  recordKey: row.recordKey,
  membershipKey: row.membershipKey,
});

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export class DailyRecordJournalBackend {
  #ready: Promise<unknown> | undefined;

  constructor(
    readonly client: JournalSourcePort,
    readonly principal: DailyRecordJournalPrincipal,
    readonly credential: () => { username: string; password: string },
  ) {}

  authenticateOwner(): Promise<unknown> {
    // A failed login names one cause (the raw client code stays out of the answer, as in the retired backend).
    return (this.#ready ??= Promise.resolve()
      .then(() => this.client.authenticate(this.credential()))
      .catch(() => {
        throw new Error('source_authentication_failed');
      }));
  }

  async readDailyRecord(scope: Readonly<DailyRecordScope>, subject: { displayName: string }): Promise<DailyRecordReadResult> {
    if (
      scope.sourceNamespace !== 'academy.lms.dayrecord' ||
      scope.teacherId !== this.principal.teacherId ||
      !isValidIsoDate(scope.lessonDate) ||
      !subject.displayName
    ) {
      throw new Error('native_dailyrecord_scope_refused');
    }
    await this.authenticateOwner();
    const selector = await this.client.discoverDayRecordGroups({ teacherLabel: this.principal.teacherLabel, date: scope.lessonDate });
    const request = {
      family: 'day_record',
      teacherLabel: this.principal.teacherLabel,
      date: scope.lessonDate,
      groupIds: selector.groups.map((g) => g.groupId),
      studentNames: [subject.displayName],
    };
    const result = await this.client.execute(request);
    if (result.dayRecords.length !== 1) throw new Error('native_dailyrecord_occurrence_unverified');
    const row = result.dayRecords[0]!;
    if (
      row.studentKey !== scope.studentId ||
      row.studentName !== subject.displayName ||
      row.teacherKey !== scope.teacherId ||
      row.date !== scope.lessonDate
    ) {
      throw new Error('native_dailyrecord_identity_conflict');
    }
    const state = await this.client.journalState(targetOf(row));
    if (JSON.stringify(targetOf(state.target)) !== JSON.stringify(targetOf(row))) {
      throw new Error('native_dailyrecord_state_conflict');
    }
    const firstLesson = state.previousRecordKey === null && state.previousDate === null;
    if (firstLesson ? typeof state.fields.previousHomeworkAssessment === 'string' : state.previousRecordKey === null || state.previousDate === null) {
      throw new Error('native_dailyrecord_previous_conflict');
    }
    let prior: JournalRow | null = null;
    if (!firstLesson) {
      const previous = await this.client.execute({ ...request, date: state.previousDate, groupIds: [row.groupId] });
      if (previous.dayRecords.length !== 1) throw new Error('native_dailyrecord_previous_unverified');
      prior = previous.dayRecords[0]!;
      if (
        prior.studentKey !== row.studentKey ||
        prior.teacherKey !== row.teacherKey ||
        prior.courseKey !== row.courseKey ||
        prior.membershipKey !== row.membershipKey ||
        prior.recordKey !== state.previousRecordKey ||
        prior.date !== state.previousDate
      ) {
        throw new Error('native_dailyrecord_previous_conflict');
      }
    }
    const fields = Object.fromEntries(
      DAILYRECORD_FIELDS.map((field) => [field, typeof state.fields[field] === 'string' ? state.fields[field]! : null]),
    ) as Record<DailyRecordField, string | null>;
    // The read-side shape checks of the retired backend: a 64-hex wire digest, plain identifiers, and values of at most 8192
    // characters. A read that fails them is not used for a write.
    const ids = [row.recordKey, row.courseKey, row.membershipKey, ...(prior ? [prior.recordKey] : [])];
    if (
      !/^[a-f0-9]{64}$/.test(String(state.wireDigest)) ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) ||
      Object.values(fields).some((v) => v !== null && v.length > 8192)
    ) {
      throw new Error('native_dailyrecord_read_invalid');
    }
    return {
      target: { recordId: row.recordKey, courseId: row.courseKey, membershipId: row.membershipKey },
      previousTarget: prior ? { lessonDate: prior.date, recordId: prior.recordKey } : null,
      fields,
      wireDigest: state.wireDigest,
      observedAt: new Date().toISOString(),
    };
  }

  async saveDailyRecord(
    scope: Readonly<DailyRecordScope>,
    patches: readonly { field: DailyRecordField; value: string; before: string; wireDigest: string }[],
    requestApproval: JournalActionApproval,
    subject: { displayName: string },
  ): Promise<{ field: DailyRecordField; status: JournalSaveFieldStatus; dispatched: boolean; transport: 'returned' | 'uncertain' | 'not_invoked' }[]> {
    if (!requestApproval || typeof this.client.applyJournalAction !== 'function') {
      throw new Error('dailyrecord_save_backend_not_configured');
    }
    if (
      scope.sourceNamespace !== 'academy.lms.dayrecord' ||
      scope.teacherId !== this.principal.teacherId ||
      !isValidIsoDate(scope.lessonDate) ||
      !subject.displayName
    ) {
      throw new Error('native_dailyrecord_scope_refused');
    }
    await this.authenticateOwner();
    const selector = await this.client.discoverDayRecordGroups({ teacherLabel: this.principal.teacherLabel, date: scope.lessonDate });
    const result = await this.client.execute({
      family: 'day_record',
      teacherLabel: this.principal.teacherLabel,
      date: scope.lessonDate,
      groupIds: selector.groups.map((g) => g.groupId),
      studentNames: [subject.displayName],
    });
    if (result.dayRecords.length !== 1) throw new Error('native_dailyrecord_occurrence_unverified');
    const row = result.dayRecords[0]!;
    if (
      row.studentKey !== scope.studentId ||
      row.studentName !== subject.displayName ||
      row.teacherKey !== scope.teacherId ||
      row.date !== scope.lessonDate
    ) {
      throw new Error('native_dailyrecord_identity_conflict');
    }
    const state = await this.client.journalState(targetOf(row));
    if (JSON.stringify(targetOf(state.target)) !== JSON.stringify(targetOf(row))) {
      throw new Error('native_dailyrecord_state_conflict');
    }
    if (state.previousRecordKey === null && patches.some((p) => p.field === 'previousHomeworkAssessment')) {
      throw new Error('dailyrecord_previous_record_absent');
    }
    if (patches.some((p) => p.wireDigest !== state.wireDigest || state.fields[p.field] !== p.before)) {
      return patches.map((p) => ({ field: p.field, status: 'before_drift' as const, dispatched: false, transport: 'not_invoked' as const }));
    }
    const fields: { field: DailyRecordField; status: JournalSaveFieldStatus; dispatched: boolean; transport: 'returned' | 'uncertain' | 'not_invoked' }[] = [];
    for (let i = 0; i < patches.length; i++) {
      const patch = patches[i]!;
      const action: JournalAction = {
        attemptId: randomUUID(),
        target: targetOf(row),
        field: patch.field,
        effectRecordKey: patch.field === 'previousHomeworkAssessment' ? state.previousRecordKey! : row.recordKey,
        before: patch.before,
        after: patch.value,
        wireDigest: state.wireDigest,
      };
      let settled: { status: JournalSaveFieldStatus; dispatched: boolean; transport: 'returned' | 'uncertain' | 'not_invoked' };
      try {
        const res = await this.client.applyJournalAction(action, requestApproval);
        settled = { status: res.status, dispatched: res.transport !== 'not_invoked', transport: res.transport };
      } catch {
        settled = { status: 'unresolved', dispatched: true, transport: 'uncertain' };
      }
      fields.push({ field: patch.field, ...settled });
      if (settled.status !== 'persisted' && settled.status !== 'noop') {
        for (let j = i + 1; j < patches.length; j++) {
          fields.push({ field: patches[j]!.field, status: 'not_attempted', dispatched: false, transport: 'not_invoked' });
        }
        break;
      }
    }
    return fields;
  }
}
