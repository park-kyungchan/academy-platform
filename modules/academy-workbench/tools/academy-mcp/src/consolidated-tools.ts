/** The public tools of `academy_operations` (specs/academy-mcp/tool-surface.md): 24 flat entity tools, no selector, no composition.
 * Every tool but `academy_runtime_identity` (the bridge's own) is served by its own name on the `dailyrecord` endpoint
 * (src/entity-surface-tools.ts and the gated-write modules). `release/surface.json` is built from this module by
 * scripts/build-surface.ts and never edited by hand. This module imports nothing, so the build and the install
 * script `install/composition_entries.ts` run without the module's dependencies.
 * The displayed schemas name members compactly; what a call may hold is decided by the registry schema of the endpoint tool. */

type Json={[key:string]:unknown};
const str:Json={type:'string'},int:Json={type:'integer'},bool:Json={type:'boolean'},obj:Json={type:'object'},arr:Json={type:'array'},num:Json={type:'number'};
const strs:Json={type:'array',items:str};
const oneOf=(...values:string[]):Json=>({type:'string',enum:values});
const sha:Json={type:'string',pattern:'^[a-f0-9]{64}$'};
const fieldNames=['progress','homework','lessonMemo','attendance','dailyTestAssessment','previousHomeworkAssessment'];
const printCases=oneOf('teacher_paper','student_paper','answer_paper');
/** `additionalProperties:false` on every tool (U8 MJ-5): a member that is not listed is refused by the endpoint (`invalid_input`, src/strict-input.ts), never ignored. The bridge-set `preResolvedBindings` is not listed. */
const schema=(properties:Json,required:string[]=[]):Json=>({type:'object',properties,...(required.length?{required}:{}),additionalProperties:false});
/** Every student-scoped tool takes the key, the name, or both (equal when both are given). */
const who={studentKey:str,studentName:str};

export interface SurfaceTool{name:string;title:string;description:string;inputSchema:Json}

