import {describe,expect,test} from 'bun:test';
import {directServletReadEffect} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {encodePaperCode} from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';
import {
  MAX_FILTERED_SECTION_DETAILS,MAX_SECTION_DETAILS,classifyScoring,dailyTestUnitMatches,parseSectionTitle,
  readAssessmentResults,readItemInfo,readPaperGet,readStudentGet,readTextbookResults,resolveStudent,stripSensitive,
  type DirectReader,type EntityReadContext,
} from '../src/entity-read-tools.ts';

// specs/academy-mcp/student-history.md SH-R1, SH-R2 and lms-reads.md LR-R3 (entity read adapters).
// Synthetic fixtures with invented values only; 0 live LMS calls.
const TEACHER='99001',PRIOR='99002',COLLEGE='88001',KEY='77001',OTHER='77002',NAME='Invented Student';
const JUMIN='990101-1234567';

type Handler=(params:Record<string,string>)=>unknown;
interface Call {path:string;name:string;params:Record<string,string>}
function harness(handlers:Record<string,Handler>,extra:Partial<EntityReadContext>={}){
  const calls:Call[]=[];
  const reader:DirectReader={async callDirectServlet(input){
    const body=new URLSearchParams({[input.nameParam]:input.name,...(input.params??{})}).toString();
    // Every request must be read-classed by the same classifier the real client applies (I1 write_forbidden).
    if(directServletReadEffect(input.method??'POST',input.servletPath,input.name,body)!=='read')throw Error('write_forbidden_direct_read');
    if(input.servletPath.includes('MobileRedirectServlet'))throw Error('direct_mobile_redirect_forbidden');
    calls.push({path:input.servletPath,name:input.name,params:input.params??{}});
    const handler=handlers[input.name];
    if(!handler)throw Error('unexpected_direct_call_'+input.name);
    return handler(input.params??{});
  }};
  const ctx:EntityReadContext={reader,principal:{teacherKey:TEACHER,collegeKey:COLLEGE},now:()=>new Date('2026-12-04T03:00:00Z'),...extra};
  return {ctx,calls,names:()=>calls.map(c=>c.name)};
}
const ok=(rest:Record<string,unknown>)=>({result:'OK',...rest});
const roster=()=>ok({student_list:[{user_key:Number(KEY),user_name:NAME},{user_key:Number(OTHER),user_name:'Invented Second'}]});
const today=()=>ok({message:'',total_today_student_list:[{today_class_student_list:[{student_pri_no:Number(KEY),student_name:NAME,group_name:'G1',course_group:1,reserved_count:0}]}]});
const courses=()=>ok({data:{teacher_list:[{teacher_pri_no:Number(TEACHER),teacher_name:'Invented Teacher'},{teacher_pri_no:Number(PRIOR),teacher_name:'Invented Prior'}],
  course_list:[
    {course_key:501,user_course_key:601,course_name:'Invented Algebra',course_status:1,teacher_pri_no:Number(TEACHER),teacher_name:'Invented Teacher',grade_no:7,regist_datetime:'2026-09-01 10:00:00',futureField:'kept'},
    {course_key:502,user_course_key:602,course_name:'Invented Geometry',course_status:3,teacher_pri_no:Number(PRIOR),teacher_name:'Invented Prior',grade_no:7,regist_datetime:'2025-03-01 10:00:00'}]}});
const workbooks=()=>ok({workbook_list:[{book_code:'BK1',book_name:'Invented Book',version_code:'v1',grade:'7',term:'1',level_type:'A',icon_kind:1,icon_no:2}]});
const status=()=>ok({message:'',student_class_status_list:[]});
const studentHandlers=():Record<string,Handler>=>({getStudentList:roster,GetTodayClassStudentList:today,GetMyCourseList:courses,getUserWorkBookList:workbooks,GetStudentClassStatusList:status});

describe('academy_student_get (SH-R1)',()=>{
  test('student_history_sh1_courses_and_prior_teachers_direct',async()=>{
    const h=harness(studentHandlers());
    const r:any=await readStudentGet(h.ctx,{studentKey:KEY});
    expect(r.status).toBe('ok');
    expect(r.courses.map((c:any)=>[c.courseKey,c.courseStatus,c.teacherKey,c.teacherName])).toEqual([[501,1,99001,'Invented Teacher'],[502,3,99002,'Invented Prior']]);
    expect(r.priorTeachers.map((t:any)=>t.teacherName)).toEqual(['Invented Prior']);
    expect(r.courses[0].registDatetime).toBe('2026-09-01 10:00:00');
    expect(r.courses[0].extraFields.futureField).toBe('kept'); // lossless: unknown members are not stripped
    expect(r.workbooks[0]).toMatchObject({bookCode:'BK1',bookName:'Invented Book'});
    expect(r.todayClass).toHaveLength(1);
    expect(r.coverage.complete).toBe(true);
    expect(h.calls.every(c=>!c.path.includes('MobileRedirectServlet'))).toBe(true);
  });
  test('no_student_returns_full_roster_and_today_class_without_other_calls',async()=>{
    const h=harness(studentHandlers());
    const r:any=await readStudentGet(h.ctx,{});
    expect(r.students).toHaveLength(2);expect(r.totalCount).toBe(2);expect(r.todayClass).toHaveLength(1);
    expect(h.names()).toEqual(['GetTodayClassStudentList','getStudentList']);
  });
  test('student_name_resolves_via_roster_then_object_select_and_no_roster_pre_gate',async()=>{
    const h=harness({...studentHandlers(),getStudentList:(p)=>p.studentName?ok({student_list:[{pri_no:Number(OTHER)+7,student_name:'Invented Third',cls_no:1,cls_name:'C',mem_id:'x',grade_no:7}]}):roster()});
    const byRoster:any=await readStudentGet(h.ctx,{studentName:NAME});
    expect(byRoster.student).toMatchObject({studentKey:KEY,onRoster:true,source:'roster'});
    const h2=harness({...studentHandlers(),getStudentList:(p)=>p.studentName?ok({student_list:[{pri_no:77009,student_name:'Invented Third'}]}):roster()});
    const bySearch=await resolveStudent(h2.ctx,{studentName:'Invented Third'});
    expect(bySearch).toMatchObject({studentKey:'77009',onRoster:false,source:'name_search'});
    // F01: an off-roster key is read, never refused with direct_scope_refused.
    const off:any=await readStudentGet(h.ctx,{studentKey:'77555'});
    expect(off.status).toBe('ok');expect(off.student.onRoster).toBe(false);
  });
  test('includeUnits_and_courseKey_read_units_and_last_info',async()=>{
    const h=harness({...studentHandlers(),GetMyCourseUnitList:()=>ok({reserved_status:0,reserved_seq:0,data:{user_sunit_list:[{sunit_key:1}],user_step_list:[{step_no:1}]}}),getCourseLastInfo:()=>ok({last_sunit_key:'9'})});
    const all:any=await readStudentGet(h.ctx,{studentKey:KEY,includeUnits:true});
    expect(all.courseUnits).toHaveLength(2);
    const one:any=await readStudentGet(harness({...studentHandlers(),GetMyCourseUnitList:()=>ok({data:{}}),getCourseLastInfo:()=>ok({last_sunit_key:'9'})}).ctx,{studentKey:KEY,courseKey:'501'});
    expect(one.courseUnits).toHaveLength(1);expect(one.courseUnits[0]).toMatchObject({courseKey:'501',userCourseKey:'601',lastUnitKey:'9'});
    const missing:any=await readStudentGet(h.ctx,{studentKey:KEY,courseKey:'999'});
    expect(missing).toMatchObject({status:'unavailable',causeClass:'no_data',reasonCode:'course_not_found'});
  });
  test('key_name_conflict_and_ambiguity_are_invalid_input',async()=>{
    const h=harness({...studentHandlers(),getStudentList:()=>ok({student_list:[{user_key:1,user_name:'Dup'},{user_key:2,user_name:'Dup'}]})});
    expect(await readStudentGet(h.ctx,{studentName:'Dup'})).toMatchObject({causeClass:'invalid_input',reasonCode:'student_name_ambiguous'});
    const h2=harness(studentHandlers());
    expect(await readStudentGet(h2.ctx,{studentKey:KEY,studentName:'Someone Else'})).toMatchObject({causeClass:'invalid_input',reasonCode:'student_key_name_conflict'});
    expect(await readStudentGet(h2.ctx,{studentKey:'abc'})).toMatchObject({causeClass:'invalid_input',reasonCode:'student_key_invalid'});
  });
  test('stale_session_and_envelope_drift_get_system_error_and_parser_drift',async()=>{
    class StaleSessionError extends Error{}
    const stale=harness({GetTodayClassStudentList:today,getStudentList:()=>{throw new StaleSessionError('direct_stale_session');}});
    expect(await readStudentGet(stale.ctx,{studentKey:KEY})).toMatchObject({causeClass:'system_error',reasonCode:'authentication_required',automaticRetryAllowed:false});
    const drift=harness({GetTodayClassStudentList:today,getStudentList:()=>({result:'FAIL'})});
    expect(await readStudentGet(drift.ctx,{studentKey:KEY})).toMatchObject({causeClass:'parser_drift'});
  });
});

