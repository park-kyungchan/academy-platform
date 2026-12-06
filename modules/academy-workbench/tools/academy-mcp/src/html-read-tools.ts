import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {academyDateInputSchema,resolveAcademyDate} from './read-input.ts';
import {coverageNotice,publicReadFailure,structuredFailure,type CauseClass,type CoverageNotice,type StructuredFailure} from './read-failure.ts';
import {readOnlyAnnotations} from './contracts.ts';
import {toolResult} from './tool-result.ts';
import {lookupTextbookToc} from './textbook-toc.ts';
import {attendanceWindows,isLmsLoginPage,LMS_DIRECT_KEY,parseAttendance,type LmsOption} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsScheduleRead';
import {
  COURSE_DMANAGE_PATH,parsePrestudyReport,parsePrestudySummary,prestudyAiReportPath,prestudyDirectDetail,prestudyDirectRows,PRESTUDY_SUMMARY_PATH,prestudyRowsForStudent,
} from '../../../../../apps/academy/dc-gang-a/src/lms/prestudyRead';
import {CISM_PATH,cismMonthDates,parseCismReport} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol';
import {parseTextbookCatalog,TEXTBOOK_CATALOG_PATH,TEXTBOOK_SCHOOL_LEVELS,type TextbookSchoolLevel} from '../../../../../apps/academy/dc-gang-a/src/lms/textbookCatalogRead';

/** U3b: the single-purpose reads whose source is still HTML (specs/academy-mcp/lms-reads.md LR-R2) and the direct prestudy read (SH-R3).
 * Every tool takes flat optional members: no `view`, no XOR pairing, no `forbids` for a member another mode would use. A request is sent only
 * through the injected port; each HTML request is checked against the table `HTML_READ_ROUTES` first, so a route outside it is refused
 * `write_forbidden` before it is sent. The port is what U4 wires to `AcademyHttpClient.callDirectServlet` and a read-classed page fetch. */

export const OBJECT_SELECT_PATH='/servlet/controller.common.ObjectSelectServlet';
export const DAY_RECORD_PATH='/servlet/controller.cct.tutor.DayRecordServlet';
export const ATTENDANCE_PATH='/servlet/controller.cct.tutor.AttendanceServlet';
export const ALIMTALK_PATH='/servlet/controller.appui.alimtalk.AlimtalkServlet';
const COURSE_MANAGE_PATH='/servlet/controller.coursemanage.CourseManageServlet';

export interface HtmlReadPrincipal {teacherKey:string;teacherLabel:string;collegeKey:string}
export interface DirectReadCall {
  servletPath:string;nameParam:'reqCmd'|'p_process';name:string;method?:'GET'|'POST';params?:Record<string,string>;expectedFormat?:'json'|'enveloped_json';
}
export interface HtmlPageRequest {path:string;method:'GET'|'POST';body?:string}
export type HtmlDomParser=(html:string,mime:DOMParserSupportedType)=>Document;
export interface HtmlReadPort {
  principal:HtmlReadPrincipal;
  /** HTML/XML parser supplied by the pinned client bundle (never bundle jsdom into dailyrecord-server.mjs). */
  parseHtml:HtmlDomParser;
  /** A read-classed direct servlet call (`AcademyHttpClient.callDirectServlet`). */
  direct(input:DirectReadCall):Promise<unknown>;
  /** One read-classed page fetch: the body of the page, already bounded to 2 MiB. */
  html(request:HtmlPageRequest):Promise<string>;
  /** Optional: the catalog PDF of an observed `documentRef`, saved by the owner side; answers metadata only (never bytes). */
  downloadTextbookPdf?(input:{schoolLevel:TextbookSchoolLevel;documentRef:string}):Promise<{documentRef:string;filename:string;sha256:string;byteLength:number;artifactPath?:string}>;
  /** Optional: the open DailyRecord attempts of the local workflow store for one student and these dates. */
  listOpenAttempts?(input:{studentKey:string;dates:readonly string[];teacherKey:string}):Promise<readonly Record<string,unknown>[]>;
  /** Optional: the observation handle of the DailyRecord rows read, issued by the workflow intake. */
  issueObservationHandle?(input:{studentKey:string;displayName?:string|null;lessonDate:string;teacherKey:string}):Promise<Record<string,unknown>|null>;
  now?():number;
}

/** Input the caller can fix: the reason code names the member. */
export class HtmlReadInputError extends Error {
  constructor(readonly reasonCode:string,readonly detail:readonly string[]=[]){super(reasonCode);this.name='HtmlReadInputError';}
}

