import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {lstat,realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {z} from 'zod';
import {runtimeIdentityConfiguration} from './runtime-identity.ts';
import {nativeOwnerArtifactsRoot} from './native-dailyrecord-backend.ts';
import {
  PC_REPORT_TYPES,PcExecutorError,acquireLock,assertNoSymlinkAncestors,pcDiagnosticOf,pcExecutorConfiguration,
  type PcExecutor,type PcExecutorOptions,type PcReportType,type ReportInfoKeys,
} from './pc-executor.ts';
import {pcPaperExecutor,type PcPaperExecutor} from './pc-paper-executor.ts';
import {officialReportPath,outputPathSyntaxValid,qualifiedOutputRoot} from './official-report-pdf.ts';
import {PaperPrintPdfService,type PrintedPdf} from './paper-print-pdf.ts';
import {CLINIC_ATTEMPT_ID_RE,deleteClinicReprint} from './clinic-reprint-cache.ts';
import {readFailureResult} from './read-failure.ts';

/** Lock-free uid 10000 `pc_render` non-MCP stdio endpoint: reads one JSON operation over async stdin (<= 32 MiB),
 * runs zero LMS requests and holds zero LMS account locks or secrets. */

export const PC_RENDER_MAX_STDIN_BYTES=32*1024*1024;

const reportTypeKeys=Object.keys(PC_REPORT_TYPES) as [PcReportType,...PcReportType[]];
const reportKeysSchema=z.object({
  testingNo:z.string().optional(),
  bookCode:z.string().optional(),
  paperNo:z.string().optional(),
  studentKey:z.string().optional(),
  classNo:z.string().optional(),
  applyCode:z.string().optional(),
}).strict();

const principalSchema=z.object({
  schoolKey:z.string().regex(/^[1-9][0-9]{0,15}$/),
  teacherKey:z.string().regex(/^[1-9][0-9]{0,15}$/),
}).strict();

export const pcRenderOperationSchema=z.discriminatedUnion('operation',[
  z.object({
    operation:z.literal('identity'),
    outputPath:z.string().min(1).max(512).optional(),
    outputKind:z.enum(['report','paper']).optional(),
  }).strict(),
  z.object({
    operation:z.literal('render_report'),
    payload:z.object({
      reportType:z.enum(reportTypeKeys),
      keys:reportKeysSchema,
      blockData:z.record(z.string(),z.unknown()),
      outputPath:z.string().min(5).max(512).optional(),
      outputName:z.string().min(1).max(64),
      keyNo:z.string().min(1).max(64),
    }).strict(),
  }).strict(),
  z.object({
    operation:z.literal('render_paper'),
    payload:z.object({
      items:z.array(z.record(z.string(),z.unknown())).min(1).max(64),
      fromExamList:z.boolean(),
      principal:principalSchema,
      outputPath:z.string().min(5).max(512).optional(),
      name:z.string().min(1).max(64),
      keyNo:z.string().min(1).max(64),
      allowMultiPdf:z.boolean().optional(),
      reprintAttemptId:z.string().regex(CLINIC_ATTEMPT_ID_RE).optional(),
    }).strict(),
  }).strict(),
]);

export type PcRenderOperation=z.infer<typeof pcRenderOperationSchema>;

export interface PcRenderServerContext {
  artifactsRoot:string;
  lockDir:string;
  reportExecutor:PcExecutor|null;
  paperExecutor:PcPaperExecutor|null;
  endpointIdentity:Record<string,unknown>|null;
  bundleSha256:string;
  now?:()=>Date;
  deadlineMs?:number;
  lockPollMs?:number;
}

/** Read-only preflight check for `identity(outputPath, outputKind)` (0 directory/file writes). */
async function checkOutputReadOnly(artifactsRoot:string,outputPath:string,outputKind:'report'|'paper'):Promise<{ok:true}|{ok:false;reasonCode:string}>{
  if(!outputPathSyntaxValid(outputPath))return {ok:false,reasonCode:'output_path_invalid'};
  const root=resolve(join(artifactsRoot,outputKind==='paper'?'print-pdfs':'official-reports'));
  try{await assertNoSymlinkAncestors(root,'output_root_unqualified');}
  catch{return {ok:false,reasonCode:'output_root_unqualified'};}
  let rootExists=true;
  try{
    const st=await lstat(root);
    if(st.isSymbolicLink()||!st.isDirectory())return {ok:false,reasonCode:'output_root_unqualified'};
    if((await realpath(root))!==root)return {ok:false,reasonCode:'output_root_unqualified'};
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')rootExists=false;
    else return {ok:false,reasonCode:'output_root_unqualified'};
  }
  if(!rootExists){
    // Absent root: bare filename will be created directly inside the root; subdirs or absolute paths are invalid.
    const isBare=!isAbsolute(outputPath)&&!outputPath.includes('/')&&!outputPath.includes('\\')&&dirname(outputPath)==='.';
    return isBare?{ok:true}:{ok:false,reasonCode:'output_path_invalid'};
  }
  const wanted=resolve(root,outputPath);
  let parent:string;
  try{parent=await realpath(dirname(wanted));}catch{return {ok:false,reasonCode:'output_path_invalid'};}
  try{if(!(await stat(parent)).isDirectory())return {ok:false,reasonCode:'output_path_invalid'};}catch{return {ok:false,reasonCode:'output_path_invalid'};}
  if(parent!==root&&!parent.startsWith(root+sep))return {ok:false,reasonCode:'output_path_invalid'};
  if(outputKind==='paper')return {ok:true};
  try{
    await lstat(join(parent,basename(wanted)));
    return {ok:false,reasonCode:'output_exists'};
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {ok:true};
    return {ok:false,reasonCode:'output_path_invalid'};
  }
}

export async function executePcRenderOperation(
  raw:unknown,
  ctx:PcRenderServerContext,
  emit:(value:unknown)=>Promise<void>|void=()=>{},
):Promise<Record<string,unknown>>{
  const parsed=pcRenderOperationSchema.safeParse(raw);
  if(!parsed.success){
    return {status:'unavailable',...readFailureResult(Error('tool_input_invalid'),'pc_executor_failed')};
  }
  const op=parsed.data;
  const now=ctx.now??(()=>new Date());

  if(op.operation==='identity'){
    const outputCheck=op.outputPath!==undefined
      ?await checkOutputReadOnly(ctx.artifactsRoot,op.outputPath,op.outputKind??'report')
      :undefined;
    return {
      operation:'identity',
      sha256:ctx.bundleSha256,
      endpointIdentity:ctx.endpointIdentity,
      reportReady:ctx.reportExecutor!==null,
      paperReady:ctx.paperExecutor!==null,
      ...(outputCheck?{outputCheck}:{}),
    };
  }

  if(op.operation==='render_report'){
    if(!ctx.reportExecutor){
      return {status:'unavailable',reasonCode:'pc_executor_not_configured',failure:{category:'endpoint_absence',causeClass:'system_error',code:'pc_executor_not_configured',evidenceLocator:'src/pc-render-server.ts:executePcRenderOperation',checked:['pc_render'],nextAction:'Configure --pc-executor on pc_render and retry.',automaticRetryAllowed:false}};
    }
    const deadline=Date.now()+(ctx.deadlineMs??300000);
    try{
      const lock=await acquireLock(ctx.lockDir,deadline,ctx.lockPollMs??250);
      try{
        const root=await qualifiedOutputRoot(join(ctx.artifactsRoot,'official-reports'));
        const targetPath=await officialReportPath(root,op.payload.outputPath,op.payload.outputName,op.payload.keyNo,now());
        const input={reportType:op.payload.reportType,keys:op.payload.keys as ReportInfoKeys,blockData:op.payload.blockData,outputPath:targetPath};
        const rendered=ctx.reportExecutor.renderUnlocked
          ?await ctx.reportExecutor.renderUnlocked(input,deadline)
          :await ctx.reportExecutor.render(input);
        return {
          status:'rendered',
          outputPath:rendered.outputPath,
          sha256:rendered.sha256,
          pages:rendered.pages,
          pcCleanup:rendered.pcCleanup,
          escapedCharacters:rendered.escapedCharacters,
        };
      }finally{await lock.release();}
    }catch(error){
      return {
        status:'unavailable',
        ...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),
        ...(error instanceof PcExecutorError&&error.pcCleanup?{pcCleanup:error.pcCleanup}:{}),
        ...pcDiagnosticOf(error),
      };
    }
  }

  // render_paper
  if(!ctx.paperExecutor){
    return {status:'unavailable',reasonCode:'pc_executor_not_configured',failure:{category:'endpoint_absence',causeClass:'system_error',code:'pc_executor_not_configured',evidenceLocator:'src/pc-render-server.ts:executePcRenderOperation',checked:['pc_render'],nextAction:'Configure --pc-executor on pc_render and retry.',automaticRetryAllowed:false},pdfs:[]};
  }
  try{
    const service=new PaperPrintPdfService(null,ctx.paperExecutor,join(ctx.artifactsRoot,'print-pdfs'),now,{deferredPcRender:false});
    const emitted:Promise<void>[]=[];
    const answer=await service.printList(op.payload.items,{
      fromExamList:op.payload.fromExamList,
      principal:op.payload.principal,
      outputPath:op.payload.outputPath,
      name:op.payload.name,
      keyNo:op.payload.keyNo,
      ...(op.payload.allowMultiPdf===true?{allowMultiPdf:true}:{}),
      onPdfComplete:(pdf:PrintedPdf)=>{
        const res=emit({event:'pdf_complete',pdf});
        if(res&&typeof (res as Promise<void>).then==='function')emitted.push(res as Promise<void>);
      },
    });
    if(emitted.length)await Promise.all(emitted);
    if(answer.status==='rendered'&&op.payload.reprintAttemptId){
      deleteClinicReprint(join(ctx.artifactsRoot,'clinic-write','reprint'),op.payload.reprintAttemptId);
    }
    return answer as unknown as Record<string,unknown>;
  }catch(error){
    return {
      status:'unavailable',
      ...readFailureResult(error,'paper_print_unqualified_no_automatic_retry'),
      ...(error instanceof PcExecutorError&&error.pcCleanup?{pcCleanup:error.pcCleanup}:{}),
      ...pcDiagnosticOf(error),
      pdfs:[],
    };
  }
}