describe('academy_textbook_results_get',()=>{
  const noteRows=()=>ok({noteResultList:[{cls_no:1,apply_date:'12-01',p_no:301,name:'S',testing_name:'Invented Section A',testing_no:401,pri_no:Number(KEY)},{cls_no:1,apply_date:'12-02',p_no:302,name:'S',testing_name:'Invented Section B',testing_no:402,pri_no:Number(KEY)}]});
  const detail=()=>ok({print_list:[{pri_no:Number(KEY),student_name:'S',score:80,exam_list:[{exam_no:1,scoring_result:'0',pat_name:'P',lecture_key:11,outer_lecture_key:12,difficulty:'2'}]}]});
  test('explicit_keys_return_full_wrong_note_rows_sections_and_coverage',async()=>{
    const h=harness({...studentHandlers(),getWrongAnswerNoteResult:(p)=>{
      expect(JSON.parse(p.answerNoteResult!)).toEqual({courseKeyList:['502'],bookNoList:['2558'],userKeyList:['77001']});
      return noteRows();},getStudyResultMultiTestingMultiUser:(p)=>{
      const c=JSON.parse(p.condition!);expect(c.score.create).toBe(1);expect(c.incorrect.create).toBe(0);expect(c.report.create).toBe(0);
      return ok({print_list:[{pri_no:Number(KEY),student_name:'S',examset_title:'Invented Section A',score:80,exam_list:[{exam_no:1,scoring_result:'0',pat_name:'P',lecture_key:11,outer_lecture_key:12,difficulty:'2'}]},{pri_no:Number(KEY),student_name:'S',examset_title:'Invented Section B',score:80,exam_list:[{exam_no:1,scoring_result:'0',pat_name:'P',lecture_key:11,outer_lecture_key:12,difficulty:'2'}]}]});
    },getStudyResultSingleTestingSingleUser:(p)=>{
      const c=JSON.parse(p.condition!);expect(c.score.create).toBe(1);expect(c.incorrect.create).toBe(0);return detail();}});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    expect(r.status).toBe('ok');expect(r.wrongNoteRows).toHaveLength(2);expect(r.sections[0]).toMatchObject({sourceTitle:'Invented Section A',score:80});
    // `scoring_result` '0' is neither O nor X: it is kept raw, listed as unscored, and never counted as wrong or correct.
    expect(r.sections[0].items[0]).toMatchObject({lectureKey:11,outerLectureKey:12,scoring:'0',difficulty:2});
    expect(r.sections[0]).toMatchObject({wrongCount:0,clinicEligible:false,wrongItems:[],unscoredItems:[{ordinal:1,lectureKey:11,scoring:'0'}]});
    // The stale "wrongItems[] not derived" omission is gone.
    expect(JSON.stringify(r.coverage)).not.toContain('not derived');expect(r.coverage.omissions).toEqual([]);
    const filtered:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558',sourceTitles:['Invented Section B']});
    expect(filtered.wrongNoteRows).toHaveLength(1);
  });
  test('book_label_selects_course_and_missing_book_no_is_no_data_with_candidates',async()=>{
    const h=harness(studentHandlers());
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'geometry'});
    expect(r).toMatchObject({causeClass:'no_data',reasonCode:'book_no_unresolved'});
    expect(r.candidates).toHaveLength(1);expect(r.candidates[0].courseKey).toBe(502);
    expect(await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'nothing'})).toMatchObject({causeClass:'no_data',reasonCode:'book_label_unmatched'});
    expect(await readTextbookResults(h.ctx,{studentKey:KEY})).toMatchObject({causeClass:'invalid_input'});
  });
});

