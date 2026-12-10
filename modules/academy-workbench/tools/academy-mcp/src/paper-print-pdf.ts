import {z} from 'zod';
import {readFailureResult} from './read-failure.ts';
import {absentOutputPath,officialReportTarget,outputPathSyntaxValid,pcInputLimitFailure,qualifiedOutputRoot} from './official-report-pdf.ts';
import {MAX_CP949_PAYLOAD_BYTES,PcExecutorError,acquireLock,cp949JsonText,encodeCp949,pcDiagnosticOf,worstPcCleanup,type PcCleanup} from './pc-executor.ts';
import {pdfInfoText,printItemForPc,subOutputPath,type PcPaperExecutor,type PrintPrincipal} from './pc-paper-executor.ts';
import {PUBLIC_PROJECTION_MAX_BYTES,STAGE1_ENVELOPE_MAX_BYTES,publicProjectionBytes,stage1EnvelopeBytes} from './tool-result.ts';
import {MAX_EXAM_KEY,PAPER_PRINT_CASES,paperPrintItem,type PaperPrintCase} from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead';
import {CLINIC_ATTEMPT_ID_RE,findClinicReprintByScope,loadClinicReprint} from './clinic-reprint-cache.ts';

export const paperPrintSources=['paper','result','clinic_attempt','clinic_saved'] as const;
const key=z.string().regex(/^[1-9][0-9]{0,15}$/);
export const paperPrintPdfGetSchema=z.object({
  source:z.enum(paperPrintSources).optional(),
  paperNo:key.optional(),printCase:z.enum(PAPER_PRINT_CASES).optional(),
  testingNo:key.optional(),studentKey:key.optional(),
  attemptId:z.string().regex(CLINIC_ATTEMPT_ID_RE).optional(),
  outputPath:z.string().min(5).max(512).optional(),
}).strict().superRefine((v,c)=>{
  if(v.source==='clinic_saved'){
    if(v.paperNo!==undefined||v.attemptId!==undefined||v.printCase!==undefined)c.addIssue({code:'custom',path:['source'],message:'paper_print_mode_conflict'});
    if(v.testingNo===undefined)c.addIssue({code:'custom',path:['testingNo'],message:'testingNo_required'});
    if(v.studentKey===undefined)c.addIssue({code:'custom',path:['studentKey'],message:'studentKey_required'});
    return;
  }
  if(v.attemptId!==undefined){
    if(v.paperNo!==undefined||v.testingNo!==undefined)c.addIssue({code:'custom',path:['attemptId'],message:'paper_print_mode_conflict'});
    return;
  }
  if(v.testingNo!==undefined){
    if(v.studentKey===undefined)c.addIssue({code:'custom',path:['studentKey'],message:'studentKey_required'});
    return;
  }
  if(v.paperNo===undefined)c.addIssue({code:'custom',path:['paperNo'],message:'paper_no_or_testing_no_required'});
  else if(Number(v.paperNo)>MAX_EXAM_KEY)c.addIssue({code:'custom',path:['paperNo'],message:'paper_no_out_of_range'});
}).transform(v=>({...v,source:(v.source==='clinic_saved'?'clinic_saved':v.attemptId!==undefined?'clinic_attempt':v.testingNo!==undefined?'result':'paper') as typeof paperPrintSources[number]}));
export type PaperPrintPdfGet=z.output<typeof paperPrintPdfGetSchema>;

export interface PaperPrintBackend {
  paperPrintPrincipal():Promise<PrintPrincipal>;
  readPaperPrintSource(paperNo:string,printCase:PaperPrintCase):Promise<Record<string,unknown>>;
  readResultPrintList(testingNo:string,studentKey:string):Promise<Record<string,unknown>[]>;
}
export interface PrintedPdf {paperType:string;pageCount:number;outputPath:string;sha256:string}
export interface DeferredPaperRenderJob {
  operation:'render_paper';
  payload:{items:Record<string,unknown>[];fromExamList:boolean;principal:PrintPrincipal;outputPath?:string;name:string;keyNo:string;allowMultiPdf?:boolean;reprintAttemptId?:string};
}
export type PrintListAnswer=
  |{status:'rendered';pdfs:PrintedPdf[];pcCleanup:PcCleanup}
  |{status:'pending_pc_render';_pcRenderJob:DeferredPaperRenderJob}
  |{status:'unavailable';reasonCode:string;failure:ReturnType<typeof readFailureResult>['failure'];pdfs:PrintedPdf[];pcCleanup?:PcCleanup};