// ---- route table: the only pages this module requests ---------------------------------------------------------------
interface HtmlRoute {path:string;operation:string;methods:readonly ('GET'|'POST')[]}
export const HTML_READ_ROUTES:readonly HtmlRoute[]=Object.freeze([
  {path:DAY_RECORD_PATH,operation:'Main',methods:['POST']},
  {path:ATTENDANCE_PATH,operation:'Main',methods:['GET']},
  {path:CISM_PATH,operation:'CismChartMain',methods:['GET']},
  {path:COURSE_MANAGE_PATH,operation:'GaStudyAnswer',methods:['GET']},
  {path:COURSE_MANAGE_PATH,operation:'TeacherPrestudySummary',methods:['GET']},
  {path:'/app-ui/solution_common/prestudy/prestudy_ai_report.jsp',operation:'',methods:['GET']},
  {path:ALIMTALK_PATH,operation:'AlimtalkList',methods:['GET']},
]);
export function isHtmlReadRoute(request:HtmlPageRequest):boolean{
  let url:URL;
  try{url=new URL(request.path,'https://dc.gang-a.kr');}catch{return false;}
  if(url.origin!=='https://dc.gang-a.kr')return false;
  const form=request.method==='POST'&&typeof request.body==='string'?new URLSearchParams(request.body):new URLSearchParams();
  const operation=url.searchParams.get('p_process')??url.searchParams.get('reqCmd')??form.get('p_process')??form.get('reqCmd')??'';
  return HTML_READ_ROUTES.some(r=>r.path===url.pathname&&r.operation===operation&&r.methods.includes(request.method));
}
export async function fetchHtmlReadPage(port:HtmlReadPort,request:HtmlPageRequest):Promise<string>{
  if(!isHtmlReadRoute(request))throw Object.assign(Error('write_forbidden'),{});
  return port.html(request);
}
const DIRECT_READ_COMMANDS=new Set([
  OBJECT_SELECT_PATH+'#getStudentList',
  COURSE_DMANAGE_PATH+'#GetMyPreStudyList',COURSE_DMANAGE_PATH+'#GetCtPreStudyListInfo',COURSE_DMANAGE_PATH+'#GetUnPreStudyListInfo',COURSE_DMANAGE_PATH+'#GetPreStudyInfo',
]);
async function directRead(port:HtmlReadPort,call:DirectReadCall):Promise<unknown>{
  if(!DIRECT_READ_COMMANDS.has(call.servletPath+'#'+call.name))throw Error('write_forbidden');
  return port.direct(call);
}

