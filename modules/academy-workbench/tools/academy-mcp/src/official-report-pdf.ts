import {lstat,mkdir,realpath,stat} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {z} from 'zod';
import {readFailureResult} from './read-failure.ts';
import {directKeySchema} from './dailyrecord.ts';
import {preResolvedBindingsSchema,type PreResolvedBinding} from './book-key-resolver.ts';
import {
  MAX_CP949_PAYLOAD_BYTES,PcExecutorError,assertNoSymlinkAncestors,encodeCp949,formativeInputGaps,pcDiagnosticOf,reportInfoText,
  type PcExecutor,type PcRendered,type PcReportType,type ReportInfoKeys,
} from './pc-executor.ts';
import {PUBLIC_PROJECTION_MAX_BYTES,STAGE1_ENVELOPE_MAX_BYTES,publicProjectionBytes,stage1EnvelopeBytes} from './tool-result.ts';
import {academyDateInputSchema,resolveAcademyDate,resolvedDateOf,withResolvedDate,type BookSelection} from './read-input.ts';
import {courseBookSummary,decodeCourseBookReport,type CourseBookReport} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport';
import type {CismBlockRead} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol';
import {decodeReportView,SMART_BOOK_CODE} from '../../../../../apps/academy/dc-gang-a/src/lms/reportViewClient';
import {VENDOR_REPORT_TYPES} from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead';
import {stripSensitive} from './entity-read-tools.ts';

export const officialReportTypes=['course_book','cism','diag','new_diag','formative','ganga','na_score','smart_book'] as const;
const testingViews={diag:'DiagReportView',formative:'FaView',ganga:'GaReportView',na_score:'NaScoreResultView'} as const;
type TestingReportType=keyof typeof testingViews;
const isTestingType=(type:string):type is TestingReportType=>Object.hasOwn(testingViews,type);
const name=z.string().trim().min(1).max(200);
const classNoSchema=z.union([z.literal('0'),directKeySchema]);
const dateSchema=z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);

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
  readCismBlockData?(date:string):Promise<CismBlockRead>;
  readStudentReportView?(input:{view:'DiagReportView'|'FaView'|'GaReportView'|'NaScoreResultView';displayName?:string;studentKey?:string;testingNo:string;classNo:string;limitDate?:string}):Promise<{student:{studentId:string;displayName:string|null};raw:Record<string,unknown>}>;
  readReportItem?(input:{displayName?:string;studentKey?:string;testingNo:string}):Promise<{reportType:16|17|18|20;classNo:string}>;
  readSmartBookReportView?(input:{displayName?:string;studentKey?:string;bookCode:string}):Promise<{student:{studentId:string;displayName:string|null};raw:Record<string,unknown>}>;
  readNewStudentReportView?(input:{paperNo:string;applyCode:string;collegeKey?:string}):Promise<{raw:Record<string,unknown>}>;
  readCourseBookReportByName(input:{displayName?:string;bookLabel?:string;courseKey?:string;bookNo?:string;studentKey?:string;preResolvedBindings?:readonly PreResolvedBinding[]}):Promise<
    {kind:'report';student:{studentId:string;displayName:string|null};courseKey:string;bookNo:string;bindingSource?:'historical_key_registry'|'book_keys_cache'|'edu_academy_memory';report:CourseBookReport;bookSelection?:BookSelection}
    |{kind:'interview_required';student:{studentId:string;displayName:string|null};bindings:{bookLabel:string;bookNo:string;hint?:string}[];reason:string;observedAt:string;bookSelection?:BookSelection}>;
}

/** Syntax check for a caller-supplied PDF output path (pure, 0 disk I/O). */
export function outputPathSyntaxValid(outputPath:string):boolean{
  return outputPath.endsWith('.pdf')&&basename(outputPath)!=='.pdf'&&!outputPath.split(/[\\/]/).includes('..')&&!outputPath.includes('\0');
}

/** The owner output root: symlink-free ancestors verified pre-mkdir, a real directory (made 0700 when absent), not a symbolic link. */
export async function qualifiedOutputRoot(root:string):Promise<string>{
  await assertNoSymlinkAncestors(root,'output_root_unqualified');
  await mkdir(root,{recursive:true,mode:0o700});
  const st=await lstat(root);
  if(st.isSymbolicLink()||!st.isDirectory())throw Error('output_root_unqualified');
  const real=await realpath(root);
  if(real!==resolve(root))throw Error('output_root_unqualified');
  return real;
}

