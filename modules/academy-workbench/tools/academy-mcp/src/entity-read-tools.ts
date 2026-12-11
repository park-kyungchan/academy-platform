/** Direct-API entity read adapters of the rebuilt `academy_operations` surface (specs/academy-mcp/student-history.md SH-R1, SH-R2;
 * lms-reads.md LR-R3; tool-surface.md TS-R4, TS-R5). Each adapter issues only read-classed direct servlet calls
 * (`AcademyHttpClient.callDirectServlet`, `/servlet/controller.*`, never `MobileRedirectServlet`), passes the server's fields through
 * without allowlist stripping (only `user_jumin` and credential-like members are dropped), and answers either
 * `{status:'ok', ..., coverage}` or a `StructuredFailure` (`causeClass`, `reasonCode`, `checked`, `nextAction`).
 * Two reads are outside U1's direct allowlist (`TestPageShowExServlet` `GetLectureList`, `DiagnostManageServlet` `TestResultList`):
 * they are injected readers (`ItemRowSource`, `NewDiagSource`) that U4 wires to the existing qualified client reads. */
import {compactBookReportSummary} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport';
import {decodePaperCode,encodePaperCode,normalizePaperCode} from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode';
import {clinicReadbackFields} from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite';
import {
  COURSE_D_MANAGE_PATH,OBJECT_SELECT_PATH,REG_APP_COMMAND_PATH,TESTPAGE_SELECT_EX_PATH,
} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry';
import {paperNoQualified} from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead';
import {ArchivedBookNoUnrecorded,resolveBookKey,type CourseRow,type LiveBookBinding,type PreResolvedBinding} from './book-key-resolver.ts';
import {dailyRecordEntityGet} from './dailyrecord-entity-read.ts';
import {prestudyGet,type HtmlReadPort} from './html-read-tools.ts';
import {coverageNotice,structuredFailure,type CauseClass,type CoverageNotice,type StructuredFailure} from './read-failure.ts';

/** The one method of `AcademyHttpClient` the adapters use; tests inject a fake. */
export interface DirectReader {
  callDirectServlet(input:{servletPath:string;nameParam:'reqCmd'|'p_process';name:string;method?:'GET'|'POST';params?:Record<string,string>;expectedFormat?:'json'|'enveloped_json'|'html';cookieRequired?:boolean}):Promise<unknown>;
}
export interface NewDiagSource {read(input:{sortDate?:string}):Promise<Record<string,unknown>[]>}
export interface ItemRowSource {lectureList(labels:readonly string[]):Promise<unknown>}
/** The book key sources the owner backend wires for `academy_textbook_results_get` (src/book-key-resolver.ts layers 2 and 3; layers 1 and 4 come from the call and `GetMyCourseList`). */
export interface BookKeyPort {
  /** The live `getTextBookProgress` rows of one student (the backend also records them into the owner cache). */
  live(student:{studentKey:string;studentName:string|null}):Promise<readonly LiveBookBinding[]>;
  cached(studentKey:string):readonly PreResolvedBinding[];
  memory?(student:{studentKey:string;studentName:string|null}):Promise<readonly PreResolvedBinding[]>;
}
export interface EntityReadContext {
  reader:DirectReader;
  books?:BookKeyPort;
  principal:{teacherKey:string;collegeKey:string};
  now?:()=>Date;
  newDiag?:NewDiagSource;
  items?:ItemRowSource;
}
export type EntityOutcome<T extends object>=({status:'ok'}&T)|(StructuredFailure&{candidates?:unknown[]});

export class EntityReadFailure extends Error {
  constructor(readonly failure:StructuredFailure&{candidates?:unknown[]}){super(failure.reasonCode);}
}
function fail(causeClass:CauseClass,reasonCode:string,checked:readonly string[],nextAction:string,candidates?:unknown[]):never{
  throw new EntityReadFailure({...structuredFailure({status:causeClass==='invalid_input'||causeClass==='permission_block'?'refused':'unavailable',causeClass,reasonCode,checked,nextAction}),...(candidates?{candidates}:{})});
}

/** Maps any thrown error of an adapter to a `StructuredFailure`; transport errors become `system_error`, never `policy_denial`. */
export function toEntityFailure(error:unknown,checked:readonly string[]):StructuredFailure&{candidates?:unknown[]}{
  if(error instanceof EntityReadFailure)return error.failure;
  const message=error instanceof Error?error.message:'unknown';
  const name=error instanceof Error?error.constructor.name:'';
  if(name==='StaleSessionError'||message==='authentication_required'||/^direct_(stale_session|http_auth_failure|session_result_code)$/.test(message))
    return structuredFailure({status:'unavailable',causeClass:'system_error',reasonCode:'authentication_required',checked,nextAction:'Re-run once; the owner session is re-established by the bridge.'});
  if(/^(source_envelope_drift|direct_unexpected_content_type)$/.test(message)||error instanceof SyntaxError)
    return structuredFailure({status:'unavailable',causeClass:'parser_drift',reasonCode:error instanceof SyntaxError?'direct_json_drift':message,checked,nextAction:'Report the drift; do not retry unchanged.'});
  if(message==='write_forbidden_direct_read'||message==='direct_mobile_redirect_forbidden')
    return structuredFailure({status:'refused',causeClass:'permission_block',reasonCode:message,checked,nextAction:'This adapter only issues read-classed direct calls.'});
  return structuredFailure({status:'unavailable',causeClass:'system_error',reasonCode:/^[A-Za-z0-9_]{1,80}$/.test(message)?message:'source_read_unavailable',checked,nextAction:'Do not retry unchanged; report the reason code.'});
}
async function guarded<T extends object>(checked:readonly string[],body:()=>Promise<T>):Promise<EntityOutcome<T>>{
  try{return {status:'ok',...await body()};}catch(error){return toEntityFailure(error,checked);}
}

// ---- shared helpers ---------------------------------------------------------------------------------

const SENSITIVE=/^(user_jumin|jsessionid|cookie|set-cookie|password|passwd|userpwd|webuserpass|token|secret)$/i;
/** Lossless pass-through of a direct-API value minus `user_jumin` and credential-like members (TS-R4). */
export function stripSensitive<T>(value:T):T{
  if(Array.isArray(value))return value.map(stripSensitive) as unknown as T;
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value as Record<string,unknown>).filter(([k])=>!SENSITIVE.test(k)).map(([k,v])=>[k,stripSensitive(v)])) as T;
  return value;
}
type Row=Record<string,unknown>;
const rec=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const arr=(v:unknown):Record<string,unknown>[]=>Array.isArray(v)?v.filter(x=>x&&typeof x==='object'&&!Array.isArray(x)) as Record<string,unknown>[]:[];
const keyStr=(v:unknown):string|null=>typeof v==='number'&&Number.isSafeInteger(v)?String(v):typeof v==='string'&&/^[0-9]{1,16}$/.test(v)?v:null;
const KEY=/^[1-9][0-9]{0,15}$/;
const DATE=/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
/** Maps known snake_case members to camelCase and keeps every other member under `extraFields` (nothing is dropped). */
function mapRow(row:Record<string,unknown>,map:Record<string,string>):Record<string,unknown>{
  const out:Record<string,unknown>={},extra:Record<string,unknown>={};
  for(const [k,v] of Object.entries(stripSensitive(row))){if(map[k])out[map[k]!]=v;else extra[k]=v;}
  return Object.keys(extra).length?{...out,extraFields:extra}:out;
}
const seoulDate=(d:Date)=>new Date(d.getTime()+9*3600_000).toISOString().slice(0,10);
const addDays=(date:string,days:number)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400_000).toISOString().slice(0,10);
const validDate=(s:string)=>{if(!DATE.test(s))return false;const t=Date.parse(s+'T00:00:00Z');return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===s;};
function dateOf(ctx:EntityReadContext,value:string|undefined,fallback:string):string{
  const today=seoulDate((ctx.now??(()=>new Date()))());
  if(value===undefined||value==='')return fallback==='today'?today:fallback;
  if(value==='today')return today;
  if(value==='yesterday')return addDays(today,-1);
  if(!validDate(value))fail('invalid_input','invalid_date',['date'],'Use YYYY-MM-DD, "today" or "yesterday".');
  return value;
}
const observedAt=(ctx:EntityReadContext)=>(ctx.now??(()=>new Date()))().toISOString();