// ---- results -------------------------------------------------------------------------------------------------------
export type HtmlReadFailure=StructuredFailure&{contract:'academy.read-failure/1'};
const checkedOf=(causeClass:CauseClass,code:string,list:readonly string[])=>list.length?list:[causeClass+':'+code];
const DRIFT_NEXT='Inspect the upstream response shape against the parser contract before retrying.';
/** Codes this module and its parsers throw that the shared catalog does not name; each keeps its own reason code. */
const LOCAL_FAILURES:Readonly<Record<string,readonly [CauseClass,string]>>={
  source_drift:['parser_drift',DRIFT_NEXT],source_rejected:['parser_drift','The page is over the 2 MiB or 1000 row bound; narrow the request.'],
  scope_conflict:['parser_drift','The page answers another teacher or period than requested; verify the principal and dates.'],
  student_roster_answer_drift:['parser_drift',DRIFT_NEXT],prestudy_direct_drift:['parser_drift',DRIFT_NEXT],prestudy_direct_unqualified:['parser_drift',DRIFT_NEXT],
  prestudy_direct_row_unqualified:['parser_drift',DRIFT_NEXT],prestudy_direct_result_not_ok:['system_error','The server did not answer OK; retry once the service is healthy.'],
  student_name_not_found:['no_data','No student of that exact name; check the spelling or pass studentKey.'],
  textbook_pdf_not_in_current_catalog:['no_data','The documentRef is not in the current catalog; list the catalog again for a current documentRef.'],
  textbook_pdf_download_unavailable:['system_error','The owner side has no PDF saver configured; list the catalog without downloadDocumentRef.'],
  textbook_pdf_identity_rejected:['parser_drift',DRIFT_NEXT],
  textbook_pdf_digest_rejected:['parser_drift',DRIFT_NEXT],
  textbook_artifact_directory_rejected:['system_error','The owner textbook-pdfs artifact directory is unavailable or invalid; check host permissions.'],
  textbook_artifact_readback_rejected:['system_error','The persisted textbook PDF failed readback verification; inspect the artifact directory.'],
  textbook_catalog_pdf_links_unqualified:['parser_drift',DRIFT_NEXT],textbook_catalog_school_level_rejected:['parser_drift',DRIFT_NEXT],textbook_catalog_row_unqualified:['parser_drift',DRIFT_NEXT],
  day_record_scope_conflict:['parser_drift','The page answers another date than requested; verify the date.'],
};
/** A structured failure of one read: an input error is `invalid_input`, a parser or session error is classed by the shared catalog. */
export function htmlReadFailure(error:unknown,checked:readonly string[]):HtmlReadFailure{
  if(error instanceof HtmlReadInputError)
    return {...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:error.reasonCode,checked:checkedOf('invalid_input',error.reasonCode,[...checked,...error.detail]),
      nextAction:'Fix the named input and re-submit; a member another mode would use never causes this refusal.'}),contract:'academy.read-failure/1'};
  if(error instanceof z.ZodError)
    return {...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'input_invalid',checked:[...checked,...error.issues.slice(0,6).map(i=>i.path.join('.')||'input')],
      nextAction:'Fix the named input members and re-submit the request.'}),contract:'academy.read-failure/1'};
  const code=error instanceof Error?error.message:'';
  if(code==='write_forbidden')
    return {...structuredFailure({status:'refused',causeClass:'permission_block',reasonCode:'write_forbidden',checked:['html_read_routes'],
      nextAction:'Use a read-only route; this module sends no write request.',evidenceLocator:'src/html-read-tools.ts:isHtmlReadRoute'}),contract:'academy.read-failure/1'};
  if(code==='tool_input_invalid')
    return {...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'input_invalid',checked:[...checked],
      nextAction:'Fix the invalid or out-of-range date, key or window and re-submit the request.'}),contract:'academy.read-failure/1'};
  if(code==='prestudy_report_not_ready')
    return {...structuredFailure({status:'unavailable',causeClass:'no_data',reasonCode:'prestudy_ai_report_not_ready',checked:[...checked],
      nextAction:'The AI report is not generated yet for this analysis key; read the detail again later.'}),contract:'academy.read-failure/1'};
  const local=LOCAL_FAILURES[code];
  if(local)
    return {...structuredFailure({status:'unavailable',causeClass:local[0],reasonCode:code,checked:[...checked],nextAction:local[1],evidenceLocator:'src/html-read-tools.ts:htmlReadFailure'}),contract:'academy.read-failure/1'};
  const failure=publicReadFailure(error,'html_read_unavailable');
  return {...structuredFailure({status:'unavailable',causeClass:failure.causeClass,reasonCode:failure.code,checked:[...checked,...failure.checked].slice(0,12),nextAction:failure.nextAction,evidenceLocator:failure.evidenceLocator}),
    contract:'academy.read-failure/1'};
}
export async function guardedHtmlRead<T extends Record<string,unknown>>(checked:readonly string[],run:()=>Promise<T>):Promise<T|HtmlReadFailure>{
  try{return await run();}catch(error){return htmlReadFailure(error,checked);}
}
const observedAt=(port:HtmlReadPort)=>new Date((port.now??Date.now)()).toISOString();
const nowOf=(port:HtmlReadPort)=>(port.now??Date.now)();
const KEY=/^[1-9][0-9]{0,15}$/;
const keySchema=z.string().trim().regex(KEY,'key_must_be_a_positive_integer_written_as_digits');
const nameSchema=z.string().trim().min(1).max(200).refine(v=>!/[\u0000-\u001f\u007f]/.test(v),'name_has_control_character');

// ---- student reference -----------------------------------------------------------------------------------------------
export interface StudentRef {studentKey:string;displayName:string|null}
/** `studentKey`, `studentName`, or both (verified equal). A name alone is resolved by the web JSON `ObjectSelectServlet` `getStudentList`. */
export async function resolveStudentRef(port:HtmlReadPort,input:{studentKey?:string|undefined;studentName?:string|undefined}):Promise<StudentRef|null>{
  const {studentKey,studentName}=input;
  if(studentKey===undefined&&studentName===undefined)return null;
  if(studentKey!==undefined&&!KEY.test(studentKey))throw new HtmlReadInputError('student_key_invalid',['studentKey']);
  if(studentName===undefined)return {studentKey:studentKey!,displayName:null};
  const answer=await directRead(port,{servletPath:OBJECT_SELECT_PATH,nameParam:'reqCmd',name:'getStudentList',method:'POST',params:{studentName}}) as {student_list?:unknown};
  const list=Array.isArray(answer?.student_list)?answer.student_list as Record<string,unknown>[]:null;
  if(!list)throw Error('student_roster_answer_drift');
  const exact=list.filter(r=>r&&r.student_name===studentName&&KEY.test(String(r.pri_no??'')));
  if(studentKey!==undefined){
    if(exact.some(r=>String(r.pri_no)===studentKey))return {studentKey,displayName:studentName};
    throw new HtmlReadInputError('student_key_name_mismatch',['studentKey','studentName']);
  }
  if(exact.length===0)throw Object.assign(Error('student_name_not_found'),{});
  if(exact.length>1)throw new HtmlReadInputError('student_name_ambiguous',['studentName']);
  return {studentKey:String(exact[0]!.pri_no),displayName:studentName};
}