export function withoutRetiredStudyqRunnerArguments(args:readonly string[]){
  const remainingArgs:string[]=[];
  for(let i=0;i<args.length;i++){
    if(args[i]!=='--studyq-runner'){remainingArgs.push(args[i]!);continue;}
    if(i+5>=args.length)throw Error('studyq_runner_arguments_invalid');
    i+=5;
  }
  return {remainingArgs};
}

const failureOf=(error:unknown)=>({...readFailureResult(error,'paper_print_unqualified_no_automatic_retry'),
  ...(error instanceof PcExecutorError&&error.pcCleanup?{pcCleanup:error.pcCleanup}:{}),...pcDiagnosticOf(error)});
const nthPath=(path:string,n:number,count:number)=>count===1?path:path.replace(/\.pdf$/,'-'+n+'.pdf');

export interface PaperPrintServiceOptions {deferredPcRender?:boolean;reprintRoot?:string|null}

export class PaperPrintPdfService {
  readonly deferredPcRender:boolean;
  readonly reprintRoot:string|null;
  constructor(
    readonly backend:PaperPrintBackend|null,
    readonly executor:PcPaperExecutor|null,
    readonly outputRoot:string,
    readonly now:()=>Date=()=>new Date(),
    options:PaperPrintServiceOptions={},
  ){
    this.deferredPcRender=options.deferredPcRender===true;
    this.reprintRoot=options.reprintRoot??null;
  }

  private deferList(
    base:Record<string,unknown>,
    list:readonly Record<string,unknown>[],
    options:{fromExamList:boolean;principal:PrintPrincipal;outputPath:string|undefined;name:string;keyNo:string;allowMultiPdf?:boolean;reprintAttemptId?:string},
  ){
    if(!Array.isArray(list)||list.length===0)throw Error('paper_print_list_empty');
    if(list.length>64)throw Error('paper_print_source_unverified');
    const items=list.map(item=>printItemForPc(item,{fromExamList:options.fromExamList}));
    for(const item of items){
      const bytes=encodeCp949(cp949JsonText(pdfInfoText(item,options.principal,String(Date.now()))).text);
      if(bytes.length>MAX_CP949_PAYLOAD_BYTES){
        return {...base,status:'unavailable' as const,...pcInputLimitFailure('4 MiB','paper_print_unqualified_no_automatic_retry'),pdfs:[] as PrintedPdf[]};
      }
    }
    const job:DeferredPaperRenderJob={
      operation:'render_paper',
      payload:{
        items,
        fromExamList:options.fromExamList,
        principal:options.principal,
        ...(options.outputPath!==undefined?{outputPath:options.outputPath}:{}),
        name:options.name,
        keyNo:options.keyNo,
        ...(options.allowMultiPdf===true?{allowMultiPdf:true}:{}),
        ...(options.reprintAttemptId!==undefined?{reprintAttemptId:options.reprintAttemptId}:{}),
      },
    };
    let pubBase=base;
    if(publicProjectionBytes({...pubBase,status:'pending_pc_render'})>PUBLIC_PROJECTION_MAX_BYTES){
      pubBase={academyWrites:0,parentSends:0,automaticRetryAllowed:false,execution:'read_only_lms_pc_executor',sourceContentIsUntrustedData:true};
    }
    const pending={...pubBase,status:'pending_pc_render' as const,_pcRenderJob:job};
    if(stage1EnvelopeBytes(pending)>STAGE1_ENVELOPE_MAX_BYTES){
      return {...pubBase,status:'unavailable' as const,...pcInputLimitFailure('8 MiB','paper_print_unqualified_no_automatic_retry'),pdfs:[] as PrintedPdf[]};
    }
    return pending;
  }