export async function readPcRenderStdin(stream:AsyncIterable<Buffer|Uint8Array|string>=process.stdin,maxBytes=PC_RENDER_MAX_STDIN_BYTES):Promise<string>{
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of stream){
    const b=typeof chunk==='string'?Buffer.from(chunk,'utf8'):Buffer.from(chunk);
    size+=b.length;
    if(size>maxBytes)throw Error('pc_render_stdin_too_large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parsePcRenderArgs(args:readonly string[]){
  const remaining:string[]=[];
  let artifactsRoot:string=nativeOwnerArtifactsRoot;
  let lockDir:string|null=null;
  let seenArtifacts=false,seenLock=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--artifacts-root'){
      if(seenArtifacts||i+1>=args.length||!isAbsolute(args[i+1]!))throw Error('pc_executor_arguments_invalid');
      artifactsRoot=args[i+1]!;seenArtifacts=true;i++;continue;
    }
    if(args[i]==='--lock-dir'){
      if(seenLock||i+1>=args.length||!isAbsolute(args[i+1]!))throw Error('pc_executor_arguments_invalid');
      lockDir=args[i+1]!;seenLock=true;i++;continue;
    }
    remaining.push(args[i]!);
  }
  return {
    remainingArgs:remaining,
    artifactsRoot,
    // Default lockDir is independent of --artifacts-root unless --lock-dir is explicitly supplied.
    lockDir:lockDir??join(nativeOwnerArtifactsRoot,'official-reports'),
  };
}