describe('academy_assessment_results_get (SH-R2, F05/F06/F15)',()=>{
  const exam=(p:Record<string,string>)=>ok({exam_result_list:[
    {ass_no:1001,p_no:301,pri_no:Number(KEY),testing_no:401,testing_name:'Invented FA',apply_date:'2026-11-20',score:92,exam_play_type:0},
    {ass_no:1000,p_no:302,pri_no:Number(KEY),testing_no:402,testing_name:'Invented DA',apply_date:'2026-11-25',score:75,exam_play_type:0}]});
  const app=()=>ok({check:0,message:'',data:{testing_list:[
    {pri_no:1,clg_no:1,p_no:301,testing_no:401,testing_name:'Invented FA',date:'2026-11-20',teacher_name:'Invented Prior',cls_name:'Class X',subject_name:'Math',ass_no:1001,ass_name:'FA',grade_no:7,score:92,questions:20,o_questions:15,s_questions:5,apply_flg:1,exam_play_type:0},
    {pri_no:1,clg_no:1,p_no:303,testing_no:403,testing_name:'Invented Daily',date:'2026-11-26',teacher_name:'Invented Teacher',cls_name:'Class Y',subject_name:'Math',ass_no:1003,ass_name:'Daily Test',grade_no:7,score:60,questions:10,o_questions:10,s_questions:0,apply_flg:1,exam_play_type:0}]}});
  const search=()=>ok({testing_result_list:[{p_no:301,testing_no:401,testing_name:'Invented FA',grade_name:'G7',hang_date:'2026-11-20',ass_no:1001,test_type:'1',apply_member:5,total_member:6,marking_member:5,multiple_count:15,subjective_count:5,descriptive_count:0}]});
  const detail=()=>ok({test_info_list:[{no:'1',user_name:'S',user_jumin:JUMIN,class_name:'C',hang_date:'d',hang_time:'t',multiple_list:[{score:'1',answer_result_exp:'o'}],subjective_list:[]}]});
  test('student_history_sh2_assessments_full_range_and_new_diag',async()=>{
    const diag=[{studentName:NAME,applyCode:'AC1',paperNo:'700'},{studentName:'Other',applyCode:'AC2'}];
    const h=harness({...studentHandlers(),getStudentExamResult:exam,appTestingList:app,actTestingSearchList:(p)=>{expect(p.pri_no).toBe(TEACHER);return search();}},{newDiag:{read:async()=>diag}});
    const r:any=await readAssessmentResults(h.ctx,{studentKey:KEY});
    expect(r.status).toBe('ok');
    expect(r.period).toEqual({startDate:'2026-09-05',endDate:'2026-12-04'}); // default 90 days, no '11'..'16' selector
    expect(r.results).toHaveLength(3); // FA merged across two sources, plus DA and the Daily Test (no 1-page truncation)
    const fa=r.results.find((x:any)=>x.testingNo===401);
    expect(fa).toMatchObject({score:92,teacherName:'Invented Prior',className:'Class X',assName:'FA',sources:['getStudentExamResult','appTestingList']});
    expect(r.results.find((x:any)=>x.testingNo===403)).toMatchObject({assName:'Daily Test',score:60});
    expect(r.teacherTestings[0]).toMatchObject({testingNo:401,multipleCount:15});
    expect(r.newDiag).toEqual([{studentName:NAME,applyCode:'AC1',paperNo:'700'}]);
    const exCall=h.calls.find(c=>c.name==='getStudentExamResult')!;
    expect(exCall.params).toMatchObject({teacher_pri_no:TEACHER,student_pri_no:KEY,start_date:'2026-09-05',end_date:'2026-12-04'});
  });
  test('testType_filters_and_new_diag_alone_needs_no_student',async()=>{
    const h=harness({...studentHandlers(),getStudentExamResult:exam,appTestingList:app,actTestingSearchList:search},{newDiag:{read:async(i)=>[{applyCode:'A',sortDate:i.sortDate}]}});
    const fa:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'fa'});
    expect(fa.results.map((x:any)=>x.testingNo)).toEqual([401]);
    const dt:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'dailytest'});
    expect(dt.results.every((x:any)=>/daily/i.test(x.assName??''))).toBe(true);
    const diagOnly:any=await readAssessmentResults(h.ctx,{testType:'new_diag',sortDate:'2'});
    expect(diagOnly.newDiag).toEqual([{applyCode:'A',sortDate:'2'}]);
    const noReader=await readAssessmentResults(harness(studentHandlers()).ctx,{testType:'new_diag'});
    expect(noReader).toMatchObject({causeClass:'system_error',reasonCode:'new_diag_reader_unavailable'});
  });
  test('u8_mj4_dailytest_rows_are_the_period_only_and_a_complete_read_says_complete',async()=>{
    const row=(testingNo:number,date:string,assNo:number,assName:string)=>({pri_no:1,clg_no:1,p_no:900+testingNo,testing_no:testingNo,testing_name:'Invented '+assName+' '+testingNo,date,teacher_name:'T',cls_name:'C',subject_name:'Math',ass_no:assNo,ass_name:assName,grade_no:7,score:50,questions:10,o_questions:10,s_questions:0,apply_flg:1,exam_play_type:0});
    const list=[row(501,'2026-11-10 09:00:00',1003,'Daily Test'),   // before startDate (the list answers from `date` on: still dropped when the server sends it)
      row(502,'2026-11-20 09:00:00',1003,'Daily Test'),row(503,'2026-11-28 09:00:00',1003,'DT'),
      row(509,'2026-11-25 09:00:00',1003,'DailyTest'),row(510,'2026-11-26 09:00:00',1003,'DAILYTEST'),
      row(504,'2026-12-03 09:00:00',1003,'Daily Test'),       // after endDate
      row(505,'2026-11-22 09:00:00',1001,'Daily FA'),         // a FA row whose name says Daily: not a DailyTest row
      row(506,'2026-11-23 09:00:00',1003,'Adult Class'),row(507,'2026-11-24 09:00:00',1003,'데일리 테스트')];
    const seen:Record<string,string>[]=[];
    const h=harness({...studentHandlers(),getStudentExamResult:()=>ok({exam_result_list:[]}),appTestingList:(p)=>{seen.push(p);return ok({check:0,message:'',data:{testing_list:list}});},actTestingSearchList:()=>ok({testing_result_list:[]})});
    const r:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'dailytest',startDate:'2026-11-15',endDate:'2026-11-30'});
    expect(r.results.map((x:any)=>x.testingNo).sort()).toEqual([502,503,507,509,510]);
    expect(seen).toEqual([{pri_no:KEY,date:'2026-11-15'}]);      // one list, read once, from startDate
    // Nothing is truncated or omitted: the read is complete, not marked partial on every call.
    expect(r.coverage.complete).toBe(true);expect(r.coverage.omissions).toEqual([]);
    const all:any=await readAssessmentResults(h.ctx,{studentKey:KEY,startDate:'2026-11-15',endDate:'2026-11-30'});
    expect(all.results.map((x:any)=>x.testingNo).sort()).toEqual([502,503,505,506,507,509,510]);
    expect(all.coverage.complete).toBe(true);
    // Genuine gaps are still said: a row without a readable date, and an answer that says more rows exist.
    const gaps=harness({...studentHandlers(),getStudentExamResult:()=>ok({exam_result_list:[]}),appTestingList:()=>ok({check:0,message:'',data:{total:150,testing_list:[row(508,'',1003,'Daily Test')]}}),actTestingSearchList:()=>ok({testing_result_list:[]})});
    const g:any=await readAssessmentResults(gaps.ctx,{studentKey:KEY,testType:'dailytest',startDate:'2026-11-15',endDate:'2026-11-30'});
    expect(g.coverage.complete).toBe(false);
    expect(g.coverage.omissions.join('|')).toContain('without a readable date');expect(g.coverage.omissions.join('|')).toContain('says more exist');
  });
  test('attempt_detail_uses_counts_from_search_row_and_strips_user_jumin',async()=>{
    const h=harness({...studentHandlers(),getStudentExamResult:exam,appTestingList:app,actTestingSearchList:search,actTestingResultDetail:(p)=>{expect(p).toEqual({p_no:'301',testing_no:'401',multiple_count:'15',subjective_count:'5'});return detail();}});
    const r:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testingNo:'401',paperNo:'301'});
    expect(r.results).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain(JUMIN);expect(JSON.stringify(r)).not.toContain('user_jumin');
    expect(await readAssessmentResults(h.ctx,{studentKey:KEY,testingNo:'401'})).toMatchObject({causeClass:'invalid_input'});
  });
  test('invalid_inputs_refuse_without_reading_results',async()=>{
    const h=harness(studentHandlers());
    expect(await readAssessmentResults(h.ctx,{studentKey:KEY,startDate:'2026-13-01'})).toMatchObject({causeClass:'invalid_input',reasonCode:'invalid_date'});
    expect(await readAssessmentResults(h.ctx,{studentKey:KEY,startDate:'2026-12-04',endDate:'2026-11-01'})).toMatchObject({reasonCode:'date_range_inverted'});
    expect(await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'bogus' as never})).toMatchObject({reasonCode:'test_type_invalid'});
    expect(h.names().includes('getStudentExamResult')).toBe(false);
  });
});