export const surfaceTools:readonly SurfaceTool[]=[
 {name:'academy_runtime_identity',title:'MCP release 정보',
  description:'This server\'s release: generation, surfaceSha256, bridge digest, endpoints and the tool list of the pinned surface. No arguments, no LMS request.',
  inputSchema:schema({})},
 {name:'academy_student_brief_get',title:'학생 수업 준비 요약',
  description:'1-call bounded student prep: courses/classStatus, read-only dailyRecord, prestudy (<=10), assessments (<=30, assessmentDays 1..90 default 30), optional compact bookReportSummary when bookLabel is set.',
  inputSchema:schema({...who,date:str,assessmentDays:int,bookLabel:str})},
 {name:'academy_student_get',title:'학생·수강·담당 교사',
  description:'No student: teacher/colleague roster (teacherKey, branchWide, includeReserved). With studentKey/studentName: student, teachers, courses (active/completed), workbooks, class status; courseKey or includeUnits adds units.',
  inputSchema:schema({...who,courseKey:str,includeUnits:bool,teacherKey:str,branchWide:bool,includeReserved:bool})},
 {name:'academy_textbook_results_get',title:'교재 소단원 결과(O/X)',
  description:'Textbook section scores, O/X items and wrong items of one student. Without bookLabel it lists the books; bookLabel (가우스 5-1-2) or courseKey+bookNo select one (also a completed book); sourceTitles, unitCode (4, 4-5) or sectionKind (필수예제) narrow the sections; each section has wrongItems, clinicEligible and items[].difficulty.',
  inputSchema:schema({...who,bookLabel:str,courseKey:str,bookNo:str,sourceTitles:strs,unitCode:str,sectionKind:str})},
 {name:'academy_assessment_results_get',title:'DA·FA·NA·DT·신입진단 결과',
  description:'Test results with score, teacher, class, paperNo, testingNo. startDate..endDate (default 90d), testType all|da|fa|na|dailytest|new_diag, unitCode, teacherKey, includeAnswers (with student+testingNo+paperNo). No student: teacher tests.',
  inputSchema:schema({...who,startDate:str,endDate:str,testType:oneOf('all','da','fa','na','dailytest','new_diag'),sortDate:str,unitCode:str,testingNo:str,paperNo:str,teacherKey:str,includeAnswers:bool})},
 {name:'academy_paper_get',title:'시험지 문항·배점',
  description:'One paper: paperNo or printed paperCode (#...): title, items, score weights; testingNo adds that attempt\'s detail.',
  inputSchema:schema({paperNo:str,paperCode:str,testingNo:str,...who,printCase:printCases})},
 {name:'academy_item_info_get',title:'문항 번호 → 정답·단원',
  description:'Official answer, unit and pattern of up to 32 numeric item labels. Unknown labels are listed in notFoundLabels.',
  inputSchema:schema({labels:strs},['labels'])},
 {name:'academy_textbook_catalog_get',title:'교재 목차·카탈로그',
  description:'With book (가우스 5-1-2, +unit 6, 6-5 or 2-4-5): units, pages, chapter assessments and structure (대단원-중단원-소단원 names, section components, each unit\'s LMS, DailyTest and DailyRecord code with its basis) from kept data, no LMS request. Otherwise the LMS textbook PDF catalog (schoolLevel, documentKind, query); downloadDocumentRef saves one catalog PDF.',
  inputSchema:schema({book:str,unit:str,schoolLevel:oneOf('elementary','middle','high'),documentKind:oneOf('sample','answer','repair','daily','other','all'),query:str,downloadDocumentRef:str})},
 {name:'academy_prestudy_get',title:'예습영상·AI 리포트',
  description:'Prestudy videos: waiting[], completed[], summary[]; status all|waiting|completed; optional teacherKey for colleague queues. prestudyKey or analysisKey gives detail and AI report (scores, sections).',
  inputSchema:schema({...who,status:oneOf('all','waiting','completed'),prestudyKey:str,analysisKey:str,teacherKey:str})},
 {name:'academy_dailyrecord_get',title:'수업일지 조회',
  description:'DailyRecord (수업일지) of a student: fields of date (default today) or dates (up to 14), openAttempts[], authoringHandle.observationHandle for a write when forWrite is true. teacherKey reads another teacher\'s record where the LMS allows.',
  inputSchema:schema({...who,date:str,dates:strs,teacherKey:str,forWrite:bool})},
 {name:'academy_dailyrecord_review',title:'수업일지 문안 검토',
  description:'Step 2 of a DailyRecord write (get, review, save, get): {observationHandle, proposals:[{field, value}]} -> prepared with reviewDigest, or held with blockers. No write. reconcile true with context (and resolution) classes uncertain saves as persisted, not_persisted or conflict.',
  inputSchema:schema({observationHandle:str,proposals:{type:'array',items:schema({field:oneOf(...fieldNames),value:str,decision:obj},['field','value'])},context:obj,cismObservationHandle:str,reconcile:bool,resolution:obj})},
 {name:'academy_dailyrecord_save',title:'수업일지 저장(LMS 쓰기)',
  description:'Step 3: writes the reviewed fields and reads them back: saved, or held with reasonCode. Only after review returned prepared and the user asked to save: {reviewDigest, instruction: the user\'s message verbatim}. Never retried.',
  inputSchema:schema({reviewDigest:sha,instruction:{anyOf:[str,obj]},observationHandle:str,proposals:arr,context:obj},['reviewDigest'])},
 {name:'academy_cism_get',title:'주간·월별 CISM',
  description:'Weekly CISM report of the week containing date (default today): reportSha256, fields[]; month (YYYY-MM) gives every week of the month. Optional teacherKey reads a colleague\'s CISM report.',
  inputSchema:schema({date:str,month:str,teacherKey:str})},
 {name:'academy_cism_weekly_review',title:'주간 CISM 문안 검토',
  description:'Step 2 of a CISM write: checks the changes against the week and answers reviewDigest. No write. expectedReportSha256 from academy_cism_get; request {requestRef, instruction}; changes[] {fieldRef, before, after, evidenceRefs}.',
  inputSchema:schema({date:str,expectedReportSha256:sha,request:obj,changes:arr},['date','expectedReportSha256','request','changes'])},
 {name:'academy_cism_weekly_save',title:'주간 CISM 저장(LMS 쓰기)',
  description:'Step 3: writes the reviewed CISM fields and reads them back: persisted. Same date, expectedReportSha256, request, changes as the review plus its reviewDigest. Never repeat a failed save.',
  inputSchema:schema({date:str,expectedReportSha256:sha,request:obj,changes:arr,reviewDigest:sha},['date','expectedReportSha256','request','changes','reviewDigest'])},
 {name:'academy_attendance_get',title:'출결',
  description:'The teacher\'s attendance log: rows and groups[]; date or startDate..endDate (within one month, up to 31 days), optional groupKey.',
  inputSchema:schema({date:str,startDate:str,endDate:str,groupKey:str})},
 {name:'academy_alimtalk_get',title:'알림톡 발송 내역',
  description:'Read-only Alimtalk send history (AlimtalkList). Optional studentKey/studentName and startDate..endDate filter rows. Never sends messages.',
  inputSchema:schema({...who,startDate:str,endDate:str})},
 {name:'academy_book_report_get',title:'교재 학습 리포트 JSON/PDF',
  description:'Decoded textbook report JSON (block1..12) of one student book (active or completed); renderPdf true or outputPath renders official PDF on the PC. bookLabel or courseKey+bookNo. No upload.',
  inputSchema:schema({...who,bookLabel:str,courseKey:str,bookNo:str,renderPdf:bool,outputPath:str})},
 {name:'academy_official_report_get',title:'공식 리포트 JSON/PDF',
  description:'Decoded official StudyQ report JSON + raw; renderPdf true or outputPath renders PDF on the PC. cism: date. diag|formative|ganga|na_score: student + testingNo (classNo default 0). smart_book: student + bookCode. new_diag: paperNo + applyCode.',
  inputSchema:schema({reportType:oneOf('cism','diag','new_diag','formative','ganga','na_score','smart_book'),...who,testingNo:str,classNo:str,bookCode:str,paperNo:str,applyCode:str,date:str,renderPdf:bool,outputPath:str},['reportType'])},
 {name:'academy_paper_print_pdf_get',title:'시험지·채점지 인쇄 PDF',
  description:'Native print PDFs on the PC: paperNo (+printCase, default teacher_paper) for a paper; testingNo + student for score paper; attemptId, or savedClinic + testingNo + student, reprints a saved clinic paper (kept copy). pdfs[] in owner root. pc_busy: retry later.',
  inputSchema:schema({paperNo:str,printCase:printCases,testingNo:str,attemptId:str,savedClinic:bool,...who,outputPath:str})},
 {name:'academy_clinic_paper_review',title:'오답·클리닉지 검토',
  description:'Read-only review of a wrong-note paper (courseKey+bookNo, testingNos from academy_textbook_results_get) or a clinic paper (sourceTestingNo, clinicMode multiply|divide|custom). Answers change, reviewToken.',
  inputSchema:schema({...who,courseKey:str,bookNo:str,testingNos:strs,sourceTestingNo:str,clinicMode:oneOf('multiply','divide','custom'),createSimilar:bool,similarCount:num,createAdvance:bool,advanceCount:num,patList:arr})},
 {name:'academy_clinic_paper_save',title:'오답·클리닉지 저장(LMS 쓰기)',
  description:'Creates the reviewed paper once, only after the teacher approves: reviewToken, userApproved true, the reviewed change. saved after readback, else unverified: no retry. printPdf true: also its PDFs on the PC.',
  inputSchema:schema({reviewToken:sha,userApproved:bool,change:obj,printPdf:bool},['reviewToken','userApproved','change'])},
 {name:'academy_exam_paper_review',title:'시험지 출제·배정 검토',
  description:'Read-only review of an exam for named students: courseNo = unit exam; sourcePaperNo or items [{key,type obj|sbj|des}] = FA. targets [{studentName, studentKey}], start/end YYYY-MM-DDTHH:MM. Answers change, preview, reviewToken.',
  inputSchema:schema({testName:str,testgubunNo:int,targets:arr,start:str,end:str,testingMinutes:int,courseNo:int,sourcePaperNo:str,items:arr},['testName','testgubunNo','targets','start','end','testingMinutes'])},
 {name:'academy_exam_paper_save',title:'시험지 출제·배정 저장(LMS 쓰기)',
  description:'Creates and assigns the reviewed exam once, only after the teacher approves: reviewToken, userApproved true, the reviewed change. saved after readback, else unverified: no retry.',
  inputSchema:schema({reviewToken:sha,userApproved:bool,change:obj},['reviewToken','userApproved','change'])},
];

