import {lstat,mkdir,realpath} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {z} from 'zod';
import {readFailureResult} from './read-failure.ts';
import {directKeySchema} from './dailyrecord.ts';
import {preResolvedBindingsSchema,type PreResolvedBinding} from './book-key-resolver.ts';
import {PcExecutorError,pcDiagnosticOf,type PcExecutor,type PcRendered,type ReportInfoKeys} from './pc-executor.ts';
import {academyDateInputSchema,resolveAcademyDate,resolvedDateOf,withResolvedDate,type BookSelection} from './read-input.ts';
import {courseBookSummary,decodeCourseBookReport,type CourseBookReport} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport';
import type {CismBlockRead} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol';
import {decodeReportView,SMART_BOOK_CODE} from '../../../../../apps/academy/dc-gang-a/src/lms/reportViewClient';
import {stripSensitive} from './entity-read-tools.ts';

/** The official StudyQ report PDFs, made by the original `StudyQReport.exe` on the user's Windows PC (src/pc-executor.ts,
 * specs/academy-mcp/pc-executor.md) from the Academy server's answer, passed verbatim. `reportType` `course_book` is served by
 * `academy_book_report_pdf_get` (student, `bookLabel` or `courseKey` and `bookNo`); the other seven by
 * `academy_official_report_pdf_get`: `cism` (`date`, default today, a week), `diag`/`formative`/`ganga`/`na_score` (student,
 * `testingNo`, `classNo` default `'0'`, optional `limitDate`), `new_diag` (`paperNo`, `applyCode`, optional `collegeKey`),
 * `smart_book` (student, `bookCode`). All members are flat; one that a report type does not use is ignored. Neither tool uploads
 * (pc-executor.md R16): the uploader of pc-executor.md R23 sends a PDF on. */
export const officialReportTypes=['course_book','cism','diag','new_diag','formative','ganga','na_score','smart_book'] as const;
/** The report types read from one student's `ReportViewServlet` view by test number and class. */
const testingViews={diag:'DiagReportView',formative:'FaView',ganga:'GaReportView',na_score:'NaScoreResultView'} as const;
type TestingReportType=keyof typeof testingViews;
const isTestingType=(type:string):type is TestingReportType=>Object.hasOwn(testingViews,type);
const name=z.string().trim().min(1).max(200);
/** `classNo`: 0 (the class of the test results the LMS lists for a student) or a positive key; `'0'` when not given. */
const classNoSchema=z.union([z.literal('0'),directKeySchema]);
const dateSchema=z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);
/** The flat members of every report type (specs/academy-mcp/pc-executor.md PC-R1). A member a report type does not use is ignored, never
 * refused. `params` is the earlier nested form: its members are merged under the flat ones, which win. `preResolvedBindings` is set
 * by the bridge only (PC-R2): the active `edu-academy-memory` bindings of the student, read where the store is readable. */
const flatMembers={
  displayName:name.optional(),studentName:name.optional(),studentKey:directKeySchema.optional(),
  bookLabel:name.optional(),courseKey:directKeySchema.optional(),bookNo:directKeySchema.optional(),
  testingNo:directKeySchema.optional(),classNo:classNoSchema.optional(),limitDate:dateSchema.optional(),
  paperNo:directKeySchema.optional(),applyCode:z.string().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/).refine(v=>v.trim()===v).optional(),
  collegeKey:directKeySchema.optional(),bookCode:z.string().regex(SMART_BOOK_CODE).optional(),
  scope:z.enum(['week','month']).optional(),date:academyDateInputSchema.optional(),month:z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/).optional(),
  preResolvedBindings:preResolvedBindingsSchema.optional(),
  renderPdf:z.boolean().optional(),
};
export const officialReportPdfGetSchema=z.preprocess(raw=>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return raw;
  const {params,...flat}=raw as Record<string,unknown>;
  return params&&typeof params==='object'&&!Array.isArray(params)?{...(params as Record<string,unknown>),...flat}:flat;
},z.object({reportType:z.enum(officialReportTypes),...flatMembers,outputPath:z.string().min(5).max(512).optional()}).strict().superRefine((v,c)=>{
  if(v.displayName!==undefined&&v.studentName!==undefined&&v.displayName!==v.studentName)c.addIssue({code:'custom',path:['studentName'],message:'name_conflict'});
  const needs=(k:keyof typeof v)=>{if(v[k]===undefined)c.addIssue({code:'custom',path:[k],message:k+'_required'});};
  const student=()=>{if(v.displayName===undefined&&v.studentName===undefined&&v.studentKey===undefined)c.addIssue({code:'custom',path:['studentKey'],message:'student_selector_required'});};
  if(v.reportType==='cism'&&v.scope==='month'&&v.month===undefined)needs('month');
  if(isTestingType(v.reportType)){student();needs('testingNo');}
  if(v.reportType==='smart_book'){student();needs('bookCode');}
  if(v.reportType==='new_diag'){needs('paperNo');needs('applyCode');}
  if(v.reportType==='course_book')student();
}).transform(v=>({...v,classNo:v.classNo??'0'})));
export type OfficialReportPdfGet=z.output<typeof officialReportPdfGetSchema>;