// ---- academy_prestudy_get ---------------------------------------------------------------------------------------------
export const prestudyGetSchema=z.object({
  studentKey:keySchema.optional(),studentName:nameSchema.optional(),
  status:z.enum(['all','waiting','completed']).optional(),
  prestudyKey:keySchema.optional(),analysisKey:keySchema.optional(),
  teacherKey:keySchema.optional(),
});
export type PrestudyGetInput=z.infer<typeof prestudyGetSchema>;
export const prestudyGetDescription='Read prestudy (예습영상) records. Give prestudyKey or analysisKey for one record: {detail, aiReport:{scores,sections}}. Otherwise lists: waiting[] and completed[] of the teacher, studentPrestudy[] of the student (with teacherKey, analysisKey), summary[]. Every member is optional; none excludes another. No video URL is returned.';
const PRESTUDY_COMMAND={servletPath:COURSE_DMANAGE_PATH,nameParam:'reqCmd' as const,method:'POST' as const};
export async function prestudyGet(rawInput:unknown,port:HtmlReadPort){
  const checked=['CourseDManageServlet'];
  return guardedHtmlRead(checked,async()=>{
    const input=prestudyGetSchema.parse(rawInput);
    const status=input.status??'all';
    const omissions:string[]=[];
    if(input.prestudyKey!==undefined||input.analysisKey!==undefined){
      let detail:Record<string,unknown>|null=null,analysisKey=input.analysisKey??null,useAi=analysisKey!==null,videoExpired:boolean|undefined;
      if(input.prestudyKey!==undefined){
        const parsed=prestudyDirectDetail(await directRead(port,{...PRESTUDY_COMMAND,name:'GetPreStudyInfo',params:{prestudy_key:input.prestudyKey}}));
        detail=parsed.detail;
        videoExpired=parsed.videoExpired;
        if(parsed.prestudyKey!==null&&parsed.prestudyKey!==input.prestudyKey)throw Error('prestudy_direct_drift');
        if(analysisKey!==null&&parsed.analysisKey!==null&&analysisKey!==parsed.analysisKey)omissions.push('analysis_key_differs_from_detail:caller_key_used');
        if(analysisKey===null){analysisKey=parsed.analysisKey;useAi=parsed.useAiReport&&analysisKey!==null;}
      }
      let aiReport:{scores:number[];sections:unknown[]}|null=null;
      if(analysisKey!==null&&useAi){
        try{
          const html=await fetchHtmlReadPage(port,{path:prestudyAiReportPath(analysisKey),method:'GET'});
          const report=parsePrestudyReport(html,port.parseHtml);
          aiReport={scores:report.scores,sections:report.sections};
        }catch(error){
          if(error instanceof Error&&error.message==='prestudy_report_not_ready')omissions.push('ai_report_not_ready');
          else throw error;
        }
      }else omissions.push(analysisKey===null?'no_analysis_key':'ai_report_not_enabled');
      return {status:'observed' as const,detail,...(videoExpired!==undefined?{videoExpired}:{}),analysisKey,aiReport,coverage:coverageNotice('one_prestudy_record_with_ai_report',omissions),observedAt:observedAt(port)};
    }
    const student=await resolveStudentRef(port,input);
    const rows:{waiting:Record<string,unknown>[]|null;completed:Record<string,unknown>[]|null;studentPrestudy:Record<string,unknown>[]|null}={waiting:null,completed:null,studentPrestudy:null};
    if(student)rows.studentPrestudy=prestudyDirectRows(await directRead(port,{...PRESTUDY_COMMAND,name:'GetMyPreStudyList',params:{school_key:port.principal.collegeKey,user_key:student.studentKey,type:'2'}}),'prestudy_list');
    const mine=student?new Set((rows.studentPrestudy??[]).map(r=>String(r.prestudyKey))):null;
    const forStudent=(list:Record<string,unknown>[])=>!student?list:list.filter(r=>mine!.has(String(r.prestudyKey))||(student.displayName!==null&&r.name===student.displayName));
    const targetTeacher=input.teacherKey??port.principal.teacherKey;
    const colleagueMode=targetTeacher!==port.principal.teacherKey;
    if(status!=='completed')rows.waiting=forStudent(prestudyDirectRows(await directRead(port,{...PRESTUDY_COMMAND,name:'GetUnPreStudyListInfo',params:{teacher_pri_no:targetTeacher,condition:'0'}}),'unprestudy_list_info'));
    if(status!=='waiting')rows.completed=forStudent(prestudyDirectRows(await directRead(port,{...PRESTUDY_COMMAND,name:'GetCtPreStudyListInfo',params:{teacher_pri_no:targetTeacher,condition:'0'}}),'ctprestudy_list_info'));
    let summary:unknown[]|null=null;
    if(colleagueMode)omissions.push('summary_principal_only_skipped_for_colleague');
    else if(student&&student.displayName===null)omissions.push('summary_needs_studentName');
    else{
      try{
        const all=parsePrestudySummary(await fetchHtmlReadPage(port,{path:PRESTUDY_SUMMARY_PATH,method:'GET'}),port.parseHtml);
        summary=student?prestudyRowsForStudent(all,student.displayName!):all;
      }catch(error){omissions.push('summary_unavailable:'+(error instanceof Error?error.message:'error').slice(0,60));}
    }
    return {status:'observed' as const,...(student?{student}:{}),...(rows.waiting?{waiting:rows.waiting}:{}),...(rows.completed?{completed:rows.completed}:{}),
      ...(rows.studentPrestudy?{studentPrestudy:rows.studentPrestudy}:{}),...(summary?{summary}:{}),
      coverage:coverageNotice(student?'student_prestudy_and_teacher_lists':'teacher_prestudy_lists',omissions),observedAt:observedAt(port)};
  });
}