export const surfaceOrder=surfaceTools.map(t=>t.name);
/** The tools that carry a LMS write: their calls always log in fresh and are never retried (DR-R5). */
export const saveTools=surfaceOrder.filter(n=>n.endsWith('_save'));
/** Public tools and hidden route tools of the retired surfaces (38 names; install/registry_surface_install.py and install/loop_install.py carry the same set, tests/tool-surface.test.ts): absent from a new generation's registry and surface (TS-R3). */
export const retiredToolNames:readonly string[]=['academy_runtime_inspect','academy_student_resolve','academy_dailytest_history','academy_paper_inspect',
 'academy_textbook_section_results_get','academy_clinic_paper_status_get','academy_item_lookup','academy_textbook_toc_get','academy_textbook_units_get','academy_lms_schedule_get','academy_student_history_get',
 'academy_capabilities','academy_source_read_contracts','academy_paper_read_contracts','academy_dailyrecord_intake','academy_dailyrecord_execution_status','academy_dailyrecord_reconcile',
 'academy_student_metadata_get','academy_daily_test_inventory','academy_item_section_trace','academy_item_answer_lookup','academy_textbook_catalog','academy_textbook_pdf',
 'academy_prestudy_report_get','academy_cism_weekly_get','academy_cism_month','academy_paper_headers','academy_paper_definition_lookup','academy_printed_paper_lookup',
 // Earlier bridge compositions and upstream endpoint tools that no endpoint or composition serves any more (`academy_dailytest_history_with_headers` was the
 // composition that `academy_dailytest_history` replaces); an older registry or surface may still name them. One list for the bridge and both installers.
 'academy_runtime_read_admission','academy_item_label_scope','academy_find_item_labels','academy_review_type_questions','academy_cism_section','academy_student_metadata','academy_textbook_section_results','academy_query','academy_source_status','academy_dailytest_history_with_headers','academy_book_report_pdf_get','academy_official_report_pdf_get'];
export const retiredEndpointNames:readonly string[]=['paper1','paper2','saved'];

/** `release/surface.json` as built from this module. */
export function surfaceDocument(){
  if(new Set(surfaceOrder).size!==surfaceOrder.length)throw Error('surface_definition_incomplete');
  return {schemaVersion:'academy.mcp-surface/1' as const,tools:surfaceTools.map(t=>({name:t.name,title:t.title,description:t.description,inputSchema:t.inputSchema}))};
}

/** No bridge composition exists any more; the names stay as empty sets for the endpoint inventory and the installers. */
export const consolidatedNames=new Set<string>();
export const compositionUpstreams=new Set<string>();
export function compositionEntries():never[]{return [];}
export function isCompositionEntry(_entry:{upstreamName:string;tool:{name:string}}):false{return false;}