async function direct(ctx:EntityReadContext,servletPath:string,nameParam:'reqCmd'|'p_process',name:string,params:Record<string,string>,okValues:readonly string[]=['OK','ok']):Promise<Record<string,unknown>>{
  const answer=rec(await ctx.reader.callDirectServlet({servletPath,nameParam,name,method:'POST',params,expectedFormat:'json'}));
  const result=answer.result;
  if(typeof result!=='string'||!okValues.includes(result))fail('parser_drift','direct_result_not_ok',[name],'Report the drift; the server answered a non-OK result.');
  return answer;
}
const rosterOf=async(ctx:EntityReadContext,opts:{teacherKey?:string;branchWide?:boolean}={})=>arr((await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','getStudentList',{pri_no:opts.teacherKey??ctx.principal.teacherKey,clg_no:ctx.principal.collegeKey,search_type:opts.branchWide?'1':'0'})).student_list);

// ---- student resolution (SH-R1, F01: no roster pre-gate) ---------------------------------------------

export interface StudentSelector {studentKey?:string;studentName?:string}
export interface ResolvedStudent {studentKey:string;studentName:string|null;onRoster:boolean;source:'roster'|'name_search'|'explicit_key'}
export async function resolveStudent(ctx:EntityReadContext,input:StudentSelector,rosterOpts:{teacherKey?:string;branchWide?:boolean}={}):Promise<ResolvedStudent>{
  const {studentKey,studentName}=input;
  if(studentKey===undefined&&(studentName===undefined||studentName===''))fail('invalid_input','student_selector_required',['studentKey','studentName'],'Pass studentKey, studentName or both.');
  if(studentKey!==undefined&&!KEY.test(studentKey))fail('invalid_input','student_key_invalid',['studentKey'],'studentKey is a decimal LMS key.');
  const roster=await rosterOf(ctx,rosterOpts);
  const byKey=studentKey===undefined?undefined:roster.find(r=>keyStr(r.user_key)===studentKey);
  if(studentKey!==undefined){
    const name=typeof byKey?.user_name==='string'?byKey.user_name:null;
    if(studentName&&name&&name!==studentName)fail('invalid_input','student_key_name_conflict',['getStudentList'],'studentKey and studentName name different students; pass one or fix the pair.');
    return {studentKey,studentName:name??studentName??null,onRoster:!!byKey,source:byKey?'roster':'explicit_key'};
  }
  const matches=roster.filter(r=>r.user_name===studentName);
  if(matches.length===1)return {studentKey:keyStr(matches[0]!.user_key)!,studentName:studentName!,onRoster:true,source:'roster'};
  if(matches.length>1)fail('invalid_input','student_name_ambiguous',['getStudentList'],'Several roster students share this name; pass studentKey.',matches.map(m=>({studentKey:keyStr(m.user_key)})));
  const found=arr((await direct(ctx,OBJECT_SELECT_PATH,'reqCmd','getStudentList',{studentName:studentName!})).student_list).filter(r=>r.student_name===studentName);
  if(found.length===1&&keyStr(found[0]!.pri_no))return {studentKey:keyStr(found[0]!.pri_no)!,studentName:studentName!,onRoster:false,source:'name_search'};
  if(found.length>1)fail('invalid_input','student_name_ambiguous',['getStudentList','ObjectSelectServlet.getStudentList'],'Several students share this name; pass studentKey.',found.map(m=>({studentKey:keyStr(m.pri_no),className:m.cls_name})));
  return fail('no_data','student_not_found',['RegAppCommandServlet.getStudentList','ObjectSelectServlet.getStudentList'],'Check the spelling or pass studentKey.');
}

// ---- academy_student_get ------------------------------------------------------------------------------

export interface StudentGetInput extends StudentSelector {courseKey?:string;includeUnits?:boolean;teacherKey?:string;branchWide?:boolean;includeReserved?:boolean}
const COURSE_MAP={course_key:'courseKey',user_course_key:'userCourseKey',course_name:'courseName',course_status:'courseStatus',teacher_pri_no:'teacherKey',teacher_name:'teacherName',grade_no:'gradeNo',regist_datetime:'registDatetime',last_sunit_key:'lastUnitKey'};
const MAX_UNIT_COURSES=8;
export function readStudentGet(ctx:EntityReadContext,input:StudentGetInput){
  const checked=['RegAppCommandServlet.getStudentList','ObjectSelectServlet.getStudentList','GetTodayClassStudentList','GetReservedStudentList','GetMyCourseList','getUserWorkBookList','GetStudentClassStatusList','GetMyCourseUnitList'];
  return guarded(checked,async()=>{
    if(input.courseKey!==undefined&&!KEY.test(input.courseKey))fail('invalid_input','course_key_invalid',['courseKey'],'courseKey is a decimal LMS key.');
    if(input.teacherKey!==undefined&&!KEY.test(input.teacherKey))fail('invalid_input','teacher_key_invalid',['teacherKey'],'teacherKey is a decimal LMS key.');
    const targetTeacher=input.teacherKey??ctx.principal.teacherKey;
    const branchWide=input.branchWide===true;
    const includeReserved=input.includeReserved===true;
    const today:Row[]=await (async()=>{
      const answer=await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetTodayClassStudentList',{teacher_pri_no:targetTeacher,clg_no:ctx.principal.collegeKey,user_id:targetTeacher});
      return arr(answer.total_today_student_list).flatMap(g=>arr(g.today_class_student_list).map(s=>stripSensitive({...s,groupName:s.group_name})));
    })();
    let reservedStudents:Row[]|undefined;
    if(includeReserved){
      const reservedAnswer=await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetReservedStudentList',{tutor_pri_no:targetTeacher});
      reservedStudents=arr(reservedAnswer.reserved_student_list??reservedAnswer.student_list??rec(reservedAnswer.data).reserved_student_list).map(r=>stripSensitive(r));
    }
    if(input.studentKey===undefined&&!input.studentName){
      const roster=(await rosterOf(ctx,{teacherKey:targetTeacher,branchWide})).map(r=>stripSensitive(r));
      return {students:roster,totalCount:roster.length,teacherKey:targetTeacher,branchWide,todayClass:today,...(reservedStudents!==undefined?{reservedStudents}:{}),observedAt:observedAt(ctx),coverage:coverageNotice(branchWide?'branch-wide roster and today class queue':'teacher roster and today class queue')};
    }
    const student=await resolveStudent(ctx,input,{teacherKey:targetTeacher,branchWide});
    const sk=student.studentKey,clg=ctx.principal.collegeKey;
    const courseAnswer=rec((await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetMyCourseList',{student_pri_no:sk,clg_no:clg})).data);
    const teachers:Row[]=arr(courseAnswer.teacher_list).map(t=>({...mapRow(t,{teacher_pri_no:'teacherKey',teacher_name:'teacherName'}),isLoggedInTeacher:keyStr(t.teacher_pri_no)===ctx.principal.teacherKey}));
    const courses:Row[]=arr(courseAnswer.course_list).map(c=>({...mapRow(c,COURSE_MAP),isLoggedInTeacher:keyStr(c.teacher_pri_no)===ctx.principal.teacherKey}));
    const workbooks=arr((await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','getUserWorkBookList',{pri_no:sk,clg_no:clg})).workbook_list).map(w=>mapRow(w,{book_code:'bookCode',book_name:'bookName',version_code:'versionCode',grade:'grade',term:'term',level_type:'levelType'}));
    const classStatus=arr((await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetStudentClassStatusList',{student_pri_no:sk,clg_no:clg})).student_class_status_list).map(r=>stripSensitive(r));
    const omitted:string[]=[];
    let courseUnits:Record<string,unknown>[]|undefined;
    if(input.includeUnits||input.courseKey){
      let targets=courses.filter(c=>input.courseKey?String(c.courseKey)===input.courseKey:true);
      if(input.courseKey&&targets.length===0)fail('no_data','course_not_found',['GetMyCourseList'],'courseKey is not one of the student\'s courses; read academy_student_get without courseKey.');
      if(targets.length>MAX_UNIT_COURSES){omitted.push(`course units of ${targets.length-MAX_UNIT_COURSES} courses beyond the first ${MAX_UNIT_COURSES}`);targets=targets.slice(0,MAX_UNIT_COURSES);}
      courseUnits=[];
      for(const c of targets){
        const ck=keyStr(c.courseKey),uck=keyStr(c.userCourseKey);
        if(!ck||!uck){omitted.push('course units of a course without courseKey/userCourseKey');continue;}
        const units=await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetMyCourseUnitList',{student_pri_no:sk,clg_no:clg,course_key:ck,user_course_key:uck});
        const last=await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','getCourseLastInfo',{student_pri_no:sk,course_key:ck,user_course_key:uck});
        courseUnits.push(stripSensitive({courseKey:ck,userCourseKey:uck,reservedStatus:units.reserved_status,reservedSeq:units.reserved_seq,userSunitList:rec(units.data).user_sunit_list??[],userStepList:rec(units.data).user_step_list??[],lastUnitKey:last.last_sunit_key}));
      }
    }
    return {student,teachers,priorTeachers:teachers.filter(t=>!t.isLoggedInTeacher),courses,workbooks,classStatus,...(courseUnits?{courseUnits}:{}),todayClass:today.filter(s=>keyStr(s.student_pri_no)===sk),...(reservedStudents!==undefined?{reservedStudents:reservedStudents.filter(s=>[s.student_pri_no,s.pri_no,s.user_key].some(v=>keyStr(v)===sk))}:{}),observedAt:observedAt(ctx),
      coverage:coverageNotice('student enrollment, books and class status (active and completed courses)',omitted)};
  });
}

// ---- academy_textbook_results_get ---------------------------------------------------------------------

export interface TextbookResultsInput extends StudentSelector {bookLabel?:string;courseKey?:string;bookNo?:string;sourceTitles?:string[];unitCode?:string;sectionKind?:string;preResolvedBindings?:readonly PreResolvedBinding[]}
/** Sections read in detail when no filter narrows the list (one `getStudyResultSingleTestingSingleUser` each); a filtered call reads every match up to `MAX_FILTERED_SECTION_DETAILS`. A cut is always named in `coverage.omissions`. */
export const MAX_SECTION_DETAILS=20;
export const MAX_FILTERED_SECTION_DETAILS=64;
export const MAX_BATCH_SECTIONS=10;
export const normalizeBatchTitle=(title:unknown):string=>typeof title==='string'?title.trim().replace(/\s+/g,' '):'';

/** `[sectionKind] ([가우스] )?<대단원>(-<소단원>)? <title>` of a textbook section title (measured: `[필수예제] [가우스] 4-5 ...`, `[유형다지기] 4-4 ...`, `[대단원총괄평가] [가우스] 4 ...`). */
const SECTION_TITLE=/^\s*\[([^\]]+)\]\s*(?:\[[^\]]+\]\s*)?([0-9]{1,3})(?:-([0-9]{1,3}))?(?=\s|$)/;
export function parseSectionTitle(title:unknown):{sectionKind:string;unit:string;subunit:string|null;unitCode:string}|null{
  if(typeof title!=='string')return null;
  const m=SECTION_TITLE.exec(title);
  return m?{sectionKind:m[1]!.trim(),unit:m[2]!,subunit:m[3]??null,unitCode:m[3]?`${m[2]}-${m[3]}`:m[2]!}:null;
}
/** A unit filter `4` matches 대단원 4 (every 소단원 and the 대단원 assessment); `4-5` matches 소단원 4-5 only. */
const unitCodeMatches=(parsed:{unit:string;unitCode:string},filter:string)=>filter.includes('-')?parsed.unitCode===filter:parsed.unit===filter;
const UNIT_CODE=/^[0-9]{1,3}(?:-[0-9]{1,3}){0,2}$/;
/** The DailyTest title code: elementary `([발전] )?<권>-<대단원>-<소단원> ...`, middle `<대단원>-<소단원> ...` or `<대단원> ...`. */
const DAILYTEST_CODE=/^\s*(?:\[[^\]]+\]\s*)*([0-9]{1,3}(?:-[0-9]{1,3}){0,2})(?=\s|$)/;
export function dailyTestUnitMatches(title:unknown,filter:string):boolean{
  if(typeof title!=='string')return false;
  const m=DAILYTEST_CODE.exec(title);
  if(!m)return false;
  const parts=m[1]!.split('-'),full=m[1]!;
  if(full===filter)return true;
  if(parts.length===3)return parts.slice(1).join('-')===filter||parts[1]===filter;   // elementary: the first number is the volume
  return !filter.includes('-')&&parts[0]===filter;
}

/** `difficulty` of an item row as a number (the LMS sends a number; a numeric string is converted, anything else is kept as sent). */
function numericDifficulty(row:Record<string,unknown>):Record<string,unknown>{
  const d=row.difficulty;
  return typeof d==='string'&&/^\d{1,3}(?:\.\d{1,3})?$/.test(d.trim())?{...row,difficulty:Number(d)}:row;
}

/** Wrong items are the ordinals whose `scoring_result` is `X`; `O` is correct; any other value is listed in `unscoredItems` and never counted as correct or wrong (assessmentReadProtocol.ts, academyReadProtocol.ts). */
export function classifyScoring(items:readonly Record<string,unknown>[]){
  const wrongItems:Record<string,unknown>[]=[],unscoredItems:Record<string,unknown>[]=[];
  let correctCount=0;
  for(const item of items){
    const ref={ordinal:item.ordinal,lectureKey:item.lectureKey??null,outerLectureKey:item.outerLectureKey??null};
    if(item.scoring==='X')wrongItems.push(ref);
    else if(item.scoring==='O')correctCount++;
    else unscoredItems.push({...ref,scoring:item.scoring??null});
  }
  return {wrongItems,unscoredItems,wrongCount:wrongItems.length,correctCount,itemCount:items.length,clinicEligible:wrongItems.length>0};
}

export function readTextbookResults(ctx:EntityReadContext,input:TextbookResultsInput){
  const checked=['GetMyCourseList','getTextBookProgress','getUserWorkBookList','TestpageSelectExServlet.getWrongAnswerNoteResult','getStudyResultMultiTestingMultiUser','getStudyResultSingleTestingSingleUser'];
  return guarded(checked,async()=>{
    const student=await resolveStudent(ctx,input);
    const sk=student.studentKey;
    if(input.unitCode!==undefined&&!UNIT_CODE.test(input.unitCode))fail('invalid_input','unit_code_invalid',['unitCode'],'unitCode is a unit number such as "4" or "4-5".');
    const courseAnswer=rec((await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetMyCourseList',{student_pri_no:sk,clg_no:ctx.principal.collegeKey})).data);
    const courses:Row[]=arr(courseAnswer.course_list).map(c=>mapRow(c,COURSE_MAP));
    const workbooks=arr((await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','getUserWorkBookList',{pri_no:sk,clg_no:ctx.principal.collegeKey})).workbook_list).map(w=>mapRow(w,{book_code:'bookCode',book_name:'bookName',version_code:'versionCode',grade:'grade',term:'term',level_type:'levelType'}));
    if(input.bookNo!==undefined&&!KEY.test(input.bookNo))fail('invalid_input','book_no_invalid',['bookNo'],'bookNo is a decimal LMS key.');
    if(input.courseKey!==undefined&&!KEY.test(input.courseKey))fail('invalid_input','course_key_invalid',['courseKey'],'courseKey is a decimal LMS key.');
    let courseKey=input.courseKey,bookNo=input.bookNo,bookLabel:string|null=input.bookLabel??null,bindingSource='explicit_keys';
    const needsKeys=!(input.courseKey&&input.bookNo);
    if(needsKeys&&ctx.books&&(input.bookLabel||input.courseKey)){
      // PC-R2: explicit keys, the live getTextBookProgress rows and the owner cache, the bridge's bindings, then GetMyCourseList.
      const books=ctx.books,who={studentKey:sk,studentName:student.studentName};
      const courseRows:CourseRow[]=courses.filter(c=>keyStr(c.courseKey)).map(c=>({courseKey:String(c.courseKey),courseName:String(c.courseName??''),courseStatus:String(c.courseStatus??'')}));
      let choice:Awaited<ReturnType<typeof resolveBookKey>>;
      try{
        const live=(await books.live(who)).filter(b=>b.studentKey===sk);
        choice=await resolveBookKey({bookLabel:input.bookLabel,explicit:input.courseKey?{courseKey:input.courseKey,bookNo:input.bookNo}:null,live},
          {cached:books.cached(sk),preResolved:input.preResolvedBindings??[],...(books.memory?{memory:()=>books.memory!(who)}:{}),courses:async()=>courseRows});
      }catch(error){
        if(error instanceof ArchivedBookNoUnrecorded)return fail('no_data','archived_book_no_unrecorded',[...error.checked],error.nextAction,courses.filter(c=>String(c.courseKey)===error.courseKey));
        const message=error instanceof Error?error.message:'';
        if(message==='historical_binding_missing'||message==='historical_binding_ambiguous')
          return fail('no_data',message,checked.slice(0,3),'Pass courseKey and bookNo, or a bookLabel that names one of the student\'s books; candidates list the courses.',courses);
        throw error;
      }
      if(choice.kind==='interview')fail('no_data','book_selection_required',checked.slice(0,3),'Several books match; pass one candidate\'s bookLabel, or its courseKey and bookNo.',choice.candidates);
      if(choice.kind==='live'){courseKey=choice.binding.courseKey;bookNo=choice.binding.bookNo;bookLabel=choice.binding.bookLabel;bindingSource='live_getTextBookProgress';}
      else{courseKey=choice.courseKey;bookNo=choice.bookNo;bookLabel=choice.label??bookLabel;bindingSource=choice.source;}
    }else if(!courseKey&&input.bookLabel){
      const label=input.bookLabel.toLowerCase();
      const hits=courses.filter(c=>typeof c.courseName==='string'&&c.courseName.toLowerCase().includes(label));
      const keys=[...new Set(hits.map(c=>String(c.courseKey)))];
      if(keys.length===1)courseKey=keys[0];
      else fail('no_data',keys.length?'book_label_ambiguous':'book_label_unmatched',checked.slice(0,3),'Pass courseKey (and bookNo) from candidates.',keys.length?hits:courses);
    }
    if(!courseKey)fail('invalid_input','course_key_or_book_label_required',['courseKey','bookLabel'],'Pass courseKey or bookLabel; candidates list the student\'s courses.',courses);
    if(!bookNo)fail('no_data','book_no_unresolved',checked.slice(0,3),'GetMyCourseList and getUserWorkBookList carry no numeric bookNo; supply bookNo with courseKey.',courses.filter(c=>String(c.courseKey)===courseKey));
    const note=rec(await direct(ctx,TESTPAGE_SELECT_EX_PATH,'p_process','getWrongAnswerNoteResult',{answerNoteResult:JSON.stringify({courseKeyList:[courseKey],bookNoList:[bookNo],userKeyList:[sk]})}));
    const allRows=arr(note.noteResultList).map(r=>stripSensitive(r));
    let rows=allRows;
    const omitted:string[]=[];
    const filtered=!!(input.sourceTitles?.length||input.unitCode!==undefined||input.sectionKind!==undefined);
    if(input.sourceTitles?.length)rows=rows.filter(r=>input.sourceTitles!.includes(String(r.testing_name)));
    if(input.unitCode!==undefined||input.sectionKind!==undefined){
      const before=rows.length;
      rows=rows.filter(r=>{
        const parsed=parseSectionTitle(r.testing_name);
        return !!parsed&&(input.unitCode===undefined||unitCodeMatches(parsed,input.unitCode))&&(input.sectionKind===undefined||parsed.sectionKind===input.sectionKind);
      });
      const unparsed=allRows.filter(r=>parseSectionTitle(r.testing_name)===null).length;
      if(unparsed)omitted.push(`${unparsed} wrong-note row(s) whose title does not follow "[sectionKind] <대단원>(-<소단원>) ..." cannot match unitCode/sectionKind`);
      if(before!==rows.length&&rows.length===0)omitted.push('no section matches unitCode/sectionKind');
    }
    const limit=filtered?MAX_FILTERED_SECTION_DETAILS:MAX_SECTION_DETAILS;
    const sections:Record<string,unknown>[]=new Array(rows.length);
    const eligible:{index:number;row:Row;testingNo:string;base:Record<string,unknown>}[]=[];
    for(const [index,row] of rows.entries()){
      const testingNo=keyStr(row.testing_no);
      const parsed=parseSectionTitle(row.testing_name);
      const base={sourceTitle:row.testing_name,testingNo:row.testing_no,paperNo:row.p_no,applyDate:row.apply_date,clsNo:row.cls_no,name:row.name,sectionKind:parsed?.sectionKind??null,unitCode:parsed?.unitCode??null,row};
      if(!testingNo||index>=limit){if(testingNo)omitted.push(`score detail of section ${String(row.testing_no)} (beyond the first ${limit} ${filtered?'matching':'unfiltered'} sections; narrow with sourceTitles, unitCode or sectionKind)`);sections[index]=base;continue;}
      eligible.push({index,row,testingNo,base});
    }
    const isAuthOrWriteError=(error:unknown):boolean=>{
      const message=error instanceof Error?error.message:'';
      const name=error instanceof Error?error.constructor.name:'';
      return name==='StaleSessionError'||message==='authentication_required'||/^direct_(stale_session|http_auth_failure|session_result_code)$/.test(message)||message==='write_forbidden_direct_read'||message==='direct_mobile_redirect_forbidden';
    };
    const buildSection=(base:Record<string,unknown>,print:Row|undefined)=>{
      const items=arr(print?.exam_list).map(e=>numericDifficulty(mapRow(e,{exam_no:'ordinal',scoring_result:'scoring',pat_name:'patName',lecture_key:'lectureKey',outer_lecture_key:'outerLectureKey',difficulty:'difficulty'})));
      return {...base,score:print?.score,items,...classifyScoring(items),printMeta:print?Object.fromEntries(Object.entries(stripSensitive(print)).filter(([k])=>k!=='exam_list')):undefined};
    };
    const readSingle=async(entry:{index:number;testingNo:string;base:Record<string,unknown>})=>{
      const view=clinicReadbackFields({studentKey:sk,testingNo:entry.testingNo});
      const detail=rec(await direct(ctx,TESTPAGE_SELECT_EX_PATH,'p_process','getStudyResultSingleTestingSingleUser',{condition:view.condition!}));
      sections[entry.index]=buildSection(entry.base,arr(detail.print_list)[0]);
    };
    for(let chunkIndex=0;chunkIndex*MAX_BATCH_SECTIONS<eligible.length;chunkIndex++){
      const chunk=eligible.slice(chunkIndex*MAX_BATCH_SECTIONS,(chunkIndex+1)*MAX_BATCH_SECTIONS);
      if(chunk.length===1){await readSingle(chunk[0]!);continue;}
      const titles=chunk.map(e=>normalizeBatchTitle(e.row.testing_name));
      if(titles.some(t=>!t)||new Set(titles).size!==chunk.length){
        omitted.push(`batch_ox_fallback:duplicate_or_missing_title:chunk_${chunkIndex}`);
        for(const entry of chunk)await readSingle(entry);
        continue;
      }
      let fallbackReason:string|null=null;
      try{
        const condition=JSON.stringify({score:{create:1},incorrect:{create:0},similar:{create:0},advance:{create:0},report:{create:0},user_list:[{pri_no:Number(sk),student_name:'',testing_list:chunk.map(e=>({testing_no:Number(e.testingNo)}))}]});
        const detail=rec(await direct(ctx,TESTPAGE_SELECT_EX_PATH,'p_process','getStudyResultMultiTestingMultiUser',{condition}));
        const prints=arr(detail.print_list);
        if(prints.length!==chunk.length)fallbackReason='count_mismatch';
        else{
          const byTitle=new Map<string,Row>();
          for(const p of prints){
            if(p.pri_no!==undefined&&keyStr(p.pri_no)!==sk){fallbackReason='student_mismatch';break;}
            const pt=normalizeBatchTitle(p.examset_title);
            if(!pt||byTitle.has(pt)){fallbackReason='title_mismatch';break;}
            byTitle.set(pt,p);
          }
          if(!fallbackReason){
            if(titles.some(t=>!byTitle.has(t)))fallbackReason='title_mismatch';
            else{
              for(let i=0;i<chunk.length;i++)sections[chunk[i]!.index]=buildSection(chunk[i]!.base,byTitle.get(titles[i]!));
            }
          }
        }
      }catch(error){
        if(isAuthOrWriteError(error))throw error;
        fallbackReason='batch_error';
      }
      if(fallbackReason){
        omitted.push(`batch_ox_fallback:${fallbackReason}:chunk_${chunkIndex}`);
        for(const entry of chunk)await readSingle(entry);
      }
    }
    if(rows.length===0&&!omitted.length)omitted.push('no wrong-note rows for this course/book/student');
    return {student,selectedBook:{courseKey,bookNo,bookLabel,bindingSource},books:{courses,workbooks},wrongNoteRows:rows,sections,observedAt:observedAt(ctx),
      coverage:coverageNotice('wrong-note attempts of one exact course/book/student; wrongItems are the O/X "X" ordinals, unscoredItems any other scoring value',omitted)};
  });
}

// ---- academy_assessment_results_get -------------------------------------------------------------------

export const ASSESSMENT_TEST_TYPES=['all','da','fa','na','dailytest','new_diag'] as const;
export type AssessmentTestType=typeof ASSESSMENT_TEST_TYPES[number];
/** `ass_no` of the DA, FA and NA families (lmsScheduleRead.ts STUDENT_TEST_FAMILIES); DailyTest rows come from `appTestingList`. */
export const ASS_NO_BY_TYPE:Readonly<Record<'da'|'fa'|'na',string>>={da:'1000',fa:'1001',na:'1002'};
/** A DailyTest row of `appTestingList`: not a DA, FA or NA row (`ass_no` 1000, 1001, 1002) and an `ass_name` that names a daily test (`DailyTest`/`Daily Test`/`daily`, whole-word `DT`, or 데일리). */
const DAILYTEST_NAME=/(?<![A-Za-z])(?:daily(?:[\s_-]*test)?|dt)(?![A-Za-z])|데일리/i;
export function isDailyTestRow(row:Record<string,unknown>):boolean{
  return String(row.assNo)==='1005'||(!Object.values(ASS_NO_BY_TYPE).includes(String(row.assNo))&&DAILYTEST_NAME.test(String(row.assName??'')));
}
export interface AssessmentResultsInput extends StudentSelector {startDate?:string;endDate?:string;testType?:AssessmentTestType;sortDate?:string;testingNo?:string;paperNo?:string;unitCode?:string;teacherKey?:string;includeAnswers?:boolean}
const EXAM_MAP={ass_no:'assNo',p_no:'paperNo',testing_no:'testingNo',testing_name:'testingName',apply_date:'applyDate',score:'score',exam_play_type:'examPlayType',pri_no:'studentKey'};
const APP_MAP={date:'applyDate',teacher_name:'teacherName',cls_name:'className',subject_name:'subjectName',ass_no:'assNo',ass_name:'assName',grade_no:'gradeNo',score:'score',questions:'questions',o_questions:'oQuestions',s_questions:'sQuestions',apply_flg:'applyFlg',exam_play_type:'examPlayType',p_no:'paperNo',testing_no:'testingNo',testing_name:'testingName'};
export function readAssessmentResults(ctx:EntityReadContext,input:AssessmentResultsInput){
  const checked=['getStudentExamResult','appTestingList','actTestingSearchList','actTestingResultDetail','appTestingAnswerInfo','DiagnostManageServlet.TestResultList'];
  return guarded(checked,async()=>{
    const testType=input.testType??'all';
    if(!(ASSESSMENT_TEST_TYPES as readonly string[]).includes(testType))fail('invalid_input','test_type_invalid',['testType'],`testType is one of ${ASSESSMENT_TEST_TYPES.join(', ')}.`);
    if(input.teacherKey!==undefined&&!KEY.test(input.teacherKey))fail('invalid_input','teacher_key_invalid',['teacherKey'],'teacherKey is a decimal LMS key.');
    const targetTeacher=input.teacherKey??ctx.principal.teacherKey;
    const endDate=dateOf(ctx,input.endDate,'today');
    const startDate=dateOf(ctx,input.startDate,addDays(endDate,-90));
    if(startDate>endDate)fail('invalid_input','date_range_inverted',['startDate','endDate'],'startDate must not be after endDate.');
    const omitted:string[]=[];
    let newDiag:Record<string,unknown>[]|undefined;
    const hasStudent=input.studentKey!==undefined||!!input.studentName;
    const student=hasStudent?await resolveStudent(ctx,input,{teacherKey:targetTeacher}):undefined;
    if(testType==='new_diag'||(testType==='all'&&ctx.newDiag)){
      if(!ctx.newDiag){
        if(testType==='new_diag')fail('system_error','new_diag_reader_unavailable',['DiagnostManageServlet.TestResultList'],'The HTML-only new_diag reader is not wired in this runtime.');
      }else{
        try{
          let diag=await ctx.newDiag.read({sortDate:input.sortDate});
          if(student?.studentName)diag=diag.filter(r=>[r.studentName,r.student_name,r.name].includes(student.studentName)||[r.studentKey,r.student_key,r.pri_no].map(keyStr).includes(student.studentKey));
          if(testType==='new_diag')return {student,period:{startDate,endDate},results:[],newDiag:diag.map(stripSensitive),totalCount:diag.length,observedAt:observedAt(ctx),coverage:coverageNotice('new student diagnosis results (HTML-only TestResultList)',diag.length?[]:['no new_diag rows'])};
          newDiag=diag.map(stripSensitive);
        }catch(error){
          if(testType==='new_diag')throw error;
          omitted.push('new_diag rows (reader failed)');
        }
      }
    }
    const merged=new Map<string,Record<string,unknown>>();
    const mergeRow=(row:Record<string,unknown>,source:string)=>{
      const id=`${String(row.testingNo)}:${String(row.paperNo)}`;
      const prev=merged.get(id);
      merged.set(id,prev?{...prev,...Object.fromEntries(Object.entries(row).filter(([k,v])=>v!==undefined&&(k!=='score'||prev.score===undefined))),sources:[...(prev.sources as string[]),source]}:{...row,sources:[source]});
    };
    if(student){
      const assList=testType==='da'||testType==='fa'||testType==='na'?ASS_NO_BY_TYPE[testType]:testType==='dailytest'?'1005':'1000,1001,1002,1005';
      const exam=await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','getStudentExamResult',{teacher_pri_no:targetTeacher,clg_no:ctx.principal.collegeKey,student_pri_no:student.studentKey,ass_no_list:assList,start_date:startDate,end_date:endDate});
      for(const r of arr(exam.exam_result_list)){
        if(['da','fa','na'].includes(testType)&&String(r.ass_no)!==ASS_NO_BY_TYPE[testType as 'da'|'fa'|'na'])continue;
        if(testType==='dailytest'&&String(r.ass_no)!=='1005')continue;
        mergeRow(mapRow(r,EXAM_MAP),'getStudentExamResult');
      }
      const app=await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','appTestingList',{pri_no:student.studentKey,date:startDate});
      const appData=rec(app.data);
      let appUndated=0;
      for(const r of arr(appData.testing_list)){
        const row=mapRow(r,APP_MAP);
        // MJ-4: the rows of the period only (`date` is the lower bound of the one list the server answers); a row without a readable date cannot be placed and is kept, said below.
        const day=/^(\d{4}-\d{2}-\d{2})/.exec(String(row.applyDate??''))?.[1];
        if(day!==undefined&&(day<startDate||day>endDate))continue;
        if(day===undefined)appUndated++;
        if(testType==='dailytest'&&!isDailyTestRow(row))continue;
        if(['da','fa','na'].includes(testType)&&String(row.assNo)!==ASS_NO_BY_TYPE[testType as 'da'|'fa'|'na'])continue;
        mergeRow(row,'appTestingList');
      }
      // The list has no paging argument (`reqCmd`, `pri_no`, `date` only): it is complete unless the answer itself says rows are missing or a row cannot be placed in the period.
      if(appUndated)omitted.push(`${appUndated} appTestingList row(s) without a readable date were kept unfiltered; the period ${startDate}..${endDate} is not guaranteed for them`);
      const claimed=[appData.total,appData.total_count,appData.totalCount].map(v=>typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):undefined).find(v=>v!==undefined);
      if((claimed!==undefined&&claimed>arr(appData.testing_list).length)||appData.has_more===true||appData.hasMore===true||(typeof appData.next_page==='number'&&appData.next_page>0))
        omitted.push(`appTestingList answered ${arr(appData.testing_list).length} row(s) and says more exist (no paging argument is available); narrow startDate`);
    }else omitted.push('student-scoped results (no student given)');
    const search=await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','actTestingSearchList',{pri_no:targetTeacher,clg_no:ctx.principal.collegeKey,ass_no:testType==='da'||testType==='fa'||testType==='na'?ASS_NO_BY_TYPE[testType]:testType==='dailytest'?'1005':'',test_type:'',grade_no:'',start_date:startDate,end_date:endDate,test_name:''});
    const teacherTestings=arr(search.testing_result_list).map(r=>mapRow(r,{p_no:'paperNo',testing_no:'testingNo',testing_name:'testingName',grade_name:'gradeName',hang_date:'hangDate',ass_no:'assNo',test_type:'testType',apply_member:'applyMember',total_member:'totalMember',marking_member:'markingMember',multiple_count:'multipleCount',subjective_count:'subjectiveCount',descriptive_count:'descriptiveCount'}));
    let results=[...merged.values()];
    if(input.unitCode!==undefined){
      if(!UNIT_CODE.test(input.unitCode))fail('invalid_input','unit_code_invalid',['unitCode'],'unitCode is a unit number such as "4", "4-4" or an elementary "2-4-4".');
      results=results.filter(r=>dailyTestUnitMatches(r.testingName,input.unitCode!));
      omitted.push(`unitCode ${input.unitCode} keeps rows whose title starts with that unit code (elementary <권>-<대단원>-<소단원> also matches <대단원>-<소단원>)`);
    }
    let attemptDetail:unknown;
    if(input.testingNo||input.paperNo){
      if(!input.testingNo||!input.paperNo)fail('invalid_input','testing_and_paper_no_required',['testingNo','paperNo'],'Pass testingNo together with paperNo for the attempt detail.');
      if(!KEY.test(input.testingNo)||!KEY.test(input.paperNo))fail('invalid_input','testing_or_paper_no_invalid',['testingNo','paperNo'],'Both are decimal LMS keys.');
      const hit=results.find(r=>String(r.testingNo)===input.testingNo&&String(r.paperNo)===input.paperNo);
      const t=teacherTestings.find(r=>String(r.testingNo)===input.testingNo);
      const multiple=String(t?.multipleCount??hit?.oQuestions??0),subjective=String(t?.subjectiveCount??hit?.sQuestions??0);
      attemptDetail=stripSensitive(await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','actTestingResultDetail',{p_no:input.paperNo,testing_no:input.testingNo,multiple_count:multiple,subjective_count:subjective}));
      results=results.filter(r=>String(r.testingNo)===input.testingNo);
    }
    let answerInfo:unknown;
    if(input.includeAnswers===true){
      if(student&&input.testingNo&&input.paperNo){
        answerInfo=stripSensitive(await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','appTestingAnswerInfo',{pri_no:student.studentKey,p_no:input.paperNo,testing_no:input.testingNo}));
      }else omitted.push('answerInfo requires student, testingNo and paperNo');
    }
    results.sort((a,b)=>String(b.applyDate??'').localeCompare(String(a.applyDate??'')));
    return {...(student?{student}:{}),period:{startDate,endDate},results,totalCount:results.length,teacherTestings,...(attemptDetail?{attemptDetail}:{}),...(answerInfo!==undefined?{answerInfo}:{}),...(newDiag?{newDiag}:{}),observedAt:observedAt(ctx),
      coverage:coverageNotice(`assessment results ${startDate}..${endDate}, testType=${testType}`,omitted)};
  });
}

// ---- academy_paper_get --------------------------------------------------------------------------------

const PRINT_CASE_MAP:Readonly<Record<string,'1'|'2'|'3'>>={'1':'1','2':'2','3':'3',teacher_paper:'1',student_paper:'2',answer_paper:'3'};
export interface PaperGetInput extends StudentSelector {paperNo?:string;paperCode?:string;testingNo?:string;printCase?:'teacher_paper'|'student_paper'|'answer_paper'|'1'|'2'|'3'}
export function readPaperGet(ctx:EntityReadContext,input:PaperGetInput){
  const checked=['decodePaperCode','TestpageSelectExServlet.getTestExamList','actExamofScoreList','getStudyResultSingleTestingSingleUser','actTestingResultDetail'];
  return guarded(checked,async()=>{
    let paperNo=input.paperNo;
    if(input.paperCode!==undefined){
      let decoded:string;
      try{decoded=decodePaperCode(normalizePaperCode(input.paperCode));}catch{return fail('invalid_input','paper_code_invalid',['decodePaperCode'],'paperCode is the printed code, with or without # (for example #8E9SB or 8E9SB); letters I, O and digits 0, 1 never occur.');}
      if(paperNo!==undefined&&paperNo!==decoded)fail('invalid_input','paper_no_code_conflict',['paperNo','paperCode'],'paperNo and paperCode name different papers; pass one.');
      paperNo=decoded;
    }
    if(!paperNo)fail('invalid_input','paper_no_or_code_required',['paperNo','paperCode'],'Pass paperNo or paperCode.');
    if(!paperNoQualified(paperNo))fail('invalid_input','paper_no_invalid',['paperNo'],'paperNo is a decimal key from 1 to 999999999.');
    const printCase=input.printCase??'2';
    if(!Object.hasOwn(PRINT_CASE_MAP,printCase))fail('invalid_input','print_case_invalid',['printCase'],'printCase is one of teacher_paper, student_paper, answer_paper, 1, 2, 3.');
    const optionType=PRINT_CASE_MAP[printCase]!;
    if(input.testingNo!==undefined&&!KEY.test(input.testingNo))fail('invalid_input','testing_no_invalid',['testingNo'],'testingNo is a decimal LMS key.');
    const list=await direct(ctx,TESTPAGE_SELECT_EX_PATH,'p_process','getTestExamList',{p_no:paperNo,p_option_type:optionType});
    const exams=arr(list.exam_list);
    if(exams.length===0)fail('no_data','paper_not_found',['getTestExamList'],'No exam rows for this paper; check the paper code or number.');
    const {exam_list:_exams,result:_result,...header}=list;
    const scoreList=arr((await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','actExamofScoreList',{p_no:paperNo})).score_list).map(r=>stripSensitive(r));
    const omitted:string[]=[];
    let attemptDetail:unknown;
    if(input.testingNo){
      if(input.studentKey!==undefined||input.studentName){
        const student=await resolveStudent(ctx,input);
        const view=clinicReadbackFields({studentKey:student.studentKey,testingNo:input.testingNo});
        attemptDetail={source:'getStudyResultSingleTestingSingleUser',student,...stripSensitive(rec(await direct(ctx,TESTPAGE_SELECT_EX_PATH,'p_process','getStudyResultSingleTestingSingleUser',{condition:view.condition!})))};
      }else{
        const count=(t:string)=>String(exams.filter(e=>e.sel_type===t).length);
        attemptDetail={source:'actTestingResultDetail',...stripSensitive(await direct(ctx,REG_APP_COMMAND_PATH,'reqCmd','actTestingResultDetail',{p_no:paperNo,testing_no:input.testingNo,multiple_count:count('obj'),subjective_count:count('sbj')}) as Record<string,unknown>)};
      }
    }else omitted.push('attempt detail (pass testingNo, optionally with a student, to read one attempt)');
    // paperCode is always the printed form of paperNo (#8E9SB), whether the caller gave a paperNo or a code in any form.
    return {paperNo,paperCode:encodePaperCode(paperNo),printCase,header:stripSensitive(header),examsetTitle:header.examset_title,subTitle:header.sub_title,examsetType:header.examset_type,testCode:header.test_code,
      examList:exams.map(e=>stripSensitive(e)),scoreList,...(attemptDetail?{attemptDetail}:{}),observedAt:observedAt(ctx),coverage:coverageNotice('exam rows of one paper',omitted)};
  });
}

// ---- academy_item_info_get ----------------------------------------------------------------------------

export interface ItemInfoInput {labels:string[]}
export function readItemInfo(ctx:EntityReadContext,input:ItemInfoInput){
  return guarded(['TestPageShowExServlet.GetLectureList'],async()=>{
    const labels=input.labels;
    if(!Array.isArray(labels)||labels.length<1||labels.length>32||labels.some(l=>typeof l!=='string'||!KEY.test(l)))fail('invalid_input','item_labels_invalid',['labels'],'labels is 1 to 32 decimal item numbers.');
    const unique=[...new Set(labels)];
    if(!ctx.items)fail('system_error','item_reader_unavailable',['TestPageShowExServlet.GetLectureList'],'The item lookup reader is not wired in this runtime.');
    const raw=rec(await ctx.items.lectureList(unique));
    if(raw.result!==undefined&&raw.result!=='OK')fail('parser_drift','item_result_not_ok',['GetLectureList'],'Report the drift; the server answered a non-OK result.');
    const byKey=new Map<string,Record<string,unknown>>();
    for(const row of arr(raw.rows))for(const k of [keyStr(row.lecture_key),keyStr(row.id)])if(k)byKey.set(k,row);
    const answers=[],notFoundLabels:string[]=[];
    for(const label of unique){
      const row=byKey.get(label);
      if(!row){notFoundLabels.push(label);continue;}
      answers.push({label,...mapRow(row,{lecture_key:'lectureKey',outer_lecture_key:'outerLectureKey',answer:'answerLiteral',unit_name:'unitName',pat_name:'patName',difficulty:'difficulty',play_seconds:'playSeconds'})});
    }
    const omitted=['student section matching is not performed here; use academy_textbook_results_get for a student\'s sections'];
    if(notFoundLabels.length)omitted.push(`${notFoundLabels.length} label(s) not found: causeClass no_data`);
    return {answers,notFoundLabels,...(notFoundLabels.length?{causeClass:'no_data' as CauseClass,reasonCode:'item_label_not_found'}:{}),observedAt:observedAt(ctx),
      coverage:coverageNotice('exact requested item labels',omitted)};
  });
}
export type {CoverageNotice};

// ---- academy_student_brief_get ------------------------------------------------------------------------

export interface StudentBriefInput extends StudentSelector {
  date?:string;
  assessmentDays?:number;
  bookLabel?:string;
  preResolvedBindings?:readonly PreResolvedBinding[];
}
const MAX_BRIEF_PRESTUDY=10;
const MAX_BRIEF_ASSESSMENTS=30;
const isBriefAuthOrWriteError=(error:unknown):boolean=>{
  if(error instanceof EntityReadFailure)return error.failure.reasonCode==='authentication_required'||error.failure.causeClass==='permission_block';
  const message=error instanceof Error?error.message:'';
  const name=error instanceof Error?error.constructor.name:'';
  return name==='StaleSessionError'||message==='authentication_required'||/^direct_(stale_session|http_auth_failure|session_result_code)$/.test(message)||/^write_forbidden/.test(message)||message==='direct_mobile_redirect_forbidden';
};
export function readStudentBrief(
  ctx:EntityReadContext,
  input:StudentBriefInput,
  deps:{htmlPort?:HtmlReadPort|null;official?:{get(v:unknown):Promise<unknown>}}={},
){
  const checked=['RegAppCommandServlet.getStudentList','GetMyCourseList','GetStudentClassStatusList','DayRecordServlet','GetMyPreStudyList','getStudentExamResult','appTestingList','actTestingSearchList'];
  return guarded(checked,async()=>{
    const assessmentDays=input.assessmentDays??30;
    if(!Number.isInteger(assessmentDays)||assessmentDays<1||assessmentDays>90)
      fail('invalid_input','assessment_days_invalid',['assessmentDays'],'assessmentDays must be an integer from 1 to 90.');
    const date=dateOf(ctx,input.date,'today');
    const student=await resolveStudent(ctx,input,{branchWide:true});
    const sk=student.studentKey,clg=ctx.principal.collegeKey;
    const omissions:string[]=[];
    const studentArgs={studentKey:sk,...(student.studentName?{studentName:student.studentName}:{})};

    // (a) courses + classStatus
    let courses:Record<string,unknown>;
    try{
      const courseAnswer=rec((await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetMyCourseList',{student_pri_no:sk,clg_no:clg})).data);
      const teachers=arr(courseAnswer.teacher_list).map(t=>({...mapRow(t,{teacher_pri_no:'teacherKey',teacher_name:'teacherName'}),isLoggedInTeacher:keyStr(t.teacher_pri_no)===ctx.principal.teacherKey}));
      const courseList=arr(courseAnswer.course_list).map(c=>({...mapRow(c,COURSE_MAP),isLoggedInTeacher:keyStr(c.teacher_pri_no)===ctx.principal.teacherKey}));
      const classStatus=arr((await direct(ctx,COURSE_D_MANAGE_PATH,'reqCmd','GetStudentClassStatusList',{student_pri_no:sk,clg_no:clg})).student_class_status_list).map(r=>stripSensitive(r));
      courses={status:'ok',teachers,courses:courseList,classStatus};
    }catch(error){
      if(isBriefAuthOrWriteError(error))throw error;
      const reasonCode=toEntityFailure(error,['GetMyCourseList','GetStudentClassStatusList']).reasonCode;
      omissions.push(`courses unavailable (${reasonCode})`);
      courses={status:'unavailable',reasonCode};
    }

    // (b) dailyRecord (1 DayRecordServlet POST, forWrite: false)
    let dailyRecord:Record<string,unknown>;
    if(!deps.htmlPort){
      omissions.push('dailyRecord unavailable (html_port_not_configured)');
      dailyRecord={status:'unavailable',reasonCode:'html_port_not_configured'};
    }else{
      try{
        const dr=rec(await dailyRecordEntityGet({...studentArgs,date,forWrite:false},deps.htmlPort));
        if(dr.reasonCode==='authentication_required')throw Error('authentication_required');
        if(dr.status==='unavailable'||dr.status==='refused'){
          const rc=String(dr.reasonCode??'dailyrecord_unavailable');
          omissions.push(`dailyRecord ${String(dr.status)} (${rc})`);
          dailyRecord={status:'unavailable',reasonCode:rc};
        }else dailyRecord={status:'ok',...dr};
      }catch(error){
        if(isBriefAuthOrWriteError(error))throw error;
        const reasonCode=toEntityFailure(error,['DayRecordServlet']).reasonCode;
        omissions.push(`dailyRecord unavailable (${reasonCode})`);
        dailyRecord={status:'unavailable',reasonCode};
      }
    }

    // (c) prestudy (capped <= 10 rows per list)
    let prestudy:Record<string,unknown>;
    if(!deps.htmlPort){
      omissions.push('prestudy unavailable (html_port_not_configured)');
      prestudy={status:'unavailable',reasonCode:'html_port_not_configured'};
    }else{
      try{
        const ps=rec(await prestudyGet({...studentArgs,status:'all'},deps.htmlPort));
        if(ps.reasonCode==='authentication_required')throw Error('authentication_required');
        if(ps.status==='unavailable'||ps.status==='refused'){
          const rc=String(ps.reasonCode??'prestudy_unavailable');
          omissions.push(`prestudy ${String(ps.status)} (${rc})`);
          prestudy={status:'unavailable',reasonCode:rc};
        }else{
          const cap=(key:string)=>{
            const list=Array.isArray(ps[key])?ps[key] as unknown[]:[];
            if(list.length>MAX_BRIEF_PRESTUDY)omissions.push(`prestudy.${key} truncated to ${MAX_BRIEF_PRESTUDY} of ${list.length}`);
            return list.slice(0,MAX_BRIEF_PRESTUDY);
          };
          prestudy={status:'ok',studentPrestudy:cap('studentPrestudy'),waiting:cap('waiting'),completed:cap('completed'),summary:cap('summary')};
        }
      }catch(error){
        if(isBriefAuthOrWriteError(error))throw error;
        const reasonCode=toEntityFailure(error,['GetMyPreStudyList']).reasonCode;
        omissions.push(`prestudy unavailable (${reasonCode})`);
        prestudy={status:'unavailable',reasonCode};
      }
    }

    // (d) assessments (capped <= 30 rows per list)
    let assessments:Record<string,unknown>;
    try{
      const startDate=addDays(date,-(assessmentDays-1));
      const ar=rec(await readAssessmentResults(ctx,{...studentArgs,startDate,endDate:date,testType:'all'}));
      if(ar.reasonCode==='authentication_required')throw Error('authentication_required');
      if(ar.status!=='ok'){
        const rc=String(ar.reasonCode??'assessments_unavailable');
        omissions.push(`assessments ${String(ar.status)} (${rc})`);
        assessments={status:'unavailable',reasonCode:rc};
      }else{
        const res=Array.isArray(ar.results)?ar.results as unknown[]:[];
        const tt=Array.isArray(ar.teacherTestings)?ar.teacherTestings as unknown[]:[];
        if(res.length>MAX_BRIEF_ASSESSMENTS)omissions.push(`assessments.results truncated to ${MAX_BRIEF_ASSESSMENTS} of ${res.length}`);
        if(tt.length>MAX_BRIEF_ASSESSMENTS)omissions.push(`assessments.teacherTestings truncated to ${MAX_BRIEF_ASSESSMENTS} of ${tt.length}`);
        assessments={status:'ok',period:{startDate,endDate:date},results:res.slice(0,MAX_BRIEF_ASSESSMENTS),totalCount:res.length,teacherTestings:tt.slice(0,MAX_BRIEF_ASSESSMENTS)};
      }
    }catch(error){
      if(isBriefAuthOrWriteError(error))throw error;
      const reasonCode=toEntityFailure(error,['getStudentExamResult']).reasonCode;
      omissions.push(`assessments unavailable (${reasonCode})`);
      assessments={status:'unavailable',reasonCode};
    }

    // (e) bookReportSummary (ONLY when bookLabel is supplied, renderPdf: false)
    let bookReportSummary:Record<string,unknown>|undefined;
    if(input.bookLabel!==undefined&&input.bookLabel.trim()!==''){
      if(!deps.official){
        omissions.push('bookReportSummary unavailable (official_report_service_not_configured)');
        bookReportSummary={status:'unavailable',reasonCode:'official_report_service_not_configured'};
      }else{
        try{
          const br=rec(await deps.official.get({
            reportType:'course_book',studentKey:sk,...(student.studentName?{displayName:student.studentName}:{}),
            bookLabel:input.bookLabel,...(input.preResolvedBindings?{preResolvedBindings:input.preResolvedBindings}:{}),renderPdf:false,
          }));
          if(br.reasonCode==='authentication_required')throw Error('authentication_required');
          if(br.status==='observed'&&br.raw&&typeof br.raw==='object'&&!Array.isArray(br.raw)){
            bookReportSummary={status:'ok',...(br.courseKey?{courseKey:br.courseKey}:{}),...(br.bookNo?{bookNo:br.bookNo}:{}),...(br.bindingSource?{bindingSource:br.bindingSource}:{}),summary:compactBookReportSummary(br.raw as Record<string,unknown>)};
          }else{
            const st=String(br.status??'unavailable'),rc=String(br.reasonCode??br.reason??'book_report_unavailable');
            omissions.push(`bookReportSummary ${st} (${rc})`);
            bookReportSummary={status:st,reasonCode:rc};
          }
        }catch(error){
          if(isBriefAuthOrWriteError(error))throw error;
          const reasonCode=toEntityFailure(error,['getCourseBookReport']).reasonCode;
          omissions.push(`bookReportSummary unavailable (${reasonCode})`);
          bookReportSummary={status:'unavailable',reasonCode};
        }
      }
    }

    return {
      student,date,assessmentDays,courses,dailyRecord,prestudy,assessments,
      ...(bookReportSummary!==undefined?{bookReportSummary}:{}),
      observedAt:observedAt(ctx),
      coverage:coverageNotice(`bounded student brief for ${date} (assessments ${assessmentDays}d)`,omissions),
    };
  });
}