// ---- academy_attendance_get -------------------------------------------------------------------------------------------
export const attendanceGetSchema=z.object({
  date:academyDateInputSchema.optional(),
  startDate:academyDateInputSchema.optional(),endDate:academyDateInputSchema.optional(),
  fromDate:academyDateInputSchema.optional(),toDate:academyDateInputSchema.optional(),
  groupKey:keySchema.optional(),
});
export type AttendanceGetInput=z.infer<typeof attendanceGetSchema>;
export const attendanceGetDescription='Read the teacher\'s monthly attendance log (출결). Optional date, or startDate/endDate (alias fromDate/toDate; at most 31 days), and optional groupKey. Always returns groups[] (groupKey, label) with the rows, so a group can be chosen after the first call.';
export async function attendanceGet(rawInput:unknown,port:HtmlReadPort){
  return guardedHtmlRead(['AttendanceServlet'],async()=>{
    const input=attendanceGetSchema.parse(rawInput);
    const omissions:string[]=[];
    const resolve=(v:string)=>{try{return resolveAcademyDate(v,nowOf(port));}catch(error){throw new HtmlReadInputError(error instanceof Error?error.message:'date_invalid');}};
    const from=input.startDate??input.fromDate,through=input.endDate??input.toDate;
    let window:{from?:string;through?:string}={};
    if(from!==undefined||through!==undefined){
      const a=resolve((from??through)!),b=resolve((through??from)!);
      if(a>b)throw new HtmlReadInputError('date_range_from_after_to');
      window={from:a,through:b};
      if(input.date!==undefined)omissions.push('date_ignored_range_given');
    }else if(input.date!==undefined){const d=resolve(input.date);window={from:d,through:d};}
    let windows;
    try{windows=attendanceWindows({...window,...(input.groupKey!==undefined?{groupKey:input.groupKey}:{})});}
    catch{throw new HtmlReadInputError('date_range_over_31_days_or_invalid');}
    const rows:object[]=[];
    let groups:LmsOption[]=[],students:LmsOption[]=[];
    for(const w of windows){
      const html=await fetchHtmlReadPage(port,{path:w.request.path,method:'GET'});
      const page=parseAttendance(html,port.parseHtml,port.principal.teacherKey,{month:w.month,...(w.range?{range:w.range}:{})});
      rows.push(...page.rows);
      if(!groups.length){groups=page.groups;students=page.students;}
    }
    if(input.groupKey===undefined&&groups.length>1)omissions.push('group_not_specified:page_default_group_only');
    return {status:'observed' as const,rows,groups:groups.map(g=>({groupKey:g.key,groupName:g.label,selected:g.selected})),students:students.map(s=>({studentKey:s.key,studentName:s.label})),
      coverage:coverageNotice(window.from?'attendance_rows_of_the_window':'attendance_rows_of_the_current_month_page',omissions),observedAt:observedAt(port)};
  });
}