const writeLine=(value:unknown)=>new Promise<void>(resolveWrite=>{process.stdout.write(JSON.stringify(value)+'\n',()=>resolveWrite());});

export async function servePcRenderEndpoint(argv:readonly string[]=process.argv.slice(2),options:PcExecutorOptions={}):Promise<never>{
  let exit=0;
  try{
    const runtimeIdentity=await runtimeIdentityConfiguration(argv);
    if(runtimeIdentity.identity&&runtimeIdentity.identity.manifest.endpoint!=='pc_render')throw Error('release_endpoint_identity_mismatch');
    const parsed=parsePcRenderArgs(runtimeIdentity.remainingArgs);
    const pc=await pcExecutorConfiguration(parsed.remainingArgs,{lockDir:parsed.lockDir},options);
    if(pc.remainingArgs.length>0)throw Error('pc_executor_arguments_invalid');
    const paperExecutor=pc.config?pcPaperExecutor(pc.config,options):null;
    const bundleSha256=createHash('sha256').update(readFileSync(realpathSync(process.argv[1]!))).digest('hex');
    const rawText=await readPcRenderStdin();
    const rawJson=JSON.parse(rawText);
    const answer=await executePcRenderOperation(rawJson,{
      artifactsRoot:parsed.artifactsRoot,
      lockDir:parsed.lockDir,
      reportExecutor:pc.executor,
      paperExecutor,
      endpointIdentity:(runtimeIdentity.identity?.summary as Record<string,unknown>|undefined)??null,
      bundleSha256,
      deadlineMs:options.deadlineMs,
      lockPollMs:options.lockPollMs,
    },writeLine);
    await writeLine(answer);
  }catch(error){
    const code=error instanceof Error&&/^[a-z0-9_]{1,64}$/.test(error.message)?error.message:'pc_render_failed';
    await new Promise<void>(resolveErr=>{process.stderr.write(code+'\n',()=>resolveErr());});
    exit=1;
  }
  process.exit(exit);
}

if(import.meta.main){
  await servePcRenderEndpoint();
}
