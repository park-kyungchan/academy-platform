import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unwrapEduOpsReportEnvelope } from '../../edu-ops-pdf/src/cli.ts';
import { bookReportPdfInput, readBookReportWithClient, readPrintedReportWithClient, writeBookReportPdfInput } from '../src/readers.ts';
import { EduOpsError } from '../src/types.ts';
import { verifyCourseBookReport } from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport.ts';

// Synthetic keys and names only (zero real PII).
const principal = { teacherKey: '99001', collegeKey: '88001', teacherLabel: 'Synthetic Teacher' };
const raw = { block1: [{ '1': 'Synthetic Book 1-1', '2': '2031-01-01', '3': '2031-03-01', '4': 'Student One' }], course_key: '3001', book_no: '4001' };

function fakeClient(roster: Array<{ user_key: string; user_name: string }>) {
  const sentNames: string[] = [];
  const rosterCalls: Record<string, string>[] = [];
  return {
    sentNames,
    rosterCalls,
    client: {
      async callDirectServlet(req: { name: string; params: Record<string, string> }) {
        if (req.name !== 'getStudentList') throw Error('unexpected');
        rosterCalls.push(req.params);
        return { result: 'OK', student_list: roster };
      },
      // Same verification as AcademyHttpClient.readCourseBookReport: block1['4'] must equal the name sent.
      async readCourseBookReport(input: { studentKey: string; studentName: string; courseKey: string; bookNo: string }) {
        sentNames.push(input.studentName);
        return verifyCourseBookReport(raw, input);
      },
    } as never,
  };
}

describe('edu-ops report book resolves the student name before the verified read', () => {
  test('without --student-name the roster name is sent, never the key', async () => {
    const f = fakeClient([{ user_key: '77001', user_name: 'Student One' }]);
    const out = await readBookReportWithClient(f.client, principal, { studentKey: '77001', courseKey: '3001', bookNo: '4001' });
    expect(f.sentNames).toEqual(['Student One']);
    expect(f.rosterCalls[0]!.search_type).toBe('1');
    expect(out.student.source).toBe('roster');
    expect(out.report.metadata.bookTitle).toBe('Synthetic Book 1-1');
  });

  test('a key off the roster without a name refuses student_name_unresolved before the report read', async () => {
    const f = fakeClient([]);
    let code = 'none';
    try {
      await readBookReportWithClient(f.client, principal, { studentKey: '77001', courseKey: '3001', bookNo: '4001' });
    } catch (e) {
      code = (e as EduOpsError).reasonCode;
    }
    expect(code).toBe('student_name_unresolved');
    expect(f.sentNames).toEqual([]);
  });

  test('an explicit name that conflicts with the roster refuses', async () => {
    const f = fakeClient([{ user_key: '77001', user_name: 'Student One' }]);
    await expect(
      readBookReportWithClient(f.client, principal, { studentKey: '77001', studentName: 'Student Two', courseKey: '3001', bookNo: '4001' }),
    ).rejects.toMatchObject({ reasonCode: 'student_key_name_conflict' });
  });

  test('the key as the name (the old behaviour) fails verification', () => {
    expect(() => verifyCourseBookReport(raw, { studentKey: '77001', studentName: '77001', courseKey: '3001', bookNo: '4001' })).toThrow(
      'historical_key_unverified',
    );
  });
});

describe('report book output feeds edu-ops pdf report --report-type course_book', () => {
  test('the --out file is the course_book PDF input, created new with mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-book-'));
    try {
      const input = bookReportPdfInput(raw);
      expect(input).toEqual({ reportType: 'course_book', keys: {}, blockData: raw });
      const out = join(dir, 'book.json');
      writeBookReportPdfInput(out, raw);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(input);
      expect(statSync(out).mode & 0o777).toBe(0o600);
      expect(unwrapEduOpsReportEnvelope(JSON.parse(readFileSync(out, 'utf8')))).toEqual(input);
      // An existing file, or a symlink at the path, is refused and left as it was.
      const existing = join(dir, 'existing.json');
      writeFileSync(existing, 'kept');
      const target = join(dir, 'target.json');
      writeFileSync(target, 'target');
      const link = join(dir, 'link.json');
      symlinkSync(target, link);
      for (const p of [existing, link, out]) {
        let error: unknown = null;
        try { writeBookReportPdfInput(p, raw); } catch (e) { error = e; }
        expect(error).toBeInstanceOf(EduOpsError);
        expect(error).toMatchObject({ reasonCode: 'output_exists_or_unwritable' });
      }
      expect(readFileSync(existing, 'utf8')).toBe('kept');
      expect(readFileSync(target, 'utf8')).toBe('target');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the --json envelope of report book unwraps to the same input', () => {
    const envelope = { ok: true, status: 'ok', command: 'report book', data: { summary: {}, raw } };
    expect(unwrapEduOpsReportEnvelope(envelope)).toEqual({ reportType: 'course_book', keys: {}, blockData: raw });
    expect(() => unwrapEduOpsReportEnvelope({ ok: true, command: 'report book', data: {} })).toThrow('invalid_arguments');
    const other = { reportType: 'diag', keys: { testingNo: '1' }, blockData: {} };
    expect(unwrapEduOpsReportEnvelope(other)).toBe(other);
  });
});

describe('edu-ops report formative: the attempt as the LMS prints it (TASK-4b)', () => {
  function printedClient(reportType: 16 | 17) {
    const calls: string[] = [];
    return {
      calls,
      client: {
        async callDirectServlet(req: { name: string }) {
          if (req.name !== 'getStudentList') throw Error('unexpected');
          return { result: 'OK', student_list: [{ user_key: '77001', user_name: 'Student One' }] };
        },
        async readReportItem(testingNo: string, studentKey: string, studentName: string) {
          calls.push('item:' + testingNo + ':' + studentKey + ':' + studentName);
          return { reportType, classNo: '0' };
        },
        async readReportView(view: string) {
          calls.push('view:' + view);
          return { block1: [{ '1': 'Synthetic unit summary' }] };
        },
      } as never,
    };
  }
  test('the report type of the report request picks the view; the roster name is the request name', async () => {
    const f = printedClient(16);
    const out = await readPrintedReportWithClient(f.client, principal, { studentKey: '77001', testingNo: '5001', classNo: '0' });
    expect(out).toMatchObject({ item: { reportType: 16 }, reportType: 'ganga', raw: { block1: [{ '1': 'Synthetic unit summary' }] } });
    expect(f.calls).toEqual(['item:5001:77001:Student One', 'view:GaReportView']);
    const g = printedClient(17);
    expect((await readPrintedReportWithClient(g.client, principal, { studentKey: '77001', testingNo: '5001', classNo: '0' })).reportType).toBe('formative');
    expect(g.calls.at(-1)).toBe('view:FaView');
  });
});