// ---- academy_cism_get -------------------------------------------------------------------------------------------------
export const cismGetSchema=z.object({date:academyDateInputSchema.optional(),month:z.string().trim().regex(/^20\d{2}-(0[1-9]|1[0-2])$/,'month_must_be_yyyy_mm').optional(),teacherKey:keySchema.optional()});
export type CismGetInput=z.infer<typeof cismGetSchema>;
export const cismGetDescription='Read the weekly CISM report (주간 교무회의): date (default today) reads that week, month (YYYY-MM) reads every week of that month. Optional teacherKey reads a colleague\'s CISM report. Returns every field of the page (narratives, class mode, think note, week test).';
const cismPath=(teacherKey:string,date:string)=>CISM_PATH+'?'+new URLSearchParams({reqCmd:'CismChartMain',tutor_pri_no:teacherKey,the_date:date});
export async function cismGet(rawInput:unknown,port:HtmlReadPort){
  return guardedHtmlRead(['CismChartMain'],async()=>{
    const input=cismGetSchema.parse(rawInput);
    const omissions:string[]=[];
    const targetTeacher=input.teacherKey??port.principal.teacherKey;
    const colleagueMode=targetTeacher!==port.principal.teacherKey;
    const teacher={teacherKey:targetTeacher,teacherLabel:colleagueMode?'':port.principal.teacherLabel};
    const read=async(date:string)=>parseCismReport(await fetchHtmlReadPage(port,{path:cismPath(targetTeacher,date),method:'GET'}),port.parseHtml,date,teacher,colleagueMode?{colleagueMode:true}:undefined);
    if(input.month!==undefined){
      if(input.date!==undefined)omissions.push('date_ignored_month_given');
      const monthReports=[];
      for(const date of cismMonthDates(input.month))monthReports.push(await read(date));
      return {status:'observed' as const,mode:'month' as const,month:input.month,monthReports,emptyFieldCount:monthReports.reduce((n,r)=>n+r.fields.filter(f=>f.value==='').length,0),
        coverage:coverageNotice('every_week_page_of_the_month',omissions),observedAt:observedAt(port)};
    }
    let date:string;
    try{date=resolveAcademyDate(input.date??'today',nowOf(port));}catch(error){throw new HtmlReadInputError(error instanceof Error?error.message:'date_invalid');}
    const weekReport=await read(date);
    return {status:'observed' as const,mode:'week' as const,weekReport,emptyFieldCount:weekReport.fields.filter(f=>f.value==='').length,
      coverage:coverageNotice('one_week_page',omissions),observedAt:observedAt(port)};
  });
}