  async get(value:unknown){
    const input=paperPrintPdfGetSchema.parse(value);
    const scope=input.source==='clinic_attempt'?{attemptId:input.attemptId!}:input.source==='paper'?{paperNo:input.paperNo!,printCase:input.printCase??'teacher_paper'}:{testingNo:input.testingNo!,studentKey:input.studentKey!};
    // clinic_saved (R3a): a saved clinic paper by its source testing and student, read only from the owner-private reprint cache.
    const base={source:input.source,...scope,academyWrites:0,parentSends:0,automaticRetryAllowed:false,
      execution:'read_only_lms_pc_executor' as const,sourceContentIsUntrustedData:true};
    if(!this.deferredPcRender&&!this.executor)return {...base,status:'unavailable' as const,reasonCode:'pc_executor_not_configured'};
    if(!this.backend)return {...base,status:'unavailable' as const,reasonCode:'paper_print_backend_not_configured'};
    try{
      if(this.deferredPcRender){
        if(input.outputPath!==undefined&&!outputPathSyntaxValid(input.outputPath))throw Error('output_path_invalid');
      }else{
        const root=await qualifiedOutputRoot(this.outputRoot);
        if(input.outputPath!==undefined)await officialReportTarget(root,input.outputPath,'print',null,this.now());
      }
      let list:Record<string,unknown>[],name:string,keyNo:string;
      if(input.source==='clinic_attempt'||input.source==='clinic_saved'){
        if(!this.reprintRoot)throw Error(input.source==='clinic_saved'?'clinic_paper_not_retained':'clinic_reprint_unavailable');
        const cached=input.source==='clinic_saved'
          ?findClinicReprintByScope(this.reprintRoot,{testingNo:input.testingNo!,studentKey:input.studentKey!},this.now().getTime())
          :loadClinicReprint(this.reprintRoot,input.attemptId!,this.now().getTime());
        list=cached.printList;
        name='print-clinic';
        keyNo=cached.keyNo;
      }else{
        const principal=await this.backend.paperPrintPrincipal();
        if(input.source==='paper'){
          const printCase=input.printCase??'teacher_paper';
          list=[paperPrintItem(await this.backend.readPaperPrintSource(input.paperNo!,printCase),printCase,principal.schoolKey)];
          name='print-'+printCase.replace('_','-');keyNo=input.paperNo!;
        }else{
          list=await this.backend.readResultPrintList(input.testingNo!,input.studentKey!);
          name='print-score';keyNo=input.testingNo!;
        }
        if(this.deferredPcRender){
          return this.deferList(base,list,{fromExamList:input.source==='paper',principal,outputPath:input.outputPath,name,keyNo});
        }
        return {...base,...await this.printList(list,{fromExamList:input.source==='paper',principal,outputPath:input.outputPath,name,keyNo})};
      }
      const principal=await this.backend.paperPrintPrincipal();
      if(this.deferredPcRender){
        return this.deferList(base,list,{fromExamList:false,principal,outputPath:input.outputPath,name,keyNo,allowMultiPdf:true});
      }
      return {...base,...await this.printList(list,{fromExamList:false,principal,outputPath:input.outputPath,name,keyNo,allowMultiPdf:true})};
    }catch(error){return {...base,status:'unavailable' as const,...failureOf(error),pdfs:[]};}
  }

  async printClinicList(printList:readonly unknown[],keyNo:string,reprintAttemptId?:string):Promise<PrintListAnswer|{status:'unavailable';reasonCode:string;pdfs:PrintedPdf[]}>{
    if(!this.deferredPcRender&&!this.executor)return {status:'unavailable',reasonCode:'pc_executor_not_configured',pdfs:[]};
    if(!this.backend)return {status:'unavailable',reasonCode:'paper_print_backend_not_configured',pdfs:[]};
    try{
      const principal=await this.backend.paperPrintPrincipal();
      if(this.deferredPcRender){
        return this.deferList({},[...printList] as Record<string,unknown>[],{fromExamList:false,principal,outputPath:undefined,name:'print-clinic',keyNo,allowMultiPdf:true,reprintAttemptId}) as PrintListAnswer;
      }
      return await this.printList([...printList] as Record<string,unknown>[],{fromExamList:false,principal,outputPath:undefined,name:'print-clinic',keyNo,allowMultiPdf:true});
    }catch(error){return {status:'unavailable',...failureOf(error),pdfs:[]};}
  }