describe('academy_paper_get (F07)',()=>{
  const examList=(extra:Record<string,unknown>={})=>ok({theme_color:'c',sub_title:'S',examset_title:'Invented Paper',examset_type:'FA',test_code:'T',exam_list:[
    {sel_type:'obj',stage_id:1,pat_name:'P',lecture_key:11,outer_lecture_key:12,difficulty:'2',unit_name:'U',futureField:'kept'},{sel_type:'sbj',lecture_key:13}],...extra});
  test('paper_code_decodes_and_reads_exam_rows_and_scores',async()=>{
    const code=encodePaperCode('31');
    const h=harness({getTestExamList:(p)=>{expect(p).toEqual({p_no:'31',p_option_type:'2'});return examList();},actExamofScoreList:()=>ok({score_list:[{score:'5'}]})});
    const r:any=await readPaperGet(h.ctx,{paperCode:code});
    expect(r).toMatchObject({status:'ok',paperNo:'31',paperCode:'#Z',examsetTitle:'Invented Paper',examsetType:'FA'});
    // a bare lower-case code, and a paperNo alone, answer the same printed code
    for(const input of [{paperCode:' z '},{paperNo:'31'}])expect(await readPaperGet(h.ctx,input) as any).toMatchObject({status:'ok',paperNo:'31',paperCode:'#Z'});
    expect(r.examList).toHaveLength(2);expect(r.examList[0].futureField).toBe('kept');expect(r.scoreList).toEqual([{score:'5'}]);
  });
  test('print_case_and_student_attempt_use_score_create_1',async()=>{
    const h=harness({...studentHandlers(),getTestExamList:(p)=>{expect(p.p_option_type).toBe('1');return examList({add_answer:1});},actExamofScoreList:()=>ok({score_list:[]}),
      getStudyResultSingleTestingSingleUser:(p)=>{const c=JSON.parse(p.condition!);expect(c).toMatchObject({testing_no:401,pri_no:77001,score:{create:1},incorrect:{create:0}});return ok({print_list:[{score:70}]});}});
    const r:any=await readPaperGet(h.ctx,{paperNo:'31',printCase:'teacher_paper',testingNo:'401',studentKey:KEY});
    expect(r.header.add_answer).toBe(1);expect(r.attemptDetail.source).toBe('getStudyResultSingleTestingSingleUser');expect(r.attemptDetail.print_list[0].score).toBe(70);
    for(const [name,expected] of [['student_paper','2'],['answer_paper','3']] as const){
      const mapped=harness({getTestExamList:(p)=>{expect(p.p_option_type).toBe(expected);return examList();},actExamofScoreList:()=>ok({score_list:[]})});
      expect((await readPaperGet(mapped.ctx,{paperNo:'31',printCase:name}) as any).status).toBe('ok');
    }
  });
  test('attempt_without_student_uses_actTestingResultDetail_with_exam_counts',async()=>{
    const h=harness({getTestExamList:()=>examList(),actExamofScoreList:()=>ok({score_list:[]}),actTestingResultDetail:(p)=>{expect(p).toMatchObject({p_no:'31',testing_no:'401',multiple_count:'1',subjective_count:'1'});return ok({test_info_list:[]});}});
    const r:any=await readPaperGet(h.ctx,{paperNo:'31',testingNo:'401'});
    expect(r.attemptDetail.source).toBe('actTestingResultDetail');
  });
  test('missing_paper_is_no_data_and_bad_input_is_invalid_input',async()=>{
    const h=harness({getTestExamList:()=>ok({exam_list:[]}),actExamofScoreList:()=>ok({score_list:[]})});
    expect(await readPaperGet(h.ctx,{paperNo:'31'})).toMatchObject({causeClass:'no_data',reasonCode:'paper_not_found'});
    expect(await readPaperGet(h.ctx,{paperCode:'#22'})).toMatchObject({causeClass:'invalid_input',reasonCode:'paper_code_invalid'});
    // a bare or lower-case code decodes like the printed one (then the paper is looked up: not found here)
    expect(await readPaperGet(h.ctx,{paperCode:'z'})).toMatchObject({causeClass:'no_data',reasonCode:'paper_not_found'});
    expect(await readPaperGet(h.ctx,{paperCode:'ß'})).toMatchObject({causeClass:'invalid_input',reasonCode:'paper_code_invalid'});
    expect(await readPaperGet(h.ctx,{paperNo:'30',paperCode:encodePaperCode('31')})).toMatchObject({reasonCode:'paper_no_code_conflict'});
    expect(await readPaperGet(h.ctx,{})).toMatchObject({reasonCode:'paper_no_or_code_required'});
    expect(await readPaperGet(h.ctx,{paperNo:'31',printCase:'bogus' as never})).toMatchObject({reasonCode:'print_case_invalid'});
    expect(await readPaperGet(h.ctx,{paperNo:'31',printCase:'toString' as never})).toMatchObject({causeClass:'invalid_input',reasonCode:'print_case_invalid'});
  });
});

describe('academy_item_info_get (F11)',()=>{
  const rows=[{id:11,lecture_key:11,outer_lecture_key:21,unit_name:'U',pat_name:'P',play_seconds:30,difficulty:2,answer:'1|_|42'}];
  test('unknown_labels_are_not_found_labels_and_no_data_never_upstream_unavailable',async()=>{
    const h=harness({},{items:{lectureList:async()=>({result:'OK',rows})}});
    const r:any=await readItemInfo(h.ctx,{labels:['11','12']});
    expect(r.status).toBe('ok');expect(r.answers).toHaveLength(1);
    expect(r.answers[0]).toMatchObject({label:'11',lectureKey:11,outerLectureKey:21,answerLiteral:'1|_|42',unitName:'U',patName:'P',playSeconds:30});
    expect(r.notFoundLabels).toEqual(['12']);expect(r.causeClass).toBe('no_data');expect(r.coverage.complete).toBe(false);
    const none:any=await readItemInfo(harness({},{items:{lectureList:async()=>({result:'OK',rows:[]})}}).ctx,{labels:['99']});
    expect(none.notFoundLabels).toEqual(['99']);expect(none.answers).toEqual([]);expect(JSON.stringify(none)).not.toContain('upstream_unavailable');
  });
  test('invalid_labels_and_missing_reader_are_structured',async()=>{
    const h=harness({},{items:{lectureList:async()=>({result:'OK',rows})}});
    expect(await readItemInfo(h.ctx,{labels:[]})).toMatchObject({causeClass:'invalid_input'});
    expect(await readItemInfo(h.ctx,{labels:['x1']})).toMatchObject({causeClass:'invalid_input'});
    expect(await readItemInfo(harness({}).ctx,{labels:['11']})).toMatchObject({causeClass:'system_error',reasonCode:'item_reader_unavailable'});
  });
});

describe('privacy and write separation (SH-R5)',()=>{
  test('student_history_sh5_zero_write_forbidden_and_no_secrets',async()=>{
    const leaky=()=>ok({data:{teacher_list:[],course_list:[{course_key:1,user_course_key:2,user_jumin:JUMIN,JSESSIONID:'invented-cookie',password:'x'}]}});
    const h=harness({...studentHandlers(),GetMyCourseList:leaky});
    const r=await readStudentGet(h.ctx,{studentKey:KEY});
    const text=JSON.stringify(r);
    for(const secret of [JUMIN,'invented-cookie','user_jumin','JSESSIONID','password'])expect(text).not.toContain(secret);
    expect(h.calls.every(c=>c.path.startsWith('/servlet/controller.')&&!c.path.includes('MobileRedirectServlet'))).toBe(true);
    expect(stripSensitive({a:[{user_jumin:'x',b:1}]}) as unknown).toEqual({a:[{b:1}]});
  });
  test('a_write_classed_call_is_refused_by_the_reader_contract',async()=>{
    const h=harness({});
    await expect(h.ctx.reader.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'setStudentScore'})).rejects.toThrow('write_forbidden_direct_read');
  });
});