export async function officialReportPath(rootReal:string,outputPath:string|undefined,reportType:string,bookNo:string|null,now:Date):Promise<string>{
  return absentOutputPath(await officialReportTarget(rootReal,outputPath,reportType,bookNo,now));
}

export async function officialReportTarget(rootReal:string,outputPath:string|undefined,reportType:string,bookNo:string|null,now:Date):Promise<string>{
  let target:string;
  if(outputPath!==undefined){
    if(!outputPathSyntaxValid(outputPath))throw Error('output_path_invalid');
    const wanted=resolve(rootReal,outputPath);
    let parent:string;
    try{parent=await realpath(dirname(wanted));}catch{throw Error('output_path_invalid');}
    try{if(!(await stat(parent)).isDirectory())throw Error('output_path_invalid');}catch{throw Error('output_path_invalid');}
    if(parent!==rootReal&&!parent.startsWith(rootReal+sep))throw Error('output_path_invalid');
    target=join(parent,basename(wanted));
  }else{
    if(bookNo===null)throw Error('output_path_invalid');
    const generated=`${reportType}-${bookNo}-${now.toISOString().replace(/\.\d{3}Z$/,'Z').replace(/[-:]/g,'')}.pdf`;
    if(generated.includes('/')||generated.includes('\\')||generated.includes('\0')||generated.includes('..'))throw Error('output_path_invalid');
    target=join(rootReal,generated);
    try{
      if(dirname(resolve(target))!==rootReal||!target.startsWith(rootReal+sep)||!(await stat(rootReal)).isDirectory())throw Error('output_path_invalid');
    }catch{throw Error('output_path_invalid');}
  }
  return target;
}

export async function absentOutputPath(target:string):Promise<string>{
  try{await lstat(target);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return target;throw Error('output_path_invalid');}
  throw Error('output_exists');
}

export function pcInputLimitFailure(limit:'4 MiB'|'8 MiB',fallback='official_report_unqualified_no_automatic_retry'){
  const base=readFailureResult(Error('pc_input_unencodable'),fallback);
  return {...base,failure:{...base.failure,nextAction:`Render input exceeded the ${limit} Stage 1 limit; narrow the report or print fewer items.`}};
}

const failureOf=(error:unknown)=>({...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),
  ...(error instanceof PcExecutorError&&error.pcCleanup?{pcCleanup:error.pcCleanup}:{}),...pcDiagnosticOf(error)});
const renderedOf=(rendered:PcRendered)=>({status:'rendered' as const,outputPath:rendered.outputPath,sha256:rendered.sha256,pages:rendered.pages,pcCleanup:rendered.pcCleanup,escapedCharacters:rendered.escapedCharacters});

const clip=(v:unknown,max=256)=>typeof v==='string'&&v.length>max?v.slice(0,max):v;
function compactObjectStrings(obj:Record<string,unknown>,max:number):Record<string,unknown>{
  const out:Record<string,unknown>={};
  for(const [k,v] of Object.entries(obj)){
    if(typeof v==='string')out[k]=clip(v,max);
    else if(v&&typeof v==='object'&&!Array.isArray(v))out[k]=compactObjectStrings(v as Record<string,unknown>,max);
    else out[k]=v;
  }
  return out;
}

function compactReportPublic(base:Record<string,unknown>,summary:Record<string,unknown>,status:'pending_pc_render'|'unavailable',extra:Record<string,unknown>={}){
  const check=(b:Record<string,unknown>,s:Record<string,unknown>)=>publicProjectionBytes({...b,...s,status,...extra})<=PUBLIC_PROJECTION_MAX_BYTES;
  if(check(base,summary))return {base,summary,fitsSummary:true};
  const b1=compactObjectStrings(base,256);
  const s1=compactObjectStrings(summary,256);
  if(check(b1,s1))return {base:b1,summary:s1,fitsSummary:true};
  const b2=compactObjectStrings(base,64);
  const {bookSelection:_bs,reportSummary:_rs,...sMinimal}=s1;
  const s2=compactObjectStrings(sMinimal,64);
  if(check(b2,s2))return {base:b2,summary:s2,fitsSummary:true};
  return {base:b2,summary:{},fitsSummary:false};
}

export interface OfficialReportServiceOptions {deferredPcRender?:boolean}

