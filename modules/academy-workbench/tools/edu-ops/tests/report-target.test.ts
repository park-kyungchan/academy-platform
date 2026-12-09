import { describe, expect, test } from 'bun:test';
import { sourceDomParser } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { parseDayRecordHistoryPage } from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts';
import { selectReportTarget } from '../src/alimtalk.ts';
import { EduOpsError } from '../src/types.ts';

// Synthetic DayRecord rows (zero real PII): core handlers carry (i, course_seq, stu_pri_no, record_seq, cm_seq).
const core = (stu: string, rec: string, cm: string) =>
  `<td><textarea onfocusout="onFoPrg(0,'3001','${stu}','${rec}','${cm}')">p</textarea></td>` +
  `<td><textarea onfocusout="onFoHw(0,'3001','${stu}','${rec}','${cm}')">h</textarea></td>`;
const report = (args: string) => `<td><img onclick="javascript:onDailyReport(${args});" /></td>`;
const page = (rows: string[], extra = '') =>
  `<html><body><input name="std_date" value="2031-03-10"><input name="teacher_pri_no" value="99001"><table>${rows
    .map((r) => `<tr>${r}</tr>`)
    .join('')}</table>${extra}<script>function onDailyReport(report_seq,stu_pri_no,record_seq,cm_seq){}</script></body></html>`;
const parse = (html: string) => parseDayRecordHistoryPage(html, sourceDomParser.parseFromString);
const rowOf = (html: string, rec: string) => parse(html).rows.find((r) => r.recordKey === rec)!;

describe('DayRecord report_seq parsing never fails the page', () => {
  test('created, not created and no control', () => {
    const html = page([
      core('77001', '5501', '3101') + report('6601,77001,5501,3101'),
      core('77002', '5502', '3102') + report('0,77002,5502,3102'),
      core('77003', '5503', '3103'),
    ]);
    expect(rowOf(html, '5501')).toMatchObject({ reportSeq: '6601', reportState: 'created' });
    expect(rowOf(html, '5502')).toMatchObject({ reportSeq: null, reportState: 'not_created' });
    expect(rowOf(html, '5503').reportState).toBeUndefined();
  });

  test('quoted arguments and a control in a nested table bind to the outer row', () => {
    const html = page([core('77001', '5501', '3101') + `<td><table><tr>${report("'6601','77001','5501','3101'")}</tr></table></td>`]);
    expect(rowOf(html, '5501')).toMatchObject({ reportSeq: '6601', reportState: 'created' });
  });

  test('a student mismatch or conflicting duplicate marks only that row drift', () => {
    const html = page([
      core('77001', '5501', '3101') + report('6601,77009,5501,3101'),
      core('77002', '5502', '3102') + report('6602,77002,5502,3102') + report('6699,77002,5502,3102'),
      core('77003', '5503', '3103') + report('6603,77003,5503,3103') + report('6603,77003,5503,3103'),
    ]);
    expect(rowOf(html, '5501')).toMatchObject({ reportSeq: null, reportState: 'drift' });
    expect(rowOf(html, '5502')).toMatchObject({ reportSeq: null, reportState: 'drift' });
    expect(rowOf(html, '5503')).toMatchObject({ reportSeq: '6603', reportState: 'created' });
    expect(rowOf(html, '5503').fields.find((f) => f.field === 'progress')?.value).toBe('p');
  });

  test('report-only keys and malformed controls are ignored', () => {
    const html = page([core('77001', '5501', '3101')], report('0,0,0,0') + report('6609,77009,5599,3199') + report('seq,77001,5501,3101'));
    const parsed = parse(html);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.reportState).toBeUndefined();
  });
});

describe('selectReportTarget', () => {
  const obs = (rec: string, reportSeq: string | null, reportState: string) => ({ recordStatus: 'observed', recordKey: rec, reportSeq, reportState });
  const refusal = (records: Record<string, unknown>[]) => {
    try {
      selectReportTarget(records, ['test']);
    } catch (e) {
      return (e as EduOpsError).reasonCode;
    }
    return 'no refusal';
  };
  test('rows of one student sharing one report give that report', () => {
    expect(selectReportTarget([obs('5501', '6601', 'created'), obs('5502', '6601', 'created')], ['test'])).toEqual({
      reportSeq: '6601',
      recordKeys: ['5501', '5502'],
    });
  });
  test('refusals name the reason', () => {
    expect(refusal([obs('5501', '6601', 'created'), obs('5502', '6602', 'created')])).toBe('report_target_ambiguous');
    expect(refusal([obs('5501', '6601', 'created'), obs('5502', null, 'not_created')])).toBe('report_target_ambiguous');
    expect(refusal([obs('5501', null, 'drift')])).toBe('report_target_drift');
    expect(refusal([obs('5501', null, 'not_created')])).toBe('study_report_not_created');
    expect(refusal([obs('5501', null, 'no_control')])).toBe('report_control_missing');
    expect(refusal([obs('5501', null, 'not_created'), obs('5502', null, 'not_created')])).toBe('study_report_not_created');
    expect(refusal([obs('5501', null, 'no_control'), obs('5502', null, 'no_control')])).toBe('report_control_missing');
    expect(refusal([{ recordStatus: 'no_record_on_date', reasonCode: 'no_record_on_date' }])).toBe('no_record_on_date');
  });
});