// ---- U7b B, D, E: wrongItems, the 4-layer book key, the section caps, unitCode/sectionKind and difficulty -------------------------
describe('U7b B: wrongItems, unscoredItems, wrongCount and clinicEligible of a textbook section',()=>{
  const row=(no:number,title:string)=>({cls_no:1,apply_date:'12-01',p_no:300+no,name:'S',testing_name:title,testing_no:400+no,pri_no:Number(KEY)});
  const exam=(no:number,scoring?:string|null,over:Record<string,unknown>={})=>({exam_no:no,lecture_key:10+no,outer_lecture_key:20+no,pat_name:'P',difficulty:3,...(scoring===undefined?{}:{scoring_result:scoring}),...over});
  const view=(exams:Record<string,unknown>[])=>ok({print_list:[{pri_no:Number(KEY),student_name:'S',score:50,exam_list:exams}]});
  test('x_is_wrong_o_is_correct_and_every_other_value_is_unscored_and_never_correct',async()=>{
    const h=harness({...studentHandlers(),getWrongAnswerNoteResult:()=>ok({noteResultList:[row(1,'[필수예제] [가우스] 4-5 Invented'),row(2,'[필수예제] [가우스] 4-6 Invented')]}),
      getStudyResultMultiTestingMultiUser:()=>ok({print_list:[
        {pri_no:Number(KEY),student_name:'S',examset_title:'[필수예제] [가우스] 4-5 Invented',score:50,exam_list:[exam(1,'O'),exam(2,'X'),exam(3,'O'),exam(4,'X'),exam(5,''),exam(6,'?'),exam(7)]},
        {pri_no:Number(KEY),student_name:'S',examset_title:'[필수예제] [가우스] 4-6 Invented',score:50,exam_list:[exam(1,'O'),exam(2,'O')]},
      ]}),
      getStudyResultSingleTestingSingleUser:(p)=>JSON.parse(p.condition!).testing_no===401
        ?view([exam(1,'O'),exam(2,'X'),exam(3,'O'),exam(4,'X'),exam(5,''),exam(6,'?'),exam(7)])
        :view([exam(1,'O'),exam(2,'O')])});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    const [wrong,clean]=r.sections;
    expect(wrong.wrongItems).toEqual([{ordinal:2,lectureKey:12,outerLectureKey:22},{ordinal:4,lectureKey:14,outerLectureKey:24}]);
    expect(wrong.wrongCount).toBe(2);expect(wrong.correctCount).toBe(2);expect(wrong.itemCount).toBe(7);expect(wrong.clinicEligible).toBe(true);
    expect(wrong.unscoredItems).toEqual([{ordinal:5,lectureKey:15,outerLectureKey:25,scoring:''},{ordinal:6,lectureKey:16,outerLectureKey:26,scoring:'?'},{ordinal:7,lectureKey:17,outerLectureKey:27,scoring:null}]);
    // The raw scoring value stays on the item; difficulty is a number.
    expect(wrong.items.map((i:any)=>i.scoring)).toEqual(['O','X','O','X','','?',undefined]);
    expect(wrong.items.every((i:any)=>i.difficulty===3)).toBe(true);
    expect(clean).toMatchObject({wrongItems:[],unscoredItems:[],wrongCount:0,correctCount:2,clinicEligible:false});
    expect(r.coverage.omissions).toEqual([]);expect(r.coverage.complete).toBe(true);
  });
  test('classifyScoring_is_pure_and_an_empty_view_is_not_clinic_eligible',()=>{
    expect(classifyScoring([])).toEqual({wrongItems:[],unscoredItems:[],wrongCount:0,correctCount:0,itemCount:0,clinicEligible:false});
    expect(classifyScoring([{ordinal:1,scoring:'x'},{ordinal:2,scoring:'X'}])).toMatchObject({wrongCount:1,clinicEligible:true,unscoredItems:[{ordinal:1,scoring:'x'}]});
  });
});

describe('U7b B: the 4-layer book key resolver of academy_textbook_results_get',()=>{
  const note=()=>ok({noteResultList:[]});
  const binding={courseKey:'777',bookNo:'4242',bookLabel:'Invented Book 3-1'};
  const handlers=(seen:{note?:unknown}={})=>({...studentHandlers(),getWrongAnswerNoteResult:(p:Record<string,string>)=>{seen.note=JSON.parse(p.answerNoteResult!);return note();}});
  const books=(over:Partial<NonNullable<EntityReadContext['books']>>={})=>({live:async()=>[],cached:()=>[],...over});
  test('layer_1_and_2_the_live_getTextBookProgress_row_selects_the_book_without_a_book_no',async()=>{
    const seen:{note?:any}={};
    const h=harness(handlers(seen),{books:books({live:async(s)=>[{...binding,studentKey:s.studentKey},{courseKey:'778',bookNo:'4243',bookLabel:'Invented Book 4-1',studentKey:s.studentKey},{courseKey:'779',bookNo:'1',bookLabel:'Other',studentKey:OTHER}]})});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'Invented Book 3-1'});
    expect(r.status).toBe('ok');
    expect(r.selectedBook).toEqual({courseKey:'777',bookNo:'4242',bookLabel:'Invented Book 3-1',bindingSource:'live_getTextBookProgress'});
    expect(seen.note).toEqual({courseKeyList:['777'],bookNoList:['4242'],userKeyList:['77001']});
    expect(h.names()).toContain('GetMyCourseList');
  });
  test('layer_2_the_owner_cache_holds_a_book_that_left_the_live_list',async()=>{
    const seen:{note?:any}={};
    const h=harness(handlers(seen),{books:books({cached:()=>[binding]})});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'Invented Book 3-1'});
    expect(r.selectedBook).toMatchObject({courseKey:'777',bookNo:'4242',bindingSource:'book_keys_cache'});
    expect(seen.note.bookNoList).toEqual(['4242']);
    // A courseKey alone is completed from the cache.
    const byCourse:any=await readTextbookResults(harness(handlers(),{books:books({cached:()=>[binding]})}).ctx,{studentKey:KEY,courseKey:'777'});
    expect(byCourse.selectedBook).toMatchObject({courseKey:'777',bookNo:'4242',bindingSource:'book_keys_cache'});
  });
  test('layer_3_the_bridge_forwards_preResolvedBindings_and_the_memory_port_is_the_direct_launch_fallback',async()=>{
    const forwarded=harness(handlers(),{books:books()});
    const r:any=await readTextbookResults(forwarded.ctx,{studentKey:KEY,bookLabel:'Invented Book 3-1',preResolvedBindings:[binding]});
    expect(r.selectedBook).toMatchObject({courseKey:'777',bookNo:'4242',bindingSource:'edu_academy_memory'});
    const memory:any=await readTextbookResults(harness(handlers(),{books:books({memory:async()=>[binding]})}).ctx,{studentKey:KEY,bookLabel:'Invented Book 3-1'});
    expect(memory.selectedBook).toMatchObject({bookNo:'4242',bindingSource:'edu_academy_memory'});
  });
  test('layer_4_an_archived_course_named_by_GetMyCourseList_without_a_recorded_book_no_is_archived_book_no_unrecorded',async()=>{
    const h=harness(handlers(),{books:books()});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'Invented Geometry'});
    expect(r).toMatchObject({status:'unavailable',causeClass:'no_data',reasonCode:'archived_book_no_unrecorded'});
    expect(r.checked).toEqual(expect.arrayContaining(['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory']));
    expect(h.names()).not.toContain('getWrongAnswerNoteResult');
    // Nothing records the label at all: historical_binding_missing, with the courses as candidates.
    expect(await readTextbookResults(harness(handlers(),{books:books()}).ctx,{studentKey:KEY,bookLabel:'No Such Book'})).toMatchObject({causeClass:'no_data',reasonCode:'historical_binding_missing'});
  });
  test('several_matching_books_ask_for_one_and_a_failing_live_read_is_a_system_error_not_a_guess',async()=>{
    const h=harness(handlers(),{books:books({cached:()=>[binding,{courseKey:'778',bookNo:'4243',bookLabel:'Invented Book 3-2'}]})});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,bookLabel:'Invented Book 3'});
    expect(r).toMatchObject({causeClass:'no_data',reasonCode:'book_selection_required'});expect(r.candidates).toHaveLength(2);
    const broken=await readTextbookResults(harness(handlers(),{books:books({live:async()=>{throw Error('direct_stale_session');}})}).ctx,{studentKey:KEY,bookLabel:'Invented Book 3-1'});
    expect(broken).toMatchObject({status:'unavailable',causeClass:'system_error'});
  });
  test('explicit_courseKey_and_bookNo_never_consult_the_resolver',async()=>{
    let consulted=0;
    const h=harness(handlers(),{books:books({live:async()=>{consulted++;return [];},cached:()=>{consulted++;return [];}})});
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    expect(r.selectedBook).toMatchObject({courseKey:'502',bookNo:'2558',bindingSource:'explicit_keys'});expect(consulted).toBe(0);
  });
});