export class OfficialReportPdfService {
  readonly deferredPcRender:boolean;
  constructor(
    readonly backend:CourseBookReportBackend|null,
    readonly executor:PcExecutor|null,
    readonly outputRoot:string,
    readonly now:()=>Date=()=>new Date(),
    options:OfficialReportServiceOptions={},
  ){
    this.deferredPcRender=options.deferredPcRender===true;
  }

  private deferRender(
    base:Record<string,unknown>,
    summary:Record<string,unknown>,
    jobInput:{reportType:OfficialReportPdfGet['reportType'];keys:ReportInfoKeys;blockData:Record<string,unknown>;outputPath:string|undefined;outputName:string;keyNo:string},
  ){
    const encoded=encodeCp949(reportInfoText(jobInput.reportType,jobInput.keys,jobInput.blockData));
    if(encoded.length>MAX_CP949_PAYLOAD_BYTES){
      const limit=pcInputLimitFailure('4 MiB');
      const compacted=compactReportPublic(base,summary,'unavailable',limit);
      return {...compacted.base,...compacted.summary,status:'unavailable' as const,...limit};
    }
    const job={
      operation:'render_report' as const,
      payload:{
        reportType:jobInput.reportType,
        keys:jobInput.keys,
        blockData:jobInput.blockData,
        ...(jobInput.outputPath!==undefined?{outputPath:jobInput.outputPath}:{}),
        outputName:jobInput.outputName,
        keyNo:jobInput.keyNo,
      },
    };
    const compacted=compactReportPublic(base,summary,'pending_pc_render');
    const pending={...compacted.base,...compacted.summary,status:'pending_pc_render' as const,_pcRenderJob:job};
    if(stage1EnvelopeBytes(pending)>STAGE1_ENVELOPE_MAX_BYTES){
      const limit=pcInputLimitFailure('8 MiB');
      const cFail=compactReportPublic(base,summary,'unavailable',limit);
      return {...cFail.base,...(cFail.fitsSummary?cFail.summary:{}),status:'unavailable' as const,...limit};
    }
    return pending;
  }