export interface CourseBookReportBackend {
  /** The block data of the CISM week of `date` (`CismChartMain`, as its page function `makeCISMJSonData` builds it), for `reportType` `cism`. */
  readCismBlockData?(date:string):Promise<CismBlockRead>;
  /** `DiagReportView`, `FaView`, `GaReportView` or `NaScoreResultView` of one student (direct-key-lookup.md R8), for
   * `reportType` `diag`, `formative`, `ganga` and `na_score`. */
  readStudentReportView?(input:{view:'DiagReportView'|'FaView'|'GaReportView'|'NaScoreResultView';displayName?:string;studentKey?:string;testingNo:string;classNo:string;limitDate?:string}):Promise<{student:{studentId:string;displayName:string|null};raw:Record<string,unknown>}>;
  /** `SmartBookReportView` of one student and book (direct-key-lookup.md R8), for `reportType` `smart_book`. */
  readSmartBookReportView?(input:{displayName?:string;studentKey?:string;bookCode:string}):Promise<{student:{studentId:string;displayName:string|null};raw:Record<string,unknown>}>;
  /** `NewStudentReportView` of one application (direct-key-lookup.md R8), for `reportType` `new_diag`. */
  readNewStudentReportView?(input:{paperNo:string;applyCode:string;collegeKey?:string}):Promise<{raw:Record<string,unknown>}>;
  readCourseBookReportByName(input:{displayName?:string;bookLabel?:string;courseKey?:string;bookNo?:string;studentKey?:string;preResolvedBindings?:readonly PreResolvedBinding[]}):Promise<
    {kind:'report';student:{studentId:string;displayName:string|null};courseKey:string;bookNo:string;bindingSource?:'historical_key_registry'|'book_keys_cache'|'edu_academy_memory';report:CourseBookReport;bookSelection?:BookSelection}
    |{kind:'interview_required';student:{studentId:string;displayName:string|null};bindings:{bookLabel:string;bookNo:string;hint?:string}[];reason:string;observedAt:string;bookSelection?:BookSelection}>;
}

/** The owner output root: a real directory (made 0700 when absent), not a symbolic link. */
export async function qualifiedOutputRoot(root:string):Promise<string>{
  await mkdir(root,{recursive:true,mode:0o700});
  const stat=await lstat(root);
  if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('output_root_unqualified');
  const real=await realpath(root);
  if(real!==resolve(root))throw Error('output_root_unqualified');
  return real;
}
/** The PDF path of one call: `outputPath` (a `.pdf` name with no `..`, resolved against the root,
 * whose real parent directory lies inside the real root), else
 * `<root>/<reportType>-<bookNo>-<YYYYMMDDTHHMMSSZ>.pdf`, which holds no personal value. An
 * existing file refuses with output_exists. */
