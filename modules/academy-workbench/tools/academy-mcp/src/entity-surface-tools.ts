/** The 23-tool entity surface served by the `dailyrecord` endpoint (specs/academy-mcp/tool-surface.md R1 to R23): registers the
 * flat entity reads of U3a/U3b over the owner backend's ports, the review of a DailyRecord (with reconcile), and the flat
 * PDF tools that map their flat members onto the existing PC-executor services. No tool takes a selector (`view`, `scope`,
 * `kind`, `family`, `source`, `include`): modes are inferred from the members present, and a member that does not apply is ignored. */
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {readOnlyAnnotations} from './contracts.ts';
import {academyRoutingDescription} from './routing-context.ts';
import {structuredFailure} from './read-failure.ts';
import {toolResult} from './tool-result.ts';
import {
  readAssessmentResults,readItemInfo,readPaperGet,readStudentBrief,readStudentGet,readTextbookResults,resolveStudent,toEntityFailure,ASSESSMENT_TEST_TYPES,
  type EntityReadContext,
} from './entity-read-tools.ts';
import {registerHtmlReadTools,type HtmlReadPort} from './html-read-tools.ts';
import {dailyRecordEntityGet,dailyRecordEntityGetSchema,dailyRecordEntityGetDescription} from './dailyrecord-entity-read.ts';
import type {DailyRecordService} from './dailyrecord.ts';
import {dailyRecordReviewSchema,dailyRecordReconcileSchema} from './dailyrecord.ts';
import {needsReconciliation,studentExecutions} from './dailyrecord-workflow.ts';
import {preResolvedBindingsSchema} from './book-key-resolver.ts';
import type {OfficialReportPdfService} from './official-report-pdf.ts';
import type {PaperPrintPdfService} from './paper-print-pdf.ts';

export interface EntityPorts {entity:EntityReadContext;html:HtmlReadPort}
export interface SurfaceDeps {
  /** `null` while no owner LMS backend is configured: every read then answers `lms_backend_not_configured`. */
  ports:(()=>EntityPorts)|null;
  daily:DailyRecordService;
  official:OfficialReportPdfService;
  paperPrint:PaperPrintPdfService;
}

const result=toolResult;
const unavailable=()=>result({...structuredFailure({status:'unavailable',causeClass:'system_error',reasonCode:'lms_backend_not_configured',checked:['lms_backend'],
  nextAction:'Configure the owner LMS backend, then retry.'}),contract:'academy.read-failure/1'});
const invalid=(reasonCode:string,checked:string[],nextAction:string)=>result({...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode,checked,nextAction}),contract:'academy.read-failure/1'});

const text=z.string().trim().min(1).max(200);
const student={studentKey:text.optional(),studentName:text.optional()};

export const studentBriefSchema=z.object({...student,date:text.optional(),assessmentDays:z.number().int().min(1).max(90).optional(),bookLabel:text.optional(),preResolvedBindings:preResolvedBindingsSchema.optional()});
export const studentGetSchema=z.object({...student,courseKey:text.optional(),includeUnits:z.boolean().optional(),teacherKey:text.optional(),branchWide:z.boolean().optional(),includeReserved:z.boolean().optional()});
/** `unitCode` ("4", "4-5") and `sectionKind` ("필수예제") filter the sections by their title; `preResolvedBindings` is bridge-set like the book report's. */
export const textbookResultsSchema=z.object({...student,bookLabel:text.optional(),courseKey:text.optional(),bookNo:text.optional(),sourceTitles:z.array(text).max(64).optional(),
  unitCode:text.optional(),sectionKind:text.optional(),preResolvedBindings:preResolvedBindingsSchema.optional()});