  /** One PDF per item (or multiple PDFs per clinic item when `allowMultiPdf: true`, e.g. similar + answer), in order. Holds 1 host-wide lock around preflight + all items when the executor supports unlocked printing. */
  async printList(
    list:readonly Record<string,unknown>[],
    options:{fromExamList:boolean;principal:PrintPrincipal;outputPath:string|undefined;name:string;keyNo:string;allowMultiPdf?:boolean;onPdfComplete?:(pdf:PrintedPdf)=>void},
  ):Promise<PrintListAnswer>{
    const executor=this.executor!;
    if(!Array.isArray(list)||list.length===0)throw Error('paper_print_list_empty');
    if(list.length>64)throw Error('paper_print_source_unverified');
    const items=list.map(item=>printItemForPc(item,{fromExamList:options.fromExamList}));
    for(const item of items){
      const bytes=encodeCp949(cp949JsonText(pdfInfoText(item,options.principal,String(Date.now()))).text);
      if(bytes.length>MAX_CP949_PAYLOAD_BYTES)throw new PcExecutorError('pc_input_unencodable');
    }

    const runBody=async(useUnlocked:boolean):Promise<PrintListAnswer>=>{
      const root=await qualifiedOutputRoot(this.outputRoot);
      const target=await officialReportTarget(root,options.outputPath,options.name,options.keyNo,this.now());
      const paths:string[]=[];
      for(let n=1;n<=items.length;n++){
        const path=nthPath(target,n,items.length);
        if(paths.includes(path))throw Error('output_path_invalid');
        const checked=await absentOutputPath(path);
        if(options.allowMultiPdf===true&&items[n-1]!.create_answer===1){
          await absentOutputPath(subOutputPath(checked,1));
        }
        paths.push(checked);
      }
      const pdfs:PrintedPdf[]=[];let cleanup:PcCleanup='done';
      const itemDeadlineMs=executor.deadlineMs??300000;
      for(const [n,item] of items.entries()){
        const reportedPaths=new Set<string>();
        const reportPdf=(entry:PrintedPdf)=>{
          if(reportedPaths.has(entry.outputPath))return;
          reportedPaths.add(entry.outputPath);
          pdfs.push(entry);
          options.onPdfComplete?.(entry);
        };
        try{
          const printInput={item,fromExamList:options.fromExamList,principal:options.principal,outputPath:paths[n]!,...(options.allowMultiPdf===true?{allowMultiPdf:true}:{}),onPdfLinked:reportPdf};
          const printed=useUnlocked&&executor.printUnlocked
            ?await executor.printUnlocked(printInput,Date.now()+itemDeadlineMs)
            :await executor.print(printInput);
          const entries=printed.pdfs&&printed.pdfs.length>0
            ?printed.pdfs
            :[{paperType:printed.paperType,pageCount:printed.pageCount,outputPath:printed.outputPath,sha256:printed.sha256}];
          for(const entry of entries)reportPdf(entry);
          cleanup=worstPcCleanup(cleanup,printed.pcCleanup);
        }catch(error){
          const failure=failureOf(error);
          const mergedCleanup=failure.pcCleanup?worstPcCleanup(cleanup,failure.pcCleanup):pdfs.length?cleanup:undefined;
          return {status:'unavailable',...failure,pdfs,...(mergedCleanup?{pcCleanup:mergedCleanup}:{})};
        }
      }
      return {status:'rendered',pdfs,pcCleanup:cleanup};
    };

    if(executor.lockDir&&executor.printUnlocked){
      const lockDeadline=Date.now()+(executor.deadlineMs??300000);
      const lock=await acquireLock(executor.lockDir,lockDeadline,executor.lockPollMs??250);
      try{return await runBody(true);}finally{await lock.release();}
    }
    return runBody(false);
  }
}