// ---- academy_textbook_catalog_get -------------------------------------------------------------------------------------
export const textbookCatalogGetSchema=z.object({
  book:z.string().trim().min(1).max(200).optional(),unit:z.string().trim().regex(/^\d{1,2}(?:-\d{1,2}){0,2}$/).optional(),
  query:z.string().trim().min(1).max(200).optional(),
  schoolLevel:z.enum(['elementary','middle','high']).optional(),
  documentKind:z.enum(['sample','answer','repair','daily','other','all']).optional(),
  downloadDocumentRef:z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type TextbookCatalogGetInput=z.infer<typeof textbookCatalogGetSchema>;
export const textbookCatalogGetDescription='Textbook units and PDF catalog. book (+unit): units, pages, chapter assessments and the structure (대단원-중단원-소단원, sections, the code of each source) from pinned data, no LMS request. query, schoolLevel, documentKind: the LMS answer/sample PDF catalog. downloadDocumentRef: save one observed PDF (owner side). Every member is optional and combinable.';
const MAX_CATALOG_ENTRIES=100;
export async function textbookCatalogGet(rawInput:unknown,port:HtmlReadPort){
  return guardedHtmlRead(['pinned_toc','GaStudyAnswer'],async()=>{
    const input=textbookCatalogGetSchema.parse(rawInput);
    const omissions:string[]=[];
    const wantsCatalog=input.query!==undefined||input.schoolLevel!==undefined||input.documentKind!==undefined||input.downloadDocumentRef!==undefined||input.book===undefined;
    const toc=input.book!==undefined?lookupTextbookToc(input.book,input.unit):undefined;
    if(!wantsCatalog)
      return {status:'observed' as const,toc,coverage:coverageNotice('pinned_toc_only',toc&&toc.status==='not_found'?['book_not_in_pinned_toc']:[]),sourceRequests:0,observedAt:observedAt(port)};
    let schoolLevel:TextbookSchoolLevel=input.schoolLevel??'middle';
    let catalog;
    if(input.downloadDocumentRef!==undefined&&input.schoolLevel===undefined){
      for(const level of TEXTBOOK_SCHOOL_LEVELS){
        const levelPath=TEXTBOOK_CATALOG_PATH+(level==='middle'?'':'&grade='+level);
        const candidate=parseTextbookCatalog(await fetchHtmlReadPage(port,{path:levelPath,method:'GET'}),port.parseHtml,level);
        if(candidate.entries.some(e=>e.documentRef===input.downloadDocumentRef)){
          schoolLevel=level;catalog=candidate;break;
        }
      }
      if(!catalog)throw Object.assign(Error('textbook_pdf_not_in_current_catalog'),{});
    }else{
      const path=TEXTBOOK_CATALOG_PATH+(schoolLevel==='middle'?'':'&grade='+schoolLevel);
      catalog=parseTextbookCatalog(await fetchHtmlReadPage(port,{path,method:'GET'}),port.parseHtml,schoolLevel);
    }
    const kind=input.documentKind??'all';
    const needle=input.query?.toLocaleLowerCase();
    const matched=catalog.entries.filter(e=>(kind==='all'||e.kind===kind)&&(!needle||[e.filename,...e.sourceLabels].some(s=>s.toLocaleLowerCase().includes(needle))));
    let downloadedPdf:Record<string,unknown>|undefined;
    if(input.downloadDocumentRef!==undefined){
      const entry=catalog.entries.find(e=>e.documentRef===input.downloadDocumentRef);
      if(!entry)throw Object.assign(Error('textbook_pdf_not_in_current_catalog'),{});
      if(!port.downloadTextbookPdf)throw Object.assign(Error('textbook_pdf_download_unavailable'),{});
      const saved=await port.downloadTextbookPdf({schoolLevel,documentRef:input.downloadDocumentRef});
      if(saved.documentRef!==entry.documentRef)throw Error('textbook_pdf_identity_rejected');
      downloadedPdf={...saved,kind:entry.kind,sourceUrl:entry.url,sourceLabels:entry.sourceLabels};
    }
    const entries=matched.slice(0,MAX_CATALOG_ENTRIES);
    if(matched.length>entries.length)omissions.push('entries_over_'+MAX_CATALOG_ENTRIES+'_use_query_or_documentKind');
    return {status:'observed' as const,...(toc?{toc}:{}),schoolLevel,entries,totalObservedPdfLinks:catalog.entries.length,totalMatched:matched.length,catalogSha256:catalog.catalogSha256,
      ...(downloadedPdf?{downloadedPdf}:{}),coverage:coverageNotice('all_observed_pdf_links_in_one_catalog_document',omissions,matched.length>entries.length),observedAt:observedAt(port)};
  });
}

// ---- academy_alimtalk_get ---------------------------------------------------------------------------------------------
export const alimtalkGetSchema=z.object({
  studentKey:keySchema.optional(),studentName:nameSchema.optional(),
  startDate:academyDateInputSchema.optional(),endDate:academyDateInputSchema.optional(),
});
export type AlimtalkGetInput=z.infer<typeof alimtalkGetSchema>;
export const alimtalkGetDescription='Read-only Alimtalk (알림톡) send history (AlimtalkServlet?p_process=AlimtalkList). Optional studentKey/studentName and startDate..endDate filter rows. Never sends messages.';
export interface AlimtalkRow {sentAt:string|null;studentName:string|null;templateTitle:string|null;status:string|null;sender:string|null;cells:string[]}
const ALIMTALK_MAX_BYTES=2*1024*1024;
const ALIMTALK_MAX_ROWS=1000;
const ALIMTALK_NO_DATA=/^(?:조회된\s*데이터가\s*없습니다|데이터가\s*없습니다|검색\s*결과가\s*없습니다|내역이\s*없습니다|no\s*data)\.?$/i;
const cleanAlimtalkCell=(raw:string):string=>raw.replace(/https?:\/\/\S+/gi,'').replace(/\b(?:jsessionid|cookie|user_jumin)\s*[=:]\s*\S+/gi,'').replace(/\s+/g,' ').trim().slice(0,500);
export function parseAlimtalkList(html:string,parse:HtmlDomParser):AlimtalkRow[]{
  if(Buffer.byteLength(html,'utf8')>ALIMTALK_MAX_BYTES)throw Error('source_rejected');
  if(isLmsLoginPage(html))throw Error('authentication_required');
  const doc=parse(html,'text/html');
  const tables=[...doc.querySelectorAll('table')];
  if(tables.length===0)throw Error('source_drift');
  const rows:AlimtalkRow[]=[];
  for(const table of tables){
    const trs=[...table.querySelectorAll('tr')];
    for(const tr of trs){
      const tds=[...tr.querySelectorAll('td')];
      if(tds.length===0)continue;
      if(tds.length===1){
        const colspan=Number(tds[0]!.getAttribute('colspan')??'1');
        const txt=cleanAlimtalkCell(tds[0]!.textContent??'');
        if(colspan>1||!txt||ALIMTALK_NO_DATA.test(txt))continue;
      }
      const cells=tds.map(td=>cleanAlimtalkCell(td.textContent??''));
      if(cells.every(c=>!c))continue;
      if(rows.length>=ALIMTALK_MAX_ROWS)throw Error('source_rejected');
      const sentAt=cells.find(c=>/\b20\d{2}[-./]\d{2}[-./]\d{2}\b/.test(c))??null;
      const studentName=cells[1]??null;
      const templateTitle=cells[2]??null;
      const status=cells[3]??null;
      const sender=cells[4]??null;
      rows.push({sentAt,studentName:studentName||null,templateTitle:templateTitle||null,status:status||null,sender:sender||null,cells});
    }
  }
  return rows;
}
export async function alimtalkGet(rawInput:unknown,port:HtmlReadPort){
  return guardedHtmlRead(['AlimtalkServlet'],async()=>{
    const input=alimtalkGetSchema.parse(rawInput);
    const resolve=(v:string)=>{try{return resolveAcademyDate(v,nowOf(port));}catch(error){throw new HtmlReadInputError(error instanceof Error?error.message:'date_invalid');}};
    const startDate=input.startDate!==undefined?resolve(input.startDate):undefined;
    const endDate=input.endDate!==undefined?resolve(input.endDate):undefined;
    if(startDate!==undefined&&endDate!==undefined&&startDate>endDate)throw new HtmlReadInputError('date_range_from_after_to',['startDate','endDate']);
    const omissions:string[]=[];
    const student=await resolveStudentRef(port,input);
    if(student&&student.displayName===null)omissions.push('student_filter_needs_studentName');
    const html=await fetchHtmlReadPage(port,{path:ALIMTALK_PATH+'?p_process=AlimtalkList',method:'GET'});
    let rows=parseAlimtalkList(html,port.parseHtml);
    if(student?.displayName){
      const name=student.displayName;
      rows=rows.filter(r=>r.studentName===name||r.cells.some(c=>c.includes(name)));
    }
    if(startDate!==undefined||endDate!==undefined){
      let undated=0;
      rows=rows.filter(r=>{
        const m=/(20\d{2})[-./](\d{2})[-./](\d{2})/.exec(r.sentAt??'');
        if(!m){undated++;return true;}
        const day=`${m[1]}-${m[2]}-${m[3]}`;
        if(startDate!==undefined&&day<startDate)return false;
        if(endDate!==undefined&&day>endDate)return false;
        return true;
      });
      if(undated>0)omissions.push(`${undated} alimtalk row(s) without a readable date were kept unfiltered`);
    }
    return {status:'observed' as const,...(student?{student}:{}),...(startDate!==undefined||endDate!==undefined?{period:{startDate:startDate??null,endDate:endDate??null}}:{}),
      rows,totalCount:rows.length,coverage:coverageNotice('alimtalk_history_read_only',omissions),observedAt:observedAt(port)};
  });
}

// ---- registration ------------------------------------------------------------------------------------------------------
/** Registers the five tools of this module on a server. `getPort` answers null while no LMS backend is configured. */
export function registerHtmlReadTools(server:McpServer,getPort:()=>HtmlReadPort|null){
  const unavailable=()=>toolResult({...structuredFailure({status:'unavailable',causeClass:'system_error',reasonCode:'lms_backend_not_configured',checked:['lms_backend'],
    nextAction:'Configure the owner LMS backend, then retry.'}),contract:'academy.read-failure/1'});
  const add=<S extends z.ZodType>(name:string,title:string,description:string,inputSchema:S,run:(input:unknown,port:HtmlReadPort)=>Promise<unknown>)=>
    server.registerTool(name,{title,description,inputSchema,annotations:{...readOnlyAnnotations,openWorldHint:true}} as never,(async(input:unknown)=>{
      const port=getPort();return port?toolResult(await run(input,port)):unavailable();
    }) as never);
  add('academy_prestudy_get','Read prestudy records and AI reports',prestudyGetDescription,prestudyGetSchema,prestudyGet);
  add('academy_attendance_get','Read the monthly attendance log',attendanceGetDescription,attendanceGetSchema,attendanceGet);
  add('academy_cism_get','Read the weekly CISM report',cismGetDescription,cismGetSchema,cismGet);
  add('academy_textbook_catalog_get','Read textbook TOC and PDF catalog',textbookCatalogGetDescription,textbookCatalogGetSchema,textbookCatalogGet);
  add('academy_alimtalk_get','Read Alimtalk send history',alimtalkGetDescription,alimtalkGetSchema,alimtalkGet);
}
export type {CoverageNotice};
export {LMS_DIRECT_KEY};