export const assessmentResultsSchema=z.object({...student,startDate:text.optional(),endDate:text.optional(),testType:z.enum(ASSESSMENT_TEST_TYPES).optional(),sortDate:text.optional(),unitCode:text.optional(),testingNo:text.optional(),paperNo:text.optional(),teacherKey:text.optional(),includeAnswers:z.boolean().optional()});
export const paperGetSchema=z.object({paperNo:text.optional(),paperCode:text.optional(),testingNo:text.optional(),...student,printCase:z.enum(['teacher_paper','student_paper','answer_paper']).optional()});
export const itemInfoSchema=z.object({labels:z.array(text).min(1).max(32)});
/** `preResolvedBindings` is not a member of the published surface: the bridge sets it from `edu-academy-memory` (PC-R2) and drops any value a caller sends. */
export const bookReportSchema=z.object({...student,bookLabel:text.optional(),courseKey:text.optional(),bookNo:text.optional(),renderPdf:z.boolean().optional(),outputPath:z.string().max(512).optional(),
  preResolvedBindings:preResolvedBindingsSchema.optional()});
export const officialReportSchema=z.object({
  reportType:z.enum(['cism','diag','new_diag','formative','ganga','na_score','smart_book']),...student,
  testingNo:text.optional(),classNo:text.optional(),bookCode:text.optional(),paperNo:text.optional(),applyCode:text.optional(),date:text.optional(),renderPdf:z.boolean().optional(),outputPath:z.string().max(512).optional(),
});
export const paperPrintSchema=z.object({paperNo:text.optional(),printCase:z.enum(['teacher_paper','student_paper','answer_paper']).optional(),testingNo:text.optional(),attemptId:text.optional(),savedClinic:z.boolean().optional(),...student,outputPath:z.string().max(512).optional()});
/** The review of a DailyRecord write, or (reconcile true / resolution given) the reconcile of uncertain dispatches. All members optional at the schema: the service names what is missing. */
export const dailyRecordReviewToolSchema=z.object({
  ...dailyRecordReviewSchema.partial().shape,
  reconcile:z.boolean().optional(),resolution:dailyRecordReconcileSchema.shape.resolution,
}).strict();

type Handler=(input:any)=>Promise<unknown>;
function add(server:McpServer,name:string,title:string,description:string,inputSchema:z.ZodType,run:Handler,annotations:Record<string,unknown>={...readOnlyAnnotations,openWorldHint:true}){
  server.registerTool(name,{title,description:academyRoutingDescription(name,description),inputSchema,annotations} as never,(async(input:unknown)=>result(await run(input))) as never);
}

/** The student of a flat call as the LMS knows them: key and name, each verified against the other when both are given. */
async function studentOf(ctx:EntityReadContext,input:{studentKey?:string|undefined;studentName?:string|undefined}){
  return resolveStudent(ctx,{...(input.studentKey?{studentKey:input.studentKey}:{}),...(input.studentName?{studentName:input.studentName}:{})});
}

