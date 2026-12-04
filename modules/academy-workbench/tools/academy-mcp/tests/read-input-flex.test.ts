import {afterEach,expect,setSystemTime,test} from 'bun:test';
import {academyDateInputSchema,dateRefusalCode,resolveAcademyDate} from '../src/read-input.ts';

// TASK-FLEX-2. Fictional data only; no request leaves the process.
// The lesson-date input of the read tools: one resolver (src/read-input.ts) shared by every tool that takes a date.
// The tests of the retired multiplexed read tools (request identity echo, name composites, DailyTest header route,
// academy_student_resolve, academy_textbook_section_results_get, academy_clinic_paper_status_get, academy_item_section_trace)
// are deleted with those tools; the flat tools' own input rules are tested with those tools.
// Fixture clock: 2026-11-17 12:00 in Asia/Seoul.
const fixtureNow=new Date('2026-11-17T03:00:00Z');
afterEach(()=>{setSystemTime();});

test('check 2: 어제, 11월 16일(일), 11/16 and 2026-11-16 give the same date on 2026-11-17 in Asia/Seoul',()=>{
  setSystemTime(fixtureNow);
  for(const lessonDate of ['어제','yesterday','11월 16일(일)','11/16','11-16','2026-11-16'])expect([lessonDate,resolveAcademyDate(lessonDate,Date.now())]).toEqual([lessonDate,'2026-11-16']);
  for(const lessonDate of ['오늘','today','11월 17일'])expect(resolveAcademyDate(lessonDate,Date.now())).toBe('2026-11-17');
});

test('check 2: 11월 31일 and next week are refused with the one code that names the accepted forms',()=>{
  for(const lessonDate of ['11월 31일','next week','2026-02-30','']){
    expect(()=>resolveAcademyDate(lessonDate,fixtureNow.valueOf())).toThrow(dateRefusalCode);
  }
  expect(dateRefusalCode).toBe('date_form_unsupported_use_yyyy_mm_dd_today_yesterday_or_month_day');
});

test('repair check 2: a month-day takes the year among last, this and next that puts it nearest to today in Asia/Seoul',()=>{
  const at=(seoulDay:string)=>Date.parse(seoulDay+'T12:00:00+09:00');
  const cases:[string,string,string][]=[
    ['2026-12-30','1월 2일','2027-01-02'],['2026-12-30','1/2','2027-01-02'],
    ['2026-01-03','12월 30일','2025-12-30'],
    ['2026-11-17','11월 16일','2026-11-16'],['2026-11-17','11월 19일','2026-11-19'],
    // A tie (183 days back and ahead) takes the earlier date.
    ['2028-07-02','1월 1일','2028-01-01'],
  ];
  for(const [today,text,date] of cases)expect([today,text,resolveAcademyDate(text,at(today))]).toEqual([today,text,date]);
  // 23:30 on 2026-12-30 in Asia/Seoul is still 2026-12-30 there.
  expect(resolveAcademyDate('1월 2일',Date.parse('2026-12-30T14:30:00Z'))).toBe('2027-01-02');
  expect(academyDateInputSchema.description).toContain('nearest to today');
  expect(academyDateInputSchema.description).not.toContain('31 days');
});