  async get(value:unknown){
    const input=officialReportPdfGetSchema.parse(value);
    const wantsPdf=input.renderPdf===true||input.outputPath!==undefined;
    if(input.reportType==='cism')return this.getCism(input,wantsPdf);
    if(input.reportType!=='course_book')return this.getReportView(input,wantsPdf);
    const displayName=input.displayName??input.studentName;
    const base={reportType:input.reportType,...(displayName!==undefined?{displayName}:{}),academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    if(wantsPdf&&!this.deferredPcRender&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured'};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured'};
    try{
      let root:string|undefined;
      if(wantsPdf){
        if(this.deferredPcRender){
          if(input.outputPath!==undefined&&!outputPathSyntaxValid(input.outputPath))throw Error('output_path_invalid');
        }else{
          root=await qualifiedOutputRoot(this.outputRoot);
          if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,input.reportType,null,this.now());
        }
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
      if(this.deferredPcRender){
        return this.deferRender(base,summary,{reportType:'course_book',keys:{},blockData:report.raw,outputPath:input.outputPath,outputName:input.reportType,keyNo:read.bookNo});
      }
      const path=await officialReportPath(root!,input.outputPath,input.reportType,read.bookNo,this.now());
      try{return {...base,...summary,...renderedOf(await this.executor!.render({reportType:'course_book',keys:{},blockData:report.raw,outputPath:path}))};}
      catch(error){return {...base,...summary,status:'unavailable' as const,...failureOf(error)};}
    }catch(error){return {...base,status:'unavailable' as const,...failureOf(error)};}
  }

  private async getReportView(input:OfficialReportPdfGet,wantsPdf:boolean){
    const reportType=input.reportType as Exclude<OfficialReportPdfGet['reportType'],'course_book'|'cism'>,params=input;
    const displayName=input.displayName??input.studentName;
    const base={reportType,...(displayName!==undefined?{displayName}:{}),academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    if(wantsPdf&&!this.deferredPcRender&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured'};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured'};
    try{
      let root:string|undefined;
      if(wantsPdf){
        if(this.deferredPcRender){
          if(input.outputPath!==undefined&&!outputPathSyntaxValid(input.outputPath))throw Error('output_path_invalid');
        }else{
          root=await qualifiedOutputRoot(this.outputRoot);
          if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,reportType,null,this.now());
        }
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
      // formative: the LMS prints an attempt as the report type its own report request names (the [분] button; measured 2026-12-10, a
      // unit-summary attempt answered report_type 16, GaReportView, while FaView lacked the parts report_type 17 draws). The PDF is
      // that type with that view's data; formative_source_incomplete stays for an attempt the LMS prints as 17 with an incomplete FaView.
      let renderType:PcReportType=reportType,vendorReportType:number|undefined;
      const readItem=reportType==='formative'?this.backend.readReportItem?.bind(this.backend):undefined;
      if(readItem){
        const item=await readItem({studentKey:keys.studentKey!,...(student?.displayName?{displayName:student.displayName}:{}),testingNo:params.testingNo!});
        vendorReportType=item.reportType;renderType=VENDOR_REPORT_TYPES[item.reportType];
        // The view of the printed type, read and keyed with the class key the LMS item names (not the caller's classNo).
        if(renderType!=='formative'||item.classNo!==keys.classNo){
          const answer=await this.backend.readStudentReportView!({view:testingViews[renderType as TestingReportType],studentKey:keys.studentKey!,
            testingNo:params.testingNo!,classNo:item.classNo,...(params.limitDate!==undefined?{limitDate:params.limitDate}:{})});
          if(answer.student.studentId!==keys.studentKey)throw Error('official_report_scope_conflict');
          raw=answer.raw;keys={...keys,classNo:item.classNo};
        }
      }
      const printedAs=vendorReportType!==undefined?{printedAs:renderType,vendorReportType}:{};
      if(renderType==='formative'){
        const gaps=formativeInputGaps(raw);
        if(gaps.length){
          const refused=readFailureResult(Error('formative_source_incomplete'),'official_report_unqualified_no_automatic_retry');
          return {...base,...summary,...printedAs,status:'unavailable' as const,...refused,failure:{...refused.failure,checked:gaps.slice(0,12)}};
        }
      }
      if(this.deferredPcRender){
        return this.deferRender(base,{...summary,...printedAs},{reportType:renderType,keys,blockData:raw,outputPath:input.outputPath,outputName:renderType,keyNo});
      }
      const path=await officialReportPath(root!,input.outputPath,renderType,keyNo,this.now());
      try{return {...base,...summary,...printedAs,...renderedOf(await this.executor!.render({reportType:renderType,keys,blockData:raw,outputPath:path}))};}
      catch(error){return {...base,...summary,...printedAs,status:'unavailable' as const,...failureOf(error)};}
    }catch(error){return {...base,status:'unavailable' as const,...failureOf(error)};}
  }

  private async getCism(input:OfficialReportPdfGet,wantsPdf:boolean){
    const scope=input.scope??(input.month!==undefined&&input.date===undefined?'month' as const:'week' as const);
    const base={reportType:'cism' as const,scope,academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:wantsPdf?'read_only_lms_pc_executor' as const:'read_only_lms_json' as const,sourceContentIsUntrustedData:true};
    if(wantsPdf&&!this.deferredPcRender&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured' as const};
    if(scope==='month')return {...base,month:input.month!,status:'unavailable' as const,reasonCode:'cism_month_unavailable' as const};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'official_report_backend_not_configured' as const};
    try{
      let root:string|undefined;
      if(wantsPdf){
        if(this.deferredPcRender){
          if(input.outputPath!==undefined&&!outputPathSyntaxValid(input.outputPath))throw Error('output_path_invalid');
        }else{
          root=await qualifiedOutputRoot(this.outputRoot);
          if(input.outputPath!==undefined)await officialReportPath(root,input.outputPath,'cism',null,this.now());
        }
      }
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
        if(this.deferredPcRender){
          return this.deferRender(base,summary,{reportType:'cism',keys:{},blockData:week.blockData as unknown as Record<string,unknown>,outputPath:input.outputPath,outputName:'cism-week',keyNo:date});
        }
        const path=await officialReportPath(root!,input.outputPath,'cism-week',date,this.now());
        try{return {...base,...summary,...renderedOf(await this.executor!.render({reportType:'cism',keys:{},blockData:week.blockData as unknown as Record<string,unknown>,outputPath:path}))};}
        catch(error){return {...base,...summary,status:'unavailable' as const,...failureOf(error)};}
      });
    }catch(error){const resolved=resolvedDateOf(error);return {...base,...(resolved?{date:resolved}:{}),status:'unavailable' as const,...failureOf(error)};}
  }
}