describe('U7b B: the caps of the section details',()=>{
  const many=(n:number)=>Array.from({length:n},(_,i)=>({cls_no:1,apply_date:'12-01',p_no:1000+i,name:'S',testing_name:`[필수예제] [가우스] 4-${(i%9)+1} Invented ${i}`,testing_no:2000+i,pri_no:Number(KEY)}));
  const harnessFor=(n:number)=>{
    let reads=0;
    const rows=many(n);
    const byNo=new Map(rows.map(r=>[r.testing_no,r.testing_name]));
    const h=harness({...studentHandlers(),getWrongAnswerNoteResult:()=>ok({noteResultList:rows}),
      getStudyResultMultiTestingMultiUser:(p)=>{
        const list=JSON.parse(p.condition!).user_list[0].testing_list as {testing_no:number}[];
        reads+=list.length;
        return ok({print_list:list.map(t=>({pri_no:Number(KEY),examset_title:byNo.get(t.testing_no),score:80,exam_list:[{exam_no:1,scoring_result:'X'}]}))});
      },
      getStudyResultSingleTestingSingleUser:()=>{reads++;return ok({print_list:[{pri_no:Number(KEY),score:80,exam_list:[{exam_no:1,scoring_result:'X'}]}]});}});
    return {h,reads:()=>reads};
  };
  test('an_unfiltered_call_reads_20_sections_in_detail_and_names_every_other_section_in_coverage_omissions',async()=>{
    expect([MAX_SECTION_DETAILS,MAX_FILTERED_SECTION_DETAILS]).toEqual([20,64]);
    const {h,reads}=harnessFor(25);
    const r:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    expect(reads()).toBe(20);expect(r.sections).toHaveLength(25);
    expect(r.sections.filter((s:any)=>s.items).length).toBe(20);
    expect(r.coverage.complete).toBe(false);expect(r.coverage.omissions).toHaveLength(5);
    expect(r.coverage.omissions[0]).toContain('beyond the first 20 unfiltered sections');
  });
  test('a_filtered_call_reads_every_match_up_to_64_and_a_cut_is_named',async()=>{
    const {h,reads}=harnessFor(70);
    const all:any=await readTextbookResults(h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558',sectionKind:'필수예제'});
    expect(reads()).toBe(64);expect(all.coverage.omissions).toHaveLength(6);expect(all.coverage.omissions[0]).toContain('beyond the first 64 matching sections');
    const few=harnessFor(70);
    // 70 rows over 9 units: unit 4-1 has 8 rows (i % 9 === 0 for i = 0, 9, ..., 63, and 70 rows give 8 of them), all of them read, none omitted.
    const unit:any=await readTextbookResults(few.h.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558',unitCode:'4-1'});
    expect(unit.sections).toHaveLength(8);expect(few.reads()).toBe(8);expect(unit.coverage.omissions).toEqual([]);
  });
});

describe('U7b D: unitCode and sectionKind of academy_textbook_results_get',()=>{
  const titles=['[필수예제] [가우스] 4-5 Invented A','[유형다지기] 4-4 Invented B','[대단원총괄평가] [가우스] 4 Invented C','[필수예제] [가우스] 5-1 Invented D','[필수예제] [가우스] 4-50 Invented E','Untitled Section'];
  const rows=()=>ok({noteResultList:titles.map((t,i)=>({cls_no:1,apply_date:'12-01',p_no:300+i,name:'S',testing_name:t,testing_no:400+i,pri_no:Number(KEY)}))});
  const run=(input:Record<string,unknown>)=>readTextbookResults(harness({...studentHandlers(),getWrongAnswerNoteResult:rows,
    getStudyResultMultiTestingMultiUser:(p)=>{
      const list=JSON.parse(p.condition!).user_list[0].testing_list as {testing_no:number}[];
      return ok({print_list:list.map(t=>({pri_no:Number(KEY),examset_title:titles[t.testing_no-400],score:90,exam_list:[{exam_no:1,scoring_result:'O',difficulty:'4'}]}))});
    },
    getStudyResultSingleTestingSingleUser:()=>ok({print_list:[{pri_no:Number(KEY),score:90,exam_list:[{exam_no:1,scoring_result:'O',difficulty:'4'}]}]})}).ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558',...input}) as Promise<any>;
  test('title_parser_reads_the_elementary_and_middle_gauss_patterns',()=>{
    expect(parseSectionTitle('[필수예제] [가우스] 4-5 Invented')).toEqual({sectionKind:'필수예제',unit:'4',subunit:'5',unitCode:'4-5'});
    expect(parseSectionTitle('[유형다지기] 4-4 Invented')).toEqual({sectionKind:'유형다지기',unit:'4',subunit:'4',unitCode:'4-4'});
    expect(parseSectionTitle('[대단원총괄평가] [가우스] 4 Invented')).toEqual({sectionKind:'대단원총괄평가',unit:'4',subunit:null,unitCode:'4'});
    expect(parseSectionTitle('Untitled')).toBeNull();expect(parseSectionTitle(7)).toBeNull();
  });
  test('unitCode_4_5_keeps_only_that_subunit_and_unitCode_4_keeps_the_whole_unit_with_its_assessment',async()=>{
    expect((await run({unitCode:'4-5'})).sections.map((s:any)=>s.sourceTitle)).toEqual([titles[0]]);
    expect((await run({unitCode:'4'})).sections.map((s:any)=>s.sourceTitle)).toEqual([titles[0],titles[1],titles[2],titles[4]]);
    expect((await run({unitCode:'4-4'})).sections.map((s:any)=>s.sourceTitle)).toEqual([titles[1]]);
  });
  test('sectionKind_alone_and_with_unitCode_and_the_unparsed_titles_are_named_in_coverage',async()=>{
    expect((await run({sectionKind:'유형다지기'})).sections.map((s:any)=>s.sectionKind)).toEqual(['유형다지기']);
    expect((await run({sectionKind:'필수예제',unitCode:'4'})).sections.map((s:any)=>s.sourceTitle)).toEqual([titles[0],titles[4]]);
    const r=await run({unitCode:'9'});
    expect(r.sections).toEqual([]);expect(r.coverage.omissions.join(' ')).toContain('no section matches');expect(r.coverage.omissions.join(' ')).toContain('1 wrong-note row(s)');
    // Each section states its kind and unit code; unfiltered calls still state them.
    const unfiltered=await run({});
    expect(unfiltered.sections[0]).toMatchObject({sectionKind:'필수예제',unitCode:'4-5'});expect(unfiltered.sections[5]).toMatchObject({sectionKind:null,unitCode:null});
  });
  test('sourceTitles_combine_with_the_unit_filters_and_a_bad_unitCode_is_invalid_input_before_any_read',async()=>{
    expect((await run({sourceTitles:[titles[0],titles[1]],unitCode:'4-4'})).sections.map((s:any)=>s.sourceTitle)).toEqual([titles[1]]);
    const bad=await run({unitCode:'four'});
    expect(bad).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'unit_code_invalid'});
  });
  test('item_difficulty_is_numeric_on_the_textbook_results_even_when_the_lms_sends_a_numeric_string',async()=>{
    const r=await run({unitCode:'4-5'});
    expect(r.sections[0].items[0].difficulty).toBe(4);expect(typeof r.sections[0].items[0].difficulty).toBe('number');
  });
});

describe('U7b D: unitCode of academy_assessment_results_get',()=>{
  const names=['[발전] 2-4-4 Invented Elementary Advanced','2-4-4 Invented Elementary','4-5 Invented Middle','4 Invented Middle Unit','4-4 Invented Middle B','[발전] 2-5-1 Invented Other','Invented Free Title'];
  const exam=()=>ok({exam_result_list:names.map((n,i)=>({ass_no:1003,p_no:300+i,pri_no:Number(KEY),testing_no:400+i,testing_name:n,apply_date:'2026-11-20',score:80,exam_play_type:0}))});
  const search=()=>ok({testing_result_list:[]});
  const app=()=>ok({check:0,message:'',data:{testing_list:[]}});
  const run=(unitCode:string)=>readAssessmentResults(harness({...studentHandlers(),getStudentExamResult:exam,appTestingList:app,actTestingSearchList:search}).ctx,{studentKey:KEY,unitCode}) as Promise<any>;
  test('title_matching_covers_the_elementary_volume_unit_subunit_and_the_middle_forms',()=>{
    expect(dailyTestUnitMatches('[발전] 2-4-4 x','2-4-4')).toBe(true);
    expect(dailyTestUnitMatches('[발전] 2-4-4 x','4-4')).toBe(true);
    expect(dailyTestUnitMatches('[발전] 2-4-4 x','4')).toBe(true);
    expect(dailyTestUnitMatches('[발전] 2-4-4 x','2')).toBe(false);
    expect(dailyTestUnitMatches('4-5 x','4-5')).toBe(true);expect(dailyTestUnitMatches('4-5 x','4')).toBe(true);expect(dailyTestUnitMatches('4-5 x','5')).toBe(false);
    expect(dailyTestUnitMatches('4 x','4')).toBe(true);expect(dailyTestUnitMatches('4 x','4-1')).toBe(false);
    expect(dailyTestUnitMatches('40-5 x','4')).toBe(false);expect(dailyTestUnitMatches('Free title','4')).toBe(false);expect(dailyTestUnitMatches(undefined,'4')).toBe(false);
  });
  test('unitCode_filters_the_dailytest_rows_of_an_elementary_and_a_middle_student',async()=>{
    expect((await run('2-4-4')).results.map((r:any)=>r.testingName).sort()).toEqual([names[0],names[1]].sort());
    expect((await run('4-4')).results.map((r:any)=>r.testingName).sort()).toEqual([names[0],names[1],names[4]].sort());
    expect((await run('4-5')).results.map((r:any)=>r.testingName)).toEqual([names[2]]);
    expect((await run('4')).results.map((r:any)=>r.testingName).sort()).toEqual([names[0],names[1],names[2],names[3],names[4]].sort());
    const bad=await run('x');expect(bad).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'unit_code_invalid'});
  });
});