export async function officialReportPath(rootReal:string,outputPath:string|undefined,reportType:string,bookNo:string|null,now:Date):Promise<string>{
  return absentOutputPath(await officialReportTarget(rootReal,outputPath,reportType,bookNo,now));
}
/** The path rule of `officialReportPath` without the check that the file does not exist yet. */
export async function officialReportTarget(rootReal:string,outputPath:string|undefined,reportType:string,bookNo:string|null,now:Date):Promise<string>{
  let target:string;
  if(outputPath!==undefined){
    if(!outputPath.endsWith('.pdf')||basename(outputPath)==='.pdf'||outputPath.split(/[\\/]/).includes('..')||outputPath.includes('\0'))throw Error('output_path_invalid');
    const wanted=resolve(rootReal,outputPath);
    let parent:string;
    try{parent=await realpath(dirname(wanted));}catch{throw Error('output_path_invalid');}
    if(parent!==rootReal&&!parent.startsWith(rootReal+sep))throw Error('output_path_invalid');
    target=join(parent,basename(wanted));
  }else{
    if(bookNo===null)throw Error('output_path_invalid');
    target=join(rootReal,`${reportType}-${bookNo}-${now.toISOString().replace(/\.\d{3}Z$/,'Z').replace(/[-:]/g,'')}.pdf`);
  }
  return target;
}
/** `target` when no file is there; an existing file refuses with output_exists. */
export async function absentOutputPath(target:string):Promise<string>{
  try{await lstat(target);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return target;throw Error('output_path_invalid');}
  throw Error('output_exists');
}

/** A failure of the call: its read-failure code and, once `report.info` was sent, the state of the PC (`pcCleanup`). */
const failureOf=(error:unknown)=>({...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),
  ...(error instanceof PcExecutorError&&error.pcCleanup?{pcCleanup:error.pcCleanup}:{}),...pcDiagnosticOf(error)});
const renderedOf=(rendered:PcRendered)=>({status:'rendered' as const,outputPath:rendered.outputPath,sha256:rendered.sha256,pages:rendered.pages,pcCleanup:rendered.pcCleanup,escapedCharacters:rendered.escapedCharacters});