export function registerEntitySurface(server:McpServer,deps:SurfaceDeps){
  const withCtx=(run:(ctx:EntityReadContext,input:any)=>Promise<unknown>):Handler=>async input=>{
    if(!deps.ports)return unavailableData();
    return run(deps.ports().entity,input);
  };
  const unavailableData=()=>unavailable().structuredContent;
  add(server,'academy_student_brief_get','Bounded 1-call student lesson brief',
    '1-call bounded student prep: courses/classStatus, read-only dailyRecord, prestudy (<=10), assessments (<=30, assessmentDays 1..90 default 30), and optional compact bookReportSummary when bookLabel is set.',
    studentBriefSchema,async input=>{
      if(!deps.ports)return unavailableData();
      const p=deps.ports();
      return readStudentBrief(p.entity,input,{htmlPort:p.html,official:deps.official});
    });
  add(server,'academy_student_get','Student, courses and teachers',
    'Roster (no student given; optional teacherKey, branchWide, includeReserved) or one student: courses (active and completed, with teacherKey and teacherName), workbooks, class status, optional units. studentKey and/or studentName.',
    studentGetSchema,withCtx((ctx,i)=>readStudentGet(ctx,i)));
  add(server,'academy_textbook_results_get','Textbook section results (O/X) and wrong items',
    'Per-section scores, O/X items (with difficulty) and wrongItems/clinicEligible of one student book. bookLabel resolves the book (live, cache, memory, course list); courseKey+bookNo address an archived book. unitCode (4, 4-5) and sectionKind (필수예제) filter sections.',
    textbookResultsSchema,withCtx((ctx,i)=>readTextbookResults(ctx,i)));
  add(server,'academy_assessment_results_get','DA/FA/NA/DailyTest/new diagnosis results',
    'Test results of one student or teacher (optional teacherKey): startDate..endDate (default last 90 days), testType all|da|fa|na|dailytest|new_diag; unitCode (4-4, 2-4-4) filters by title; includeAnswers with student+testingNo+paperNo adds answer sheet.',
    assessmentResultsSchema,withCtx((ctx,i)=>readAssessmentResults(ctx,i)));
  add(server,'academy_paper_get','Exam paper items, scores and attempt',
    'One paper by paperNo or printed paperCode (#...): items and score weights; testingNo adds that attempt.',
    paperGetSchema,withCtx((ctx,i)=>readPaperGet(ctx,i)));
  add(server,'academy_item_info_get','Item answers by label',
    'Official answers and unit/pattern names of up to 32 numeric item labels; unknown labels come back in notFoundLabels.',
    itemInfoSchema,withCtx((ctx,i)=>readItemInfo(ctx,i)));

  // The four HTML-backed reads of U3b: prestudy, attendance, CISM, textbook catalog.
  const htmlPort=deps.ports?()=>deps.ports!().html:()=>null;
  registerHtmlReadTools(server,htmlPort);
  add(server,'academy_dailyrecord_get','DailyRecord (수업일지) of a student',dailyRecordEntityGetDescription,dailyRecordEntityGetSchema,
    async input=>deps.ports?dailyRecordEntityGet(input,{...deps.ports().html,
      ...(deps.daily?.workflow?{listOpenAttempts:async({studentKey,dates,teacherKey})=>{
        const dateSet=new Set(dates);
        return studentExecutions(deps.daily.workflow!.store,{sourceNamespace:'academy.lms.dayrecord',teacherId:teacherKey,studentId:studentKey,lessonDate:dates[0]??'2000-01-01'})
          .filter(e=>needsReconciliation(e.state)&&dateSet.has(e.record.scope.lessonDate))
          .map(e=>({requestRef:e.record.requestRef,lessonDate:e.record.scope.lessonDate,field:e.record.field,effectRecordKey:e.record.effectRecordKey,executionState:e.state,recordedAt:e.record.recordedAt}));
      }}:{}),
      issueObservationHandle:async({studentKey,displayName,lessonDate,teacherKey})=>{
        try{
          const currentRequestRef='entity-read-'+randomUUID();
          const backend=deps.daily.backend as unknown;
          if(displayName&&backend&&typeof backend==='object'&&'registerResolvedStudent' in backend&&typeof (backend as {registerResolvedStudent?:unknown}).registerResolvedStudent==='function'){
            (backend as {registerResolvedStudent:(ref:string,key:string,name:string,date?:string)=>void}).registerResolvedStudent(currentRequestRef,studentKey,displayName,lessonDate);
          }
          const context={schemaVersion:'academy.dailyrecord-user-context/1',purpose:'Owner-scoped DailyRecord authoring observation',currentRequestRef,
            scope:{sourceNamespace:'academy.lms.dayrecord',teacherId:teacherKey,studentId:studentKey,lessonDate},
            selectedFields:['progress','homework','lessonMemo','attendance','dailyTestAssessment','previousHomeworkAssessment'],memoAnswer:{kind:'not_supplied'},facts:[]};
          const intake=await deps.daily.intake({context}) as {observationHandle?:string|null;observationPersistence?:string};
          return intake.observationHandle&&intake.observationPersistence==='owner_durable'
            ?{observationHandle:intake.observationHandle,persistence:'owner_durable',boundTo:{scope:context.scope,currentRequestRef:context.currentRequestRef}}:null;
        }catch{return null;}
      }}):unavailableData());

  // Review: the step 2 of a DailyRecord write, and the reconcile of uncertain dispatches (reconcile true or a resolution).
  add(server,'academy_dailyrecord_review','DailyRecord review / reconcile',
    'Step 2 of a DailyRecord write (get, review, save, get): {observationHandle, proposals:[{field,value}]} -> prepared with reviewDigest, or held with blockers. No write. reconcile:true with context (and optional resolution) classes uncertain saves as persisted, not_persisted or conflict.',
    dailyRecordReviewToolSchema,async input=>{
      const {reconcile,resolution,...rest}=input as z.infer<typeof dailyRecordReviewToolSchema>;
      if(reconcile===true||resolution!==undefined)return deps.daily.reconcile({context:rest.context,...(resolution?{resolution}:{}),...(rest.actor?{actor:rest.actor}:{}),...(rest.attribution?{attribution:rest.attribution}:{})});
      return deps.daily.review(rest);
    },{...readOnlyAnnotations,openWorldHint:true});

  // Unified JSON+PDF report tools (renderPdf default false; PC executor on renderPdf: true or outputPath).
  add(server,'academy_book_report_get','Course-book report JSON / PDF (active or completed book)',
    'Decoded course-book report JSON (block1..12) by default; set renderPdf: true or outputPath to render official PDF on the PC. studentKey/studentName; bookLabel or courseKey+bookNo. No upload.',
    bookReportSchema,async input=>{
      if(!deps.ports)return unavailableData();
      const ctx=deps.ports().entity;
      try{
        const s=await resolveStudent(ctx,{...(input.studentKey?{studentKey:input.studentKey}:{}),...(input.studentName?{studentName:input.studentName}:{})},{branchWide:true});
        return await deps.official.get({reportType:'course_book',studentKey:s.studentKey,...(s.studentName?{displayName:s.studentName}:{}),
          ...(input.bookLabel!==undefined?{bookLabel:input.bookLabel}:{}),...(input.courseKey!==undefined?{courseKey:input.courseKey}:{}),
          ...(input.bookNo!==undefined?{bookNo:input.bookNo}:{}),...(input.preResolvedBindings!==undefined?{preResolvedBindings:input.preResolvedBindings}:{}),
          ...(input.renderPdf!==undefined?{renderPdf:input.renderPdf}:{}),...(input.outputPath!==undefined?{outputPath:input.outputPath}:{})});
      }catch(error){return toEntityFailure(error,['academy_book_report_get']);}
    },{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true});
  add(server,'academy_official_report_get','Official report JSON / PDF (cism, diag, new_diag, formative, ganga, na_score, smart_book)',
    'Decoded official StudyQ report JSON + lossless raw by default; set renderPdf: true or outputPath to render official PDF on the PC. cism: date. diag|formative|ganga|na_score: student + testingNo (classNo default 0). smart_book: student + bookCode. new_diag: paperNo + applyCode.',
    officialReportSchema,async input=>{
      try{
        const t=input.reportType as string,missing=(...k:string[])=>k.filter(x=>input[x]===undefined);
        const need=t==='cism'?[]:t==='new_diag'?missing('paperNo','applyCode'):t==='smart_book'?missing('bookCode'):missing('testingNo');
        if(need.length)return invalid('required_member_missing:'+need.join(','),need,'Give '+need.join(', ')+' for reportType '+t+'.').structuredContent;
        const base:Record<string,unknown>={reportType:t,...(input.renderPdf!==undefined?{renderPdf:input.renderPdf}:{}),...(input.outputPath!==undefined?{outputPath:input.outputPath}:{})};
        if(t==='cism')return await deps.official.get({...base,params:{scope:'week',...(input.date!==undefined?{date:input.date}:{})}});
        if(t==='new_diag')return await deps.official.get({...base,params:{paperNo:input.paperNo,applyCode:input.applyCode}});
        let name=input.studentName as string|undefined;
        let studentKey=input.studentKey as string|undefined;
        if(!name||studentKey!==undefined){
          if(!deps.ports)return unavailableData();
          const s=await resolveStudent(deps.ports().entity,{...(studentKey?{studentKey}:{}),...(name?{studentName:name}:{})},{branchWide:true});
          studentKey=s.studentKey;
          name=s.studentName??name;
        }
        const params=t==='smart_book'?{bookCode:input.bookCode}:{testingNo:input.testingNo,classNo:input.classNo??'0'};
        return await deps.official.get({...base,...(name!==undefined?{displayName:name}:{}),...(studentKey!==undefined?{studentKey}:{}),params});
      }catch(error){return toEntityFailure(error,['academy_official_report_get']);}
    },{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true});
  add(server,'academy_paper_print_pdf_get','Print PDFs of a paper, score paper, or saved clinic attempt',
    'Native PDFs made on the PC. paperNo (+printCase, default teacher_paper) prints the paper; testingNo + student prints that attempt\'s score paper; attemptId reprints a saved clinic paper (kept copy, read-only); savedClinic true + testingNo (the clinic\'s source attempt) + student reprints the newest saved clinic paper of that attempt from the same kept copy (similar + answer, read-only; clinic_paper_not_retained when none is held).',
    paperPrintSchema,async input=>{
      try{
        const out=input.outputPath!==undefined?{outputPath:input.outputPath}:{};
        // MJ-5: modes do not mix; neither member silently wins.
        if(input.attemptId!==undefined&&(input.paperNo!==undefined||input.testingNo!==undefined)){
          return invalid('paper_print_mode_conflict',['attemptId',...(input.paperNo!==undefined?['paperNo']:[]),...(input.testingNo!==undefined?['testingNo']:[])],'Give paperNo, testingNo with the student, or attemptId (clinic reprint), not more than one.').structuredContent;
        }
        if(input.testingNo!==undefined&&input.paperNo!==undefined)return invalid('paper_no_testing_no_conflict',['paperNo','testingNo'],'Give paperNo (print the paper) or testingNo with the student (print that attempt\'s score paper), not both.').structuredContent;
        if(input.savedClinic===true){
          if(input.attemptId!==undefined||input.paperNo!==undefined||input.printCase!==undefined)return invalid('paper_print_mode_conflict',['savedClinic',...(input.attemptId!==undefined?['attemptId']:[]),...(input.paperNo!==undefined?['paperNo']:[]),...(input.printCase!==undefined?['printCase']:[])],'savedClinic takes testingNo (the source attempt) with the student only.').structuredContent;
          if(input.testingNo===undefined)return invalid('required_member_missing:testingNo',['testingNo'],'savedClinic needs testingNo (the clinic\'s source attempt) with the student.').structuredContent;
          if(!deps.ports)return unavailableData();
          const s=await studentOf(deps.ports().entity,input);
          return await deps.paperPrint.get({source:'clinic_saved',testingNo:input.testingNo,studentKey:s.studentKey,...out});
        }
        if(input.attemptId!==undefined){
          return await deps.paperPrint.get({source:'clinic_attempt',attemptId:input.attemptId,...out});
        }
        if(input.testingNo!==undefined){
          if(!deps.ports)return unavailableData();
          const s=await studentOf(deps.ports().entity,input);
          return await deps.paperPrint.get({source:'result',testingNo:input.testingNo,studentKey:s.studentKey,...out});
        }
        if(input.paperNo===undefined)return invalid('required_member_missing:paperNo',['paperNo','testingNo','attemptId'],'Give paperNo, testingNo with the student, or attemptId.').structuredContent;
        return await deps.paperPrint.get({source:'paper',paperNo:input.paperNo,...(input.printCase?{printCase:input.printCase}:{}),...out});
      }catch(error){return toEntityFailure(error,['academy_paper_print_pdf_get']);}
    },{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true});
}

/** The studentKey of a clinic review that gave only studentName (entity ports resolve it); other members pass unchanged. */
export function clinicReviewPreparer(ports:(()=>EntityPorts)|null){
  return async(raw:Record<string,unknown>):Promise<Record<string,unknown>>=>{
    const {studentName,...rest}=raw as {studentName?:string}&Record<string,unknown>;
    // MJ-5: key and name together are verified against each other (student_key_name_conflict) before the name is dropped.
    if(rest.studentKey!==undefined&&typeof studentName==='string'&&ports)await resolveStudent(ports().entity,{studentKey:String(rest.studentKey),studentName});
    if(rest.studentKey!==undefined||typeof studentName!=='string'||!ports)return rest;
    const s=await resolveStudent(ports().entity,{studentName});
    return {...rest,studentKey:s.studentKey};
  };
}