describe('U7b E: numeric difficulty of academy_item_info_get',()=>{
  test('item_info_rows_carry_a_numeric_difficulty_and_play_seconds',async()=>{
    const rows=[{lecture_key:11,outer_lecture_key:21,unit_name:'U',pat_name:'P',play_seconds:30,difficulty:3,answer:'1|_|42'},{lecture_key:12,outer_lecture_key:22,unit_name:'U',pat_name:'P',play_seconds:45,difficulty:5,answer:'2|_|7'}];
    const r:any=await readItemInfo(harness({},{items:{lectureList:async()=>({result:'OK',rows})}}).ctx,{labels:['11','12']});
    expect(r.answers.map((a:any)=>a.difficulty)).toEqual([3,5]);
    expect(r.answers.every((a:any)=>typeof a.difficulty==='number'&&typeof a.playSeconds==='number')).toBe(true);
  });
});

describe('v3 governance & batch O/X (DR-R7, DR-R9, SH-R9)',()=>{
  test('student_get_supports_colleague_teacherKey_branchWide_and_includeReserved',async()=>{
    let lastRosterParams:Record<string,string>={};
    let lastReservedParams:Record<string,string>={};
    const h=harness({
      GetTodayClassStudentList:()=>ok({total_today_student_list:[]}),
      getStudentList:(p)=>{lastRosterParams=p;return ok({student_list:[{user_key:77001,user_name:'S1'}]});},
      GetReservedStudentList:(p)=>{lastReservedParams=p;return ok({reserved_student_list:[{student_pri_no:77001,student_name:'S1'}]});},
    });
    const r:any=await readStudentGet(h.ctx,{teacherKey:'99002',branchWide:true,includeReserved:true});
    expect(r.status).toBe('ok');
    expect(lastRosterParams).toMatchObject({pri_no:'99002',search_type:'1'});
    expect(lastReservedParams).toMatchObject({tutor_pri_no:'99002'});
    expect(r.teacherKey).toBe('99002');
    expect(r.branchWide).toBe(true);
    expect(r.reservedStudents).toHaveLength(1);
    const bad:any=await readStudentGet(h.ctx,{teacherKey:'abc'});
    expect(bad).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'teacher_key_invalid'});
  });

  test('batch_ox_chunks_normalizes_titles_falls_back_on_mismatch_and_propagates_auth_error',async()=>{
    const {MAX_BATCH_SECTIONS,normalizeBatchTitle}=await import('../src/entity-read-tools.ts');
    expect(MAX_BATCH_SECTIONS).toBe(10);
    expect(normalizeBatchTitle('  [필수예제]   4-1  ')).toBe('[필수예제] 4-1');
    // Fallback on count mismatch
    let singles=0;
    const hMismatch=harness({
      ...studentHandlers(),
      getWrongAnswerNoteResult:()=>ok({noteResultList:[
        {cls_no:1,apply_date:'12-01',p_no:301,name:'S',testing_name:'Sec A',testing_no:401,pri_no:Number(KEY)},
        {cls_no:1,apply_date:'12-02',p_no:302,name:'S',testing_name:'Sec B',testing_no:402,pri_no:Number(KEY)},
      ]}),
      getStudyResultMultiTestingMultiUser:()=>ok({print_list:[{pri_no:Number(KEY),examset_title:'Sec A',score:80,exam_list:[]}]}),
      getStudyResultSingleTestingSingleUser:()=>{singles++;return ok({print_list:[{pri_no:Number(KEY),score:80,exam_list:[{exam_no:1,scoring_result:'O'}]}]});},
    });
    const rMismatch:any=await readTextbookResults(hMismatch.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    expect(rMismatch.status).toBe('ok');
    expect(singles).toBe(2);
    expect(rMismatch.coverage.omissions).toContain('batch_ox_fallback:count_mismatch:chunk_0');
    // Auth error propagates without fallback
    let authSingles=0;
    const hAuth=harness({
      ...studentHandlers(),
      getWrongAnswerNoteResult:()=>ok({noteResultList:[
        {cls_no:1,apply_date:'12-01',p_no:301,name:'S',testing_name:'Sec A',testing_no:401,pri_no:Number(KEY)},
        {cls_no:1,apply_date:'12-02',p_no:302,name:'S',testing_name:'Sec B',testing_no:402,pri_no:Number(KEY)},
      ]}),
      getStudyResultMultiTestingMultiUser:()=>{throw Error('authentication_required');},
      getStudyResultSingleTestingSingleUser:()=>{authSingles++;return ok({print_list:[]});},
    });
    const rAuth:any=await readTextbookResults(hAuth.ctx,{studentKey:KEY,courseKey:'502',bookNo:'2558'});
    expect(rAuth).toMatchObject({causeClass:'system_error',reasonCode:'authentication_required'});
    expect(authSingles).toBe(0);
  });

  test('assessment_results_unifies_ass_no_1005_colleague_teacherKey_and_includeAnswers',async()=>{
    let examParams:Record<string,string>={};
    let answerCalled=false;
    const h=harness({
      ...studentHandlers(),
      getStudentExamResult:(p)=>{examParams=p;return ok({exam_result_list:[{ass_no:1005,p_no:301,pri_no:Number(KEY),testing_no:401,testing_name:'4-1 DT',apply_date:'2026-11-20',score:90}]});},
      appTestingList:()=>ok({data:{testing_list:[]}}),
      actTestingSearchList:()=>ok({testing_result_list:[]}),
      actTestingResultDetail:()=>ok({detail:[]}),
      appTestingAnswerInfo:(p)=>{answerCalled=true;expect(p).toMatchObject({pri_no:KEY,p_no:'301',testing_no:'401'});return ok({answer_list:[{exam_no:1,user_answer:'3',correct_answer:'3'}]});},
    });
    const r:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'dailytest',teacherKey:'99002',testingNo:'401',paperNo:'301',includeAnswers:true});
    expect(r.status).toBe('ok');
    expect(examParams).toMatchObject({teacher_pri_no:'99002',ass_no_list:'1005'});
    expect(answerCalled).toBe(true);
    expect(r.answerInfo).toBeDefined();
    // includeAnswers without testingNo/paperNo omits instead of refusing
    const rOmit:any=await readAssessmentResults(h.ctx,{studentKey:KEY,testType:'dailytest',includeAnswers:true});
    expect(rOmit.status).toBe('ok');
    expect(rOmit.coverage.omissions).toContain('answerInfo requires student, testingNo and paperNo');
  });
});

