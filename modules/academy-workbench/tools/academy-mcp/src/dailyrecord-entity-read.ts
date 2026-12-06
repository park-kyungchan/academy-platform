import {z} from 'zod';
import {academyDateInputSchema,resolveAcademyDate} from './read-input.ts';
import {coverageNotice} from './read-failure.ts';
import {DAY_RECORD_PATH,fetchHtmlReadPage,guardedHtmlRead,HtmlReadInputError,resolveStudentRef,type HtmlReadPort} from './html-read-tools.ts';
import {dayRecordMainBody,parseDayRecordHistoryPage} from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol';

// ---- U3b: `academy_dailyrecord_get` entity read (F03 handler-climbing parser + inline openAttempts[]) -------------------
const KEY=/^[1-9][0-9]{0,15}$/;
export const MAX_DAILYRECORD_DATES=14;
/** Flat and optional: student by key or name (or both, verified equal), one date, many dates (both are merged), another teacher's key. */
export const dailyRecordEntityGetSchema=z.object({
  studentKey:z.string().trim().regex(KEY).optional(),
  studentName:z.string().trim().min(1).max(200).optional(),
  date:academyDateInputSchema.optional(),
  dates:z.array(academyDateInputSchema).min(1).max(MAX_DAILYRECORD_DATES).optional(),
  teacherKey:z.string().trim().regex(KEY).optional(),
  forWrite:z.boolean().optional(),
});
export type DailyRecordEntityGetInput=z.infer<typeof dailyRecordEntityGetSchema>;
export const dailyRecordEntityGetDescription='Read the DailyRecord (수업일지) of a student: attendance, progress, homework, lessonMemo, dailyTestAssessment, previousHomeworkAssessment, for date (default today) and/or dates (1 to 14). teacherKey reads a prior teacher\'s page (handover); a cross-teacher block is reported per date as prior_teacher_scope_forbidden (permission_block), a day without a row as no_record_on_date (no_data). forWrite (default false) issues authoringHandle.observationHandle for a write when true. openAttempts[] lists the open authoring attempts of the workflow store.';
export type DailyRecordEntityRecord={
  lessonDate:string;recordStatus:'observed'|'no_record_on_date'|'prior_teacher_scope_forbidden'|'unavailable';teacherKey:string;
  courseKey:string|null;membershipKey:string|null;recordKey:string|null;
  fields:{field:string;present:boolean;value:string|null}[];
  causeClass?:'permission_block'|'no_data'|'parser_drift'|'system_error';reasonCode?:string;authoringHandle?:Record<string,unknown>|null;
};
export async function dailyRecordEntityGet(rawInput:unknown,port:HtmlReadPort){
  return guardedHtmlRead(['DayRecordServlet'],async()=>{
    const input=dailyRecordEntityGetSchema.parse(rawInput);
    const now=(port.now??Date.now)();
    const student=await resolveStudentRef(port,input);
    if(!student)throw new HtmlReadInputError('student_required',['studentKey','studentName']);
    const dates:string[]=[];
    const raws=[...(input.date!==undefined?[input.date]:[]),...(input.dates??[])];
    try{for(const raw of raws.length?raws:['today']){const d=resolveAcademyDate(raw,now);if(!dates.includes(d))dates.push(d);}}
    catch(error){throw new HtmlReadInputError(error instanceof Error?error.message:'date_invalid');}
    if(dates.length>MAX_DAILYRECORD_DATES)throw new HtmlReadInputError('dates_over_14');
    dates.sort();
    const principal=port.principal.teacherKey,requested=input.teacherKey??principal;
    const omissions:string[]=[];
    const records:DailyRecordEntityRecord[]=[];
    let otherStudentRowsOmitted=0;
    for(const date of dates){
      const base={lessonDate:date,teacherKey:requested};
      try{
        const html=await fetchHtmlReadPage(port,{path:DAY_RECORD_PATH,method:'POST',body:dayRecordMainBody(date,requested)});
        const page=parseDayRecordHistoryPage(html,port.parseHtml);
        if(page.date!==null&&page.date!==date)throw Error('day_record_scope_conflict');
        const mine=page.rows.filter(r=>r.studentKey===student.studentKey);
        otherStudentRowsOmitted+=page.rows.filter(r=>r.studentKey!==null&&r.studentKey!==student.studentKey).length;
        const crossTeacher=requested!==principal;
        const echoed=crossTeacher&&page.teacherKey!==null&&page.teacherKey!==requested;
        // MJ-3: a page of a prior teacher that names no teacher cannot show whose rows it holds: a parse failure (`parser_drift`), neither `observed` under the
        // prior teacher nor a permission block. An explicit forbidden marker on the page is still the permission block.
        if(crossTeacher&&!page.forbiddenMarker&&page.teacherKey===null)throw Error('source_drift');
        if(crossTeacher&&(page.forbiddenMarker||echoed)){
          records.push({...base,recordStatus:'prior_teacher_scope_forbidden',courseKey:null,membershipKey:null,recordKey:null,fields:[],causeClass:'permission_block',reasonCode:'prior_teacher_scope_forbidden'});
          omissions.push('prior_teacher_scope_forbidden:'+date);continue;
        }
        if(!mine.length){
          records.push({...base,recordStatus:'no_record_on_date',courseKey:null,membershipKey:null,recordKey:null,fields:[],causeClass:'no_data',reasonCode:'no_record_on_date'});continue;
        }
        for(const row of mine){
          const handle=input.forWrite===true&&port.issueObservationHandle?await port.issueObservationHandle({studentKey:student.studentKey,displayName:student.displayName??row.studentName??null,lessonDate:date,teacherKey:requested}):undefined;
          records.push({...base,recordStatus:'observed',courseKey:row.courseKey,membershipKey:row.membershipKey,recordKey:row.recordKey,fields:row.fields,
            ...(handle!==undefined?{authoringHandle:handle}:{})});
        }
      }catch(error){
        const code=error instanceof Error?error.message:'';
        if(code==='authentication_required'||error instanceof Error&&error.name==='StaleSessionError')throw error;
        const causeClass=['source_drift','day_record_scope_conflict','source_rejected'].includes(code)?'parser_drift' as const:'system_error' as const;
        records.push({...base,recordStatus:'unavailable',courseKey:null,membershipKey:null,recordKey:null,fields:[],causeClass,reasonCode:code||'day_record_read_failed'});
        omissions.push('unavailable:'+date);
      }
    }
    let openAttempts:readonly Record<string,unknown>[]=[];
    if(port.listOpenAttempts)openAttempts=await port.listOpenAttempts({studentKey:student.studentKey,dates,teacherKey:requested});
    else omissions.push('workflow_store_not_configured:openAttempts_unknown');
    return {status:'observed' as const,student,records,openAttempts,otherStudentRowsOmitted,
      coverage:coverageNotice('requested_dates_dayrecord_read_only',omissions),observedAt:new Date(now).toISOString()};
  });
}