export class OfficialReportPdfService {
  constructor(readonly backend:CourseBookReportBackend|null,readonly executor:PcExecutor|null,readonly outputRoot:string,readonly now:()=>Date=()=>new Date()){}
  async get(value:unknown){
    const input=officialReportPdfGetSchema.parse(value);
    const wantsPdf=input.renderPdf===true||input.outputPath!==undefined;
    if(input.reportType==='cism')return this.getCism(input,wantsPdf);
    if(input.reportType!=='course_book')return this.getReportView(input,wantsPdf);
    const displayName=input.displayName??input.studentName;
    const base={reportType:input.reportType,...(displayName!==undefined?{displayName}:{}),academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    if(wantsPdf&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured'};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured'};
    try{
      let root:string|undefined;
      if(wantsPdf){
        // The output root and a given path are settled before any LMS request.
        root=await qualifiedOutputRoot(this.outputRoot);
        if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,input.reportType,null,this.now());
      }
      const read=await this.backend.readCourseBookReportByName({...(displayName!==undefined?{displayName}:{}),...(input.bookLabel!==undefined?{bookLabel:input.bookLabel}:{}),
        ...(input.courseKey!==undefined?{courseKey:input.courseKey}:{}),...(input.bookNo!==undefined?{bookNo:input.bookNo}:{}),
        ...(input.studentKey!==undefined?{studentKey:input.studentKey}:{}),
        ...(input.preResolvedBindings!==undefined?{preResolvedBindings:input.preResolvedBindings}:{})});
      if(displayName!==undefined&&read.student.displayName!==displayName)throw Error('official_report_scope_conflict');
      if(read.kind==='interview_required')return {...base,status:'interview_required' as const,...read};
      if((input.courseKey!==undefined&&read.courseKey!==input.courseKey)||(input.bookNo!==undefined&&read.bookNo!==input.bookNo))throw Error('official_report_scope_conflict');
      const report=read.report,fields=courseBookSummary(report.raw);
      const summary={student:read.student,courseKey:read.courseKey,bookNo:read.bookNo,...(read.bindingSource?{bindingSource:read.bindingSource}:{}),
        ...(read.bookSelection?{bookSelection:read.bookSelection}:{}),
        reportSummary:{bookTitle:report.metadata.bookTitle,period:fields.period,myAverage:fields.myAverage,allAverage:fields.allAverage,chapterCount:report.sourceChapterCount}};
      if(!wantsPdf){
        return {...base,...summary,status:'observed' as const,decoded:decodeCourseBookReport(report.raw),raw:stripSensitive(report.raw)};
      }
      const path=await officialReportPath(root!,input.outputPath,input.reportType,read.bookNo,this.now());
      // The server's answer is passed verbatim: the executor renders what the server returns.
      try{return {...base,...summary,...renderedOf(await this.executor!.render({reportType:'course_book',keys:{},blockData:report.raw,outputPath:path}))};}
      catch(error){return {...base,...summary,status:'unavailable' as const,...failureOf(error)};}
    }catch(error){return {...base,status:'unavailable' as const,...failureOf(error)};}
  }
  /** `reportType` `diag`, `formative`, `ganga`, `na_score` (one student, `DiagReportView`, `FaView`, `GaReportView` or
   * `NaScoreResultView`), `smart_book` (one student and book, `SmartBookReportView`) and `new_diag` (one application,
   * `NewStudentReportView`): one read-only POST of ReportViewServlet, returning decoded + raw JSON by default, or
   * passing its JSON verbatim to the PC executor when `renderPdf` or `outputPath` is given. */
  private async getReportView(input:OfficialReportPdfGet,wantsPdf:boolean){
    const reportType=input.reportType as Exclude<OfficialReportPdfGet['reportType'],'course_book'|'cism'>,params=input;
    const displayName=input.displayName??input.studentName;
    const base={reportType,...(displayName!==undefined?{displayName}:{}),academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    if(wantsPdf&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured'};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured'};
    try{
      let root:string|undefined;
      if(wantsPdf){
        root=await qualifiedOutputRoot(this.outputRoot);
        if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,reportType,null,this.now());
      }
      let raw:Record<string,unknown>,student:{studentId:string;displayName:string|null}|undefined,keyNo:string,scope:Record<string,string>,keys:ReportInfoKeys;
      let viewName:'DiagReportView'|'FaView'|'GaReportView'|'NaScoreResultView'|'NewStudentReportView'|'SmartBookReportView';
      if(reportType==='new_diag'){
        const read=this.backend.readNewStudentReportView?.bind(this.backend);
        if(!read)throw Error('report_view_source_port_unavailable');
        raw=(await read({paperNo:params.paperNo!,applyCode:params.applyCode!,...(params.collegeKey!==undefined?{collegeKey:params.collegeKey}:{})})).raw;
        keyNo=params.paperNo!;scope={paperNo:params.paperNo!};
        keys={paperNo:params.paperNo!,applyCode:params.applyCode!};
        viewName='NewStudentReportView';
      }else if(reportType==='smart_book'){
        const read=this.backend.readSmartBookReportView?.bind(this.backend);
        if(!read)throw Error('report_view_source_port_unavailable');
        const answer=await read({...(displayName!==undefined?{displayName}:{}),...(input.studentKey!==undefined?{studentKey:input.studentKey}:{}),bookCode:params.bookCode!});
        if((displayName!==undefined&&answer.student.displayName!==displayName)||(input.studentKey!==undefined&&answer.student.studentId!==input.studentKey))throw Error('official_report_scope_conflict');
        student=answer.student;raw=answer.raw;
        keyNo=params.bookCode!;scope={bookCode:params.bookCode!};
        keys={bookCode:params.bookCode!,studentKey:answer.student.studentId};
        viewName='SmartBookReportView';
      }else{
        const read=this.backend.readStudentReportView?.bind(this.backend);
        if(!read)throw Error('report_view_source_port_unavailable');
        viewName=testingViews[reportType];
        const answer=await read({view:viewName,...(displayName!==undefined?{displayName}:{}),...(input.studentKey!==undefined?{studentKey:input.studentKey}:{}),
          testingNo:params.testingNo!,classNo:params.classNo!,...(params.limitDate!==undefined?{limitDate:params.limitDate}:{})});
        if((displayName!==undefined&&answer.student.displayName!==displayName)||(input.studentKey!==undefined&&answer.student.studentId!==input.studentKey))throw Error('official_report_scope_conflict');
        student=answer.student;raw=answer.raw;
        keyNo=params.testingNo!;scope={testingNo:params.testingNo!,classNo:params.classNo!};
        keys={testingNo:params.testingNo!,studentKey:answer.student.studentId,classNo:params.classNo!};
      }
      const summary={...(student?{student}:{}),...scope};
      if(!wantsPdf){
        return {...base,...summary,status:'observed' as const,decoded:decodeReportView(viewName,raw),raw};
      }
      const path=await officialReportPath(root!,input.outputPath,reportType,keyNo,this.now());
      try{return {...base,...summary,...renderedOf(await this.executor!.render({reportType,keys,blockData:raw,outputPath:path}))};}
      catch(error){return {...base,...summary,status:'unavailable' as const,...failureOf(error)};}
    }catch(error){return {...base,status:'unavailable' as const,...failureOf(error)};}
  }
  /** `reportType` `cism`: the owner's CISM week, its block data as the CismChartMain page builds it, returned as JSON
   * by default or rendered on the PC when `renderPdf` or `outputPath` is given. */
  private async getCism(input:OfficialReportPdfGet,wantsPdf:boolean){
    const scope=input.scope??(input.month!==undefined&&input.date===undefined?'month' as const:'week' as const);
    const base={reportType:'cism' as const,scope,academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    // Constant codes keep the month answer out of the other two in the inferred type, which would drop its `month`.
    if(wantsPdf&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured' as const};
    if(scope==='month')return {...base,month:input.month!,status:'unavailable' as const,reasonCode:'cism_month_unavailable' as const};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured' as const};
    try{
      let root:string|undefined;
      if(wantsPdf){
        root=await qualifiedOutputRoot(this.outputRoot);
        if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,'cism',null,this.now());
      }
      // The date is settled before any LMS request, and a failure after it still states it.
      const date=resolveAcademyDate(input.date??'today',this.now().getTime());
      return await withResolvedDate(date,async()=>{
        const read=this.backend!.readCismBlockData?.bind(this.backend);
        if(!read)throw Error('cism_source_port_unavailable');
        const week=await read(date);
        const filled=(rows:unknown)=>Array.isArray(rows)?rows.filter((r:any)=>typeof r?.['2']==='string'&&r['2'].trim()!=='').length:0;
        const summary={date,reportSummary:{weekLabel:week.weekLabel,period:week.periodStart+' ~ '+week.periodEnd,
          groups:Array.isArray(week.blockData.block3)?week.blockData.block3.length:0,
          filledSections:filled(week.blockData.block4)+filled(week.blockData.block5)+filled(week.blockData.block6)}};
        if(!wantsPdf){
          return {...base,...summary,status:'observed' as const,decoded:{weekLabel:week.weekLabel,periodStart:week.periodStart,periodEnd:week.periodEnd,groups:summary.reportSummary.groups,filledSections:summary.reportSummary.filledSections},raw:week.blockData as unknown as Record<string,unknown>};
        }
        const path=await officialReportPath(root!,input.outputPath,'cism-week',date,this.now());
        try{return {...base,...summary,...renderedOf(await this.executor!.render({reportType:'cism',keys:{},blockData:week.blockData as unknown as Record<string,unknown>,outputPath:path}))};}
        catch(error){return {...base,...summary,status:'unavailable' as const,...failureOf(error)};}
      });
    }catch(error){const resolved=resolvedDateOf(error);return {...base,...(resolved?{date:resolved}:{}),status:'unavailable' as const,...failureOf(error)};}
  }
}