describe('v3 composite student brief & report decoders (R25, R26, SH-R9)',()=>{
  test('readStudentBrief_runs_bounded_sections_degrades_independently_and_gates_bookLabel',async()=>{
    const {readStudentBrief}=await import('../src/entity-read-tools.ts');
    const officialCalls:unknown[]=[];
    const h=harness({
      getStudentList:()=>ok({student_list:[{user_key:Number(KEY),user_name:'Student A'}]}),
      GetMyCourseList:()=>ok({data:{teacher_list:[{teacher_pri_no:'1',teacher_name:'T1'}],course_list:[{course_key:'502',course_name:'Gauss 5-1-2',course_status:'1'}]}}),
      GetStudentClassStatusList:()=>ok({student_class_status_list:[{status:'active'}]}),
      getStudentExamResult:()=>ok({exam_result_list:Array.from({length:35},(_,i)=>({ass_no:1005,p_no:300+i,pri_no:Number(KEY),testing_no:400+i,testing_name:`DT ${i}`,apply_date:'2026-11-20',score:90}))}),
      appTestingList:()=>ok({data:{testing_list:[]}}),
      actTestingSearchList:()=>ok({testing_result_list:[]}),
    });
    // Invalid assessmentDays refused before LMS call
    const badDays:any=await readStudentBrief(h.ctx,{studentKey:KEY,assessmentDays:91});
    expect(badDays).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'assessment_days_invalid'});

    // Without bookLabel: bookReportSummary is omitted, assessments capped to 30, missing htmlPort degrades independently
    const r1:any=await readStudentBrief(h.ctx,{studentKey:KEY,date:'2026-11-25'},{
      htmlPort:null,
      official:{get:async(v)=>{officialCalls.push(v);return {status:'observed',raw:{block1:[{'1':'Gauss 5-1-2','4':'Student A'}],bunit_list:[]}}; }},
    });
    expect(r1.status).toBe('ok');
    expect(r1.courses.status).toBe('ok');
    expect(r1.dailyRecord).toMatchObject({status:'unavailable',reasonCode:'html_port_not_configured'});
    expect(r1.prestudy).toMatchObject({status:'unavailable',reasonCode:'html_port_not_configured'});
    expect(r1.assessments.status).toBe('ok');
    expect(r1.assessments.results).toHaveLength(30);
    expect(r1.bookReportSummary).toBeUndefined();
    expect(officialCalls).toHaveLength(0);

    // With bookLabel: calls official.get with renderPdf: false and returns compactBookReportSummary (no raw exam_result)
    const r2:any=await readStudentBrief(h.ctx,{studentKey:KEY,date:'2026-11-25',bookLabel:'Gauss 5-1-2'},{
      htmlPort:null,
      official:{get:async(v)=>{
        officialCalls.push(v);
        return {status:'observed',courseKey:'502',bookNo:'2558',raw:{
          block1:[{'1':'Gauss 5-1-2','2':'2026-11-01','3':'2026-11-25','4':'Student A'}],
          block2:[{'3':'88.5','4':'80.0'}],
          block5:[{'5':'-1'},{'5':'90'}],
          block6:[{'1':'75'}],
          block7:[{'1':'82'}],
          block8:[{'1':'A'}],
          bunit_list:[{'1':'Ch1','2':'90','3':'80',exam_result:[{secret:'raw'}]}],
        }};
      }},
    });
    expect(r2.status).toBe('ok');
    expect(officialCalls).toHaveLength(1);
    expect(officialCalls[0]).toMatchObject({reportType:'course_book',studentKey:KEY,bookLabel:'Gauss 5-1-2',renderPdf:false});
    expect(r2.bookReportSummary).toMatchObject({
      status:'ok',
      summary:{block6:{submissionProgressPercent:75},block7:{achievementPercent:82},block8:{gradeLetter:'A'},block5:{untakenCount:1},chapterCount:1},
    });
    expect(JSON.stringify(r2.bookReportSummary)).not.toContain('exam_result');
  });

  test('decodeCourseBookReport_verifyCourseBookReport_and_decodeReportView',async()=>{
    const {decodeCourseBookReport,verifyCourseBookReport}=await import('../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport');
    const {decodeReportView}=await import('../../../../../apps/academy/dc-gang-a/src/lms/reportViewClient');
    const raw={
      block1:[{'1':'Gauss 5-1-2','2':'2026-11-01','3':'2026-11-25','4':'Unlisted Student'}],
      block2:[{'3':'91','4':'79'}],
      block5:[{'5':'-1'}],
      block6:[{'1':'100'}],
      block7:[{'1':'91'}],
      block8:[{'1':'A+'}],
      bunit_list:[{'1':'Unit 1','2':'0','3':'0',exam_result:[{q:1}]}],
    };
    expect(()=>verifyCourseBookReport(raw,{studentName:'Other',studentKey:'10',courseKey:'20',bookNo:'30'})).toThrow('historical_key_unverified');
    const okUnlisted=verifyCourseBookReport(raw,{studentKey:'10',courseKey:'20',bookNo:'30'},{allowUnlistedStudent:true});
    expect(okUnlisted.metadata.bookTitle).toBe('Gauss 5-1-2');
    const dec=decodeCourseBookReport(raw);
    expect(dec.block5.untakenCount).toBe(1);
    expect(dec.block6.submissionProgressPercent).toBe(100);
    expect(dec.block7.achievementPercent).toBe(91);
    expect(dec.block8.gradeLetter).toBe('A+');
    expect(dec.chapters[0]!.untaken).toBe(true);
    const rv=decodeReportView('DiagReportView',{block1:[{a:1}],block2:[{b:2}],block4:[{c:3}]});
    expect(rv).toMatchObject({view:'DiagReportView',header:{a:1},areaSummary:[{b:2}],itemSummary:[{c:3}]});
  });
});
