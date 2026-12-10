import {toolResult,withToolMeta} from './tool-result.ts';
import {EndpointInventoryMismatch,verifyEndpointInventory} from './endpoint-inventory.ts';
import {UpstreamToolFailure} from './upstream-failure.ts';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/server/validators/ajv';
import {installStdioDiagnostics,createAcademyStdioTransport} from './stdio-diagnostics.ts';
import {publicReadFailure,publicFailureFromData,readFailureResult,structuredFailure} from './read-failure.ts';
import {catalogTocResult,loadDefaultTextbookIndex,loadPinnedTextbookIndex,lookupTextbookToc,textbookCatalogTocArgsSchema,type TextbookIndex} from './textbook-toc.ts';
import {academyRoutingDescription} from './routing-context.ts';
// Source-owned version of the installed neutral bridge. Failures close per
// request. The endpoints own the teacher boundary; no date or student list gates a call.
import {Server} from '@modelcontextprotocol/server';
import {Client} from '@modelcontextprotocol/client';
import {ProcessGroupStdioTransport} from './upstream-process.ts';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {basename} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {resolvedDateOf} from './read-input.ts';
import {dailyrecordLaunchIdentity,loadRuntimeRelease,withoutRetiredTools,type ToolSurface} from './runtime-release.ts';
import {observeAttribution} from './dailyrecord-workflow.ts';
import {dailyRecordWorkflowToolSchemas} from './dailyrecord.ts';
import {surfaceListing,runtimeIdentityTool,renderAdmittedDates} from './surface-listing.ts';
import {keyRecording,recordable,recordDirQualified,recordRefusal,writeRecord} from './eval-record.ts';
import {NON_MCP_ENDPOINTS} from './non-mcp-endpoints.ts';
import {bridgeBindingReader} from './historical-binding-reader.ts';
import {preResolvedBindingsSchema,type PreResolvedBinding} from './book-key-resolver.ts';

const processStartedAt=new Date().toISOString();
const memoryBindings=bridgeBindingReader(process.argv.slice(2).filter(a=>a!=='--discover'),process.env.ACADEMY_MCP_INSTALL_DIR??'/root/.local/share/academy-mcp-host-20261106');
const PRE_RESOLVED_TOOLS:ReadonlySet<string>=new Set(['academy_book_report_get','academy_textbook_results_get','academy_student_brief_get']);

async function withPreResolvedBindings(name:string,args:Record<string,unknown>):Promise<Record<string,unknown>>{
 const {preResolvedBindings:_ignored,...payload}=args;
 if(!PRE_RESOLVED_TOOLS.has(name)||!memoryBindings)return payload;
 const hasExplicitCourse=typeof payload.courseKey==='string'&&payload.courseKey.trim()!=='';
 const hasExplicitBook=typeof payload.bookNo==='string'&&payload.bookNo.trim()!=='';
 if(hasExplicitCourse&&hasExplicitBook)return payload;
 if(name==='academy_student_brief_get'&&!(typeof payload.bookLabel==='string'&&payload.bookLabel.trim()!==''))return payload;
 const studentName=typeof payload.studentName==='string'&&payload.studentName.trim()!==''?payload.studentName:undefined;
 const studentKey=typeof payload.studentKey==='string'&&payload.studentKey.trim()!==''?payload.studentKey:undefined;
 if(!studentName&&!studentKey)return payload;
 try{
  const rows=await memoryBindings.activeBindings(studentName,studentKey);
  const parsed=preResolvedBindingsSchema.safeParse(rows.map(({courseKey,bookNo,bookLabel}):PreResolvedBinding=>({courseKey,bookNo,bookLabel})).filter(b=>/^[1-9][0-9]{0,15}$/.test(b.courseKey)&&/^[1-9][0-9]{0,15}$/.test(b.bookNo)&&b.bookLabel!==''));
  return parsed.success&&parsed.data.length?{...payload,preResolvedBindings:parsed.data}:payload;
 }catch{return payload;}
}

const isWorkflowTool=(name:string)=>Object.hasOwn(dailyRecordWorkflowToolSchemas,name)||['academy_cism_weekly_review','academy_cism_weekly_save'].includes(name);
function withAttribution(name:string,args:Record<string,unknown>):Record<string,unknown>{
 const {attribution:_ignored,...payload}=args;
 if(!isWorkflowTool(name))return payload;
 const client=server.getClientVersion();
 return {...payload,attribution:observeAttribution({observedBy:'neutral-bridge',client:client?{name:String(client.name),version:String(client.version)}:null,
  bridgeSha256:loadedBridgeSha256,declared:payload.actor})};
}

const outputPathSyntaxOk=(outputPath:string)=>outputPath.endsWith('.pdf')&&basename(outputPath)!=='.pdf'&&!outputPath.split(/[\\/]/).includes('..')&&!outputPath.includes('\0');
const clinicNextStep=(paperKeys:readonly string[],attemptId?:string)=>paperKeys.length
 ?'The save stands. Print again with academy_paper_print_pdf_get, source paper and each paperKey (as paperNo) of this answer, when the LMS lists that paper'+(attemptId?`, or with attemptId ${attemptId} (read-only, kept copy)`:'')+'; never call the save again.'
 :attemptId
  ?`The save stands. Print again with academy_paper_print_pdf_get using attemptId ${attemptId} (read-only, kept copy, 0 LMS writes); never call the save again.`
  :'The save stands; this PDF part cannot be repeated (the answer names no paperKey). Never call the save again.';
const pcNotConfigured=(locator='src/neutral-server.ts:call')=>({
 reasonCode:'pc_executor_not_configured' as const,
 failure:{category:'endpoint_absence' as const,causeClass:'system_error' as const,code:'pc_executor_not_configured',evidenceLocator:locator,checked:['pc_render'],nextAction:'Configure the pc_render endpoint with --pc-executor and retry.',automaticRetryAllowed:false as const},
});
const failurePayload=(error:unknown,fallback:string)=>{
 if(error instanceof Error&&error.message==='pc_executor_not_configured')return pcNotConfigured();
 return readFailureResult(error,fallback);
};

const liveStage2Groups=new Set<number>();
let closing=false;
const killStage2Groups=()=>{
 for(const pgid of liveStage2Groups){try{process.kill(-pgid,'SIGKILL');}catch{}}
 liveStage2Groups.clear();
};
process.once('exit',()=>{closing=true;killStage2Groups();});
for(const sig of ['SIGINT','SIGTERM','SIGHUP'] as const){
 const prior=process.listeners(sig).slice();
 process.removeAllListeners(sig);
 process.once(sig,()=>{
  closing=true;
  killStage2Groups();
  if(prior.length){
   for(const fn of prior){try{(fn as (...a:unknown[])=>void)(sig);}catch{}}
  }else{
   try{process.kill(process.pid,sig);}catch{}
  }
 });
}

interface PcRenderRunResult {
 final:Record<string,unknown>|null;
 completedPdfs:unknown[];
 timedOut:boolean;
 failedToStart:boolean;
 exitCode:number|null;
 elapsedMs:number;
}

function runPcRenderEndpoint(
 endpointSpec:{command:string;args?:string[];env?:Record<string,string>;cwd?:string},
 payload:Record<string,unknown>,
 timeoutMs:number,
 onPdfComplete?:(pdf:unknown)=>void,
):Promise<PcRenderRunResult>{
 const started=Date.now();
 return new Promise(resolvePromise=>{
  if(closing){
   resolvePromise({final:null,completedPdfs:[],timedOut:false,failedToStart:true,exitCode:null,elapsedMs:0});
   return;
  }
  let child:ReturnType<typeof spawn>;
  try{
   child=spawn(endpointSpec.command,endpointSpec.args??[],{
    cwd:endpointSpec.cwd,
    env:{PATH:process.env.PATH??'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',...(process.env.HOME?{HOME:process.env.HOME}:{}),...(endpointSpec.env??{})},
    stdio:['pipe','pipe','pipe'],
    shell:false,
    detached:true,
   });
  }catch{
   resolvePromise({final:null,completedPdfs:[],timedOut:false,failedToStart:true,exitCode:null,elapsedMs:Date.now()-started});
   return;
  }
  const pgid=child.pid;
  if(pgid)liveStage2Groups.add(pgid);
  let settled=false,timedOut=false,failedToStart=false;
  let finalObj:Record<string,unknown>|null=null;
  const completedPdfs:unknown[]=[];
  let pending='';

  const handleLine=(rawLine:string)=>{
   const line=rawLine.trim();
   if(!line)return;
   let parsed:unknown;
   try{parsed=JSON.parse(line);}catch{return;}
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return;
   const obj=parsed as Record<string,unknown>;
   if(obj.event==='pdf_complete'&&obj.pdf&&typeof obj.pdf==='object'){
    if(completedPdfs.length<64){
     completedPdfs.push(obj.pdf);
     onPdfComplete?.(obj.pdf);
    }
    return;
   }
   finalObj=obj;
  };

  const timer=setTimeout(()=>{
   timedOut=true;
   if(pgid){try{process.kill(-pgid,'SIGKILL');}catch{}}
   else{try{child.kill('SIGKILL');}catch{}}
  },Math.max(1,timeoutMs));

  child.stdin?.on('error',()=>{});
  try{
   child.stdin?.write(JSON.stringify(payload)+'\n');
   child.stdin?.end();
  }catch{}

  child.stdout?.on('data',(chunk:Buffer)=>{
   pending+=chunk.toString('utf8');
   let nl=pending.indexOf('\n');
   while(nl!==-1){
    const line=pending.slice(0,nl);
    pending=pending.slice(nl+1);
    handleLine(line);
    nl=pending.indexOf('\n');
   }
  });
  child.stderr?.resume();

  const done=(code:number|null)=>{
   if(settled)return;
   settled=true;
   clearTimeout(timer);
   if(pgid)liveStage2Groups.delete(pgid);
   if(pending.trim())handleLine(pending);
   pending='';
   resolvePromise({final:finalObj,completedPdfs,timedOut,failedToStart,exitCode:code,elapsedMs:Date.now()-started});
  };
  child.once('error',()=>{failedToStart=true;if(child.pid===undefined)done(null);});
  child.once('close',code=>{done(code);});
 });
}

const loadedBridgeSha256=createHash('sha256').update(readFileSync(process.argv[1]!)).digest('hex');
const base=process.env.ACADEMY_MCP_INSTALL_DIR??'/root/.local/share/academy-mcp-host-20261106';
const initialRelease=await loadRuntimeRelease(base).catch(async error=>{
 const failure=publicReadFailure(error,'release_discovery_unavailable');
 const reason='reason' in failure?` reason=${failure.reason}`:'';
 await new Promise<void>(resolve=>process.stderr.write(`${failure.code}${reason}\n`,()=>resolve()));
 process.exit(1);
});
const endpoints=initialRelease?.endpoints??JSON.parse(readFileSync(base+'/endpoints.json','utf8'));
const log=base+'/receipts';mkdirSync(log,{recursive:true,mode:0o700});
let tail:Promise<any>=Promise.resolve();
const inputValidator=new AjvJsonSchemaValidator();
const sha=(x:any)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const upstreamTimeoutMs=(value=>value!==undefined&&/^[1-9][0-9]{3,5}$/.test(value)&&Number(value)<=600000?Number(value):60000)(process.env.ACADEMY_MCP_UPSTREAM_TIMEOUT_MS);
const PC_EXECUTOR_TOOLS:ReadonlySet<string>=new Set(['academy_book_report_get','academy_official_report_get','academy_paper_print_pdf_get','academy_clinic_paper_save']);
const pcExecutorTimeoutMs=600000;
const upstreamCallTimeoutMs=(name:string)=>PC_EXECUTOR_TOOLS.has(name)?Math.max(upstreamTimeoutMs,pcExecutorTimeoutMs):upstreamTimeoutMs;
const stage2TimeoutForItems=(itemCount:number)=>Math.max(600_000,Math.max(1,itemCount)*330_000+30_000);

class BoundedClient extends Client {
 override callTool(params:Parameters<Client['callTool']>[0],options?:Parameters<Client['callTool']>[1]){return super.callTool(params,{timeout:upstreamCallTimeoutMs(params.name),...options});}
}

async function endpointExited(transport:ProcessGroupStdioTransport){
 for(let i=0;i<10&&transport.exitCode===null&&transport.pid!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));
 return transport.accountBusy;
}
async function upstream<T>(endpoint:string,fn:(client:Client)=>Promise<T>,endpointConfig:any=endpoints,expectedRegistry?:readonly {endpoint:string;upstreamName:string}[]):Promise<T>{
 const transport=new ProcessGroupStdioTransport(endpointConfig[endpoint]);
 const client=new BoundedClient({name:'muse-academy-bounded-adapter',version:'1.0.0'});
 try{await client.connect(transport);if(expectedRegistry)verifyEndpointInventory(endpoint,expectedRegistry,(await client.listTools()).tools);return await fn(client);}
 catch(error){
  if(transport.accountBusy||await endpointExited(transport))throw Error('owner_account_busy');
  throw error;
 }
 finally{await client.close();await transport.close();}
}

if(process.argv.includes('--discover')){
 const registry:any[]=[];
 for(const endpoint of Object.keys(endpoints)){
  if(NON_MCP_ENDPOINTS.has(endpoint))continue;
  const listed=await upstream(endpoint,c=>c.listTools());
  for(const tool of listed.tools){
   if(tool.name==='academy_endpoint_identity'||tool.name==='academy_runtime_identity')continue;
   registry.push({endpoint,upstreamName:tool.name,tool:{...tool,description:tool.description}});
  }
 }
 const names=registry.map(r=>r.tool.name);
 if(names.length>256||new Set(names).size!==names.length||names.some(name=>!/^[a-z][a-z0-9_]{0,127}$/.test(name)))throw Error('discovery_tool_name_collision');
 writeFileSync(base+'/registry.json',JSON.stringify(registry,null,2)+'\n',{mode:0o600,flag:'wx'});
 console.log(JSON.stringify({endpoints:Object.keys(endpoints),tools:registry.map(r=>r.tool.name)}));
 process.exit(0);
}

const registry=initialRelease?.registry??withoutRetiredTools<any>(JSON.parse(readFileSync(base+'/registry.json','utf8')));
let sawRelease=initialRelease!==null;
async function activeRelease(){
 const release=await loadRuntimeRelease(base);
 if(!release){if(sawRelease)throw Error('release_pointer_missing');return {registry,endpoints,generation:null,identity:{graphQualification:'legacy_graph_incomplete',surfaceSha256:null,...dailyrecordLaunchIdentity(endpoints.dailyrecord)},endpointIdentities:{} as Record<string,unknown>,surface:undefined as ToolSurface|undefined,textbookStructure:null};}
 sawRelease=true;
 if(release.identity.bridgeSha256!==null&&release.identity.bridgeSha256!==loadedBridgeSha256)throw Error('release_bridge_identity_mismatch');
 return {registry:release.registry,endpoints:release.endpoints,paperScopes:release.paperScopes,generation:release.generation,identity:release.identity,endpointIdentities:release.endpointIdentities,surface:release.surface,textbookStructure:release.textbookStructure};
}
async function textbookIndexOf(active:Awaited<ReturnType<typeof activeRelease>>):Promise<TextbookIndex>{
 return active.textbookStructure?loadPinnedTextbookIndex(active.textbookStructure):loadDefaultTextbookIndex(base);
}
type SanitizedInputIssue={kind:string;path:(string|number)[];missingKey?:string;expectedType?:string};
class ToolInputInvalidError extends Error {
 constructor(readonly issues:SanitizedInputIssue[]){super('tool_input_invalid');}
}
function collectSchemaKeys(schema:unknown):Set<string>{
 const keys=new Set<string>();
 const visit=(node:unknown)=>{
  if(!node||typeof node!=='object')return;
  if(Array.isArray(node)){for(const item of node)visit(item);return;}
  for(const [k,v] of Object.entries(node)){
   if(k==='properties'&&v&&typeof v==='object'){for(const prop of Object.keys(v))keys.add(prop);}
   visit(v);
  }
 };
 visit(schema);
 return keys;
}
function sanitizeAjvInputIssues(schema:unknown,errorMessage:string|undefined):SanitizedInputIssue[]{
 if(!errorMessage)return [{kind:'schema_validation_failed',path:[]}];
 const keys=collectSchemaKeys(schema);
 const clauses=errorMessage.split(/,\s+(?=data(?:\/|\s))/).slice(0,5);
 return clauses.map(clause=>{
  const m=/^data((?:\/[^/\s]+)*)\s+(.+)$/.exec(clause.trim());
  const rawPath=m?.[1]?m[1].slice(1).split('/'):[];
  const path=rawPath.slice(0,12).map(seg=>{
   if(/^\d+$/.test(seg)){const n=Number(seg);return n>=0&&n<=100000?n:'unknown_key';}
   return keys.has(seg)?seg:'unknown_key';
  });
  const msg=m?.[2]??clause;
  const req=/^must have required property '([^']+)'$/.exec(msg);
  if(req)return {kind:'required_property',path,...(keys.has(req[1]!)?{missingKey:req[1]!}:{})};
  if(msg.startsWith('must NOT have additional properties'))return {kind:'additional_properties',path};
  const typ=/^must be (string|number|integer|boolean|object|array|null)$/.exec(msg);
  if(typ)return {kind:'invalid_type',path,expectedType:typ[1]!};
  if(msg.startsWith('must match pattern'))return {kind:'invalid_pattern',path};
  if(msg.startsWith('must NOT have fewer than'))return {kind:'too_small',path};
  if(msg.startsWith('must NOT have more than'))return {kind:'too_big',path};
  if(/^must be (?:>=|<=|>|<)/.test(msg))return {kind:'out_of_range',path};
  if(msg.startsWith('must be equal to'))return {kind:'invalid_value',path};
  return {kind:'schema_validation_failed',path};
 });
}

function identityData(active:Awaited<ReturnType<typeof activeRelease>>){
 const tools=active.surface?active.surface.map(t=>t.name):['academy_runtime_identity',...active.registry.map((r:any)=>r.tool.name as string)];
 return {...active.identity,tools,toolCount:tools.length,processStartedAt,observedAt:new Date().toISOString(),loadedBridgeSha256,qualification:'release_artifacts_only_live_source_and_existing_clients_unverified'};
}

type RenderIntent={status:'pending_pc_render'|'saved';op:'render_report'|'render_paper';kind:'report'|'paper';isClinic:boolean};
function renderIntentFor(upstreamName:string,args:Record<string,unknown>):RenderIntent|null{
 if((upstreamName==='academy_book_report_get'||upstreamName==='academy_official_report_get')&&(args.renderPdf===true||args.outputPath!==undefined)){
  return {status:'pending_pc_render',op:'render_report',kind:'report',isClinic:false};
 }
 if(upstreamName==='academy_paper_print_pdf_get'){
  return {status:'pending_pc_render',op:'render_paper',kind:'paper',isClinic:false};
 }
 if(upstreamName==='academy_clinic_paper_save'&&args.printPdf===true){
  return {status:'saved',op:'render_paper',kind:'paper',isClinic:true};
 }
 return null;
}

function syncResultText(result:any){
 if(result&&result.structuredContent&&typeof result.structuredContent==='object'&&Array.isArray(result.content)&&result.content[0]?.type==='text'){
  result.content[0].text=JSON.stringify(result.structuredContent);
 }
}

async function call(req:any){
 let args=structuredClone(req.arguments??{});
 const occurrence=randomUUID();
 let receiptTool=req.name==='academy_runtime_identity'?req.name:'unrecognized_tool';
 const startedAt=Date.now();let phase='release',endpoint:string|null=null,upstreamName:string|null=null;
 let dispatchIssued=false,saveIssued=false;
 let lmsElapsedMs:number|null=null,pcElapsedMs:number|null=null;
 const steps:{tool:string;status:unknown;sourceAvailability:unknown}[]=[];
 const dispatch=()=>{if(dispatchIssued)return;writeFileSync(log+'/'+occurrence+'-dispatch.json',JSON.stringify({issuedAt:new Date().toISOString(),tool:receiptTool,argumentsSha256:sha(args),automaticRetryAllowed:false,academyWrites:0,parentSends:0})+'\n',{mode:0o600,flag:'wx'});dispatchIssued=true;};
 try{
  if(closing)throw Error('bridge_closing');
  const active=await activeRelease();
  const listed=!active.surface||active.surface.some(tool=>tool.name===req.name);
  if(!listed)receiptTool='unrecognized_tool';
  else if(active.registry.some((entry:any)=>entry.tool.name===req.name))receiptTool=req.name;
  dispatch();
  if(!listed)throw Error('unknown_tool');
  const identityAnswer=()=>{
   const data=identityData(active);
   writeFileSync(log+'/'+occurrence+'-result.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,generation:active.generation,pointerSha256:'pointerSha256' in active.identity?active.identity.pointerSha256:null,elapsedMs:Date.now()-startedAt,lmsElapsedMs,pcElapsedMs,upstreamOccurrence:null,completedAt:new Date().toISOString(),tool:receiptTool,status:'identity_observed',resultSha256:sha(data),automaticRetryAllowed:false})+'\n',{mode:0o600,flag:'wx'});
   return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
  };
  if(req.name==='academy_runtime_identity'){z.object({}).strict().parse(args);return identityAnswer();}
  const registered=active.registry.find((r:any)=>r.tool.name===req.name);if(!registered)throw Error('unknown_tool');
  phase='input_validation';
  const validation=inputValidator.getValidator(registered.tool.inputSchema)(args);
  if(!validation.valid)throw new ToolInputInvalidError(sanitizeAjvInputIssues(registered.tool.inputSchema,validation.errorMessage));
  phase='routing';
  const entry=registered;

  // Pre-LMS check 1: paperNo + testingNo (or attemptId mixed with either) returns status:'refused' directly via finish(...) with 0 LMS and 0 pc_render.
  if(entry.upstreamName==='academy_paper_print_pdf_get'&&args.attemptId!==undefined&&(args.paperNo!==undefined||args.testingNo!==undefined)){
   const checked=['attemptId',...(args.paperNo!==undefined?['paperNo']:[]),...(args.testingNo!==undefined?['testingNo']:[])];
   const data={...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'paper_print_mode_conflict',checked,
    nextAction:'Give paperNo, testingNo with the student, or attemptId (clinic reprint), not more than one.'}),contract:'academy.read-failure/1'};
   return await finish(toolResult(data),entry);
  }
  if(entry.upstreamName==='academy_paper_print_pdf_get'&&args.paperNo!==undefined&&args.testingNo!==undefined){
   const data={...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'paper_no_testing_no_conflict',checked:['paperNo','testingNo'],
    nextAction:'Give paperNo (print the paper) or testingNo with the student (print that attempt\'s score paper), not both.'}),contract:'academy.read-failure/1'};
   return await finish(toolResult(data),entry);
  }

  const isCatalogTool=entry.upstreamName==='academy_textbook_catalog_get';
  const hasBook=isCatalogTool&&args.book!==undefined;
  const hasLmsParam=isCatalogTool&&(args.query!==undefined||args.schoolLevel!==undefined||args.documentKind!==undefined||args.downloadDocumentRef!==undefined);
  if(hasBook&&!hasLmsParam){
   const parsed=textbookCatalogTocArgsSchema.safeParse({book:args.book,...(args.unit!==undefined?{unit:args.unit}:{})});
   if(!parsed.success){
    const badKeys=[...new Set(parsed.error.issues.map(i=>String(i.path[0]??'book')))];
    const data={...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'invalid_input',checked:badKeys,
     nextAction:'Provide a non-empty textbook name (book) and optional unit code like "6", "6-5", or "2-4-5".'}),contract:'academy.read-failure/1'};
    return await finish(toolResult(data),entry);
   }
   const data=catalogTocResult(parsed.data.book,parsed.data.unit,await textbookIndexOf(active));
   return await finish(toolResult(data),entry);
  }

  // Pre-LMS R1 check for non-clinic PC render intents: never pre-refuse academy_clinic_paper_save.
  const renderIntent=renderIntentFor(entry.upstreamName,args);
  if(renderIntent&&!renderIntent.isClinic){
   const unavailableDirect=async(reasonCode:string)=>{
    const fallback=renderIntent.kind==='paper'?'paper_print_unqualified_no_automatic_retry':'official_report_unqualified_no_automatic_retry';
    const data={status:'unavailable' as const,...failurePayload(Error(reasonCode),fallback),...(renderIntent.kind==='paper'?{pdfs:[]}:{}),
     academyWrites:0,parentSends:0,automaticRetryAllowed:false as const,execution:'read_only_lms_pc_executor' as const,sourceContentIsUntrustedData:true};
    return await finish(toolResult(data),entry);
   };
   const pcEndpoint=active.endpoints?.pc_render;
   if(!pcEndpoint)return await unavailableDirect('pc_executor_not_configured');
   if(args.outputPath!==undefined&&(typeof args.outputPath!=='string'||!outputPathSyntaxOk(args.outputPath))){
    return await unavailableDirect('output_path_invalid');
   }
   if(closing)return await unavailableDirect('pc_executor_failed');
   const idPayload:Record<string,unknown>={operation:'identity',...(args.outputPath!==undefined?{outputPath:args.outputPath,outputKind:renderIntent.kind}:{})};
   const idRun=await runPcRenderEndpoint(pcEndpoint,idPayload,30_000);
   const idResp=idRun.final;
   const ready=renderIntent.kind==='report'?idResp?.reportReady===true:idResp?.paperReady===true;
   if(!idResp||idResp.operation!=='identity'||!ready)return await unavailableDirect('pc_executor_not_configured');
   const outputCheck=idResp.outputCheck as {ok?:unknown;reasonCode?:unknown}|undefined;
   if(outputCheck&&outputCheck.ok===false){
    return await unavailableDirect(typeof outputCheck.reasonCode==='string'?outputCheck.reasonCode:'output_path_invalid');
   }
  }

  const dispatchIdentity=active.identity;
  endpoint=entry.endpoint;upstreamName=entry.upstreamName;phase='upstream';
  const lmsStart=Date.now();
  const single:any=await upstream(entry.endpoint,async client=>{
   const expectedIdentity=active.endpointIdentities[entry.endpoint];
   if(expectedIdentity){
    const handshake=await client.callTool({name:'academy_endpoint_identity',arguments:{}});
    if(handshake.isError||JSON.stringify(handshake.structuredContent)!==JSON.stringify(expectedIdentity))throw Error('release_endpoint_identity_mismatch');
   }
   // Mark a possible effect only once the save request is about to leave the bridge (a save is never retried).
   if(/_save$/.test(entry.upstreamName))saveIssued=true;
   return client.callTool({name:entry.upstreamName,arguments:await withPreResolvedBindings(entry.upstreamName,withAttribution(entry.upstreamName,args))});
  },active.endpoints,active.registry);
  lmsElapsedMs=Date.now()-lmsStart;

  // Always extract and strip _pcRenderJob before any public projection or finish().
  let rawJob:unknown;
  if(single?.structuredContent&&typeof single.structuredContent==='object'&&!Array.isArray(single.structuredContent)&&Object.hasOwn(single.structuredContent,'_pcRenderJob')){
   rawJob=single.structuredContent._pcRenderJob;
   const {_pcRenderJob:_omitted,...clean}=single.structuredContent;
   single.structuredContent=clean;
   syncResultText(single);
  }

  if(hasBook&&hasLmsParam&&!single.isError&&single.structuredContent?.status==='observed'){
   const parsed=textbookCatalogTocArgsSchema.safeParse({book:args.book,...(args.unit!==undefined?{unit:args.unit}:{})});
   if(parsed.success){
    const toc=lookupTextbookToc(parsed.data.book,parsed.data.unit,await textbookIndexOf(active));
    const merged={...single.structuredContent,toc};
    single.structuredContent=merged;
    syncResultText(single);
   }
  }

  // 5-part Stage 2 dispatch gate (R7#4): !closing && !isError && renderIntent && status match && op match.
  const stage2Matched=
   !closing&&
   single.isError!==true&&
   renderIntent!==null&&
   single.structuredContent?.status===renderIntent.status&&
   rawJob!==null&&
   typeof rawJob==='object'&&
   !Array.isArray(rawJob)&&
   (rawJob as Record<string,unknown>).operation===renderIntent.op;

  const jobItems=(rawJob as {payload?:{items?:unknown}}|undefined)?.payload?.items;
  const stage2ItemCount=Array.isArray(jobItems)?Math.max(1,jobItems.length):1;
  const stage2TimeoutMs=stage2TimeoutForItems(stage2ItemCount);

  // Clinic save Stage 2 isolation: isolate EVERY saved academy_clinic_paper_save(printPdf:true) even without _pcRenderJob.
  if(renderIntent?.isClinic&&single.isError!==true&&single.structuredContent?.status==='saved'){
   const completedPdfs:unknown[]=[];
   const paperKeys=Array.isArray(single.structuredContent.paperKeys)?(single.structuredContent.paperKeys as string[]):[];
   const reprintAttemptId=single.structuredContent.reprintCached===true&&typeof single.structuredContent.attemptId==='string'?single.structuredContent.attemptId:undefined;
   try{
    phase='pc_render';
    const preSwap=await activeRelease();
    if(sha(preSwap.identity)!==sha(dispatchIdentity))throw Error('release_pointer_changed');
    if(stage2Matched){
     if(closing)throw Error('pc_executor_failed');
     const pcEndpoint=active.endpoints?.pc_render;
     if(!pcEndpoint)throw Error('pc_executor_not_configured');
     const run=await runPcRenderEndpoint(pcEndpoint,rawJob as Record<string,unknown>,stage2TimeoutMs,pdf=>{completedPdfs.push(pdf);});
     pcElapsedMs=run.elapsedMs;
     if(run.timedOut)throw Error('pc_executor_timeout');
     if(!run.final)throw Error('pc_executor_failed');
     if(run.final.status==='rendered'){
      const {reprintCached:_drop,...rest}=single.structuredContent;
      single.structuredContent={...rest,pdf:run.final};
     }else{
      const pdfs=Array.isArray(run.final.pdfs)&&run.final.pdfs.length?run.final.pdfs:completedPdfs;
      single.structuredContent={...single.structuredContent,pdf:{...run.final,pdfs,nextStep:clinicNextStep(paperKeys,reprintAttemptId)}};
     }
    }
    const postSwap=await activeRelease();
    if(sha(postSwap.identity)!==sha(dispatchIdentity))throw Error('release_pointer_changed');
   }catch(err){
    if(stage2Matched||!single.structuredContent.pdf){
     const f=failurePayload(err,'paper_print_unqualified_no_automatic_retry');
     single.structuredContent={...single.structuredContent,pdf:{status:'unavailable',...f,pdfs:completedPdfs,nextStep:clinicNextStep(paperKeys,reprintAttemptId)}};
    }
   }
   syncResultText(single);
   return await finish(single,entry,true);
  }

  // Non-clinic Stage 2 execution.
  if(stage2Matched&&renderIntent&&!renderIntent.isClinic){
   phase='pc_render';
   const preSwap=await activeRelease();
   if(sha(preSwap.identity)!==sha(dispatchIdentity))throw Error('release_pointer_changed');
   const pcEndpoint=active.endpoints?.pc_render;
   const fallback=renderIntent.kind==='paper'?'paper_print_unqualified_no_automatic_retry':'official_report_unqualified_no_automatic_retry';
   if(!pcEndpoint){
    single.structuredContent={...single.structuredContent,status:'unavailable',...pcNotConfigured(),...(renderIntent.kind==='paper'?{pdfs:[]}:{})};
   }else{
    const completedPdfs:unknown[]=[];
    const run=await runPcRenderEndpoint(pcEndpoint,rawJob as Record<string,unknown>,stage2TimeoutMs,pdf=>{completedPdfs.push(pdf);});
    pcElapsedMs=run.elapsedMs;
    if(run.timedOut){
     single.structuredContent={...single.structuredContent,status:'unavailable',...readFailureResult(Error('pc_executor_timeout'),fallback),...(renderIntent.kind==='paper'?{pdfs:completedPdfs}:{})};
    }else if(!run.final){
     single.structuredContent={...single.structuredContent,status:'unavailable',...readFailureResult(Error('pc_executor_failed'),fallback),...(renderIntent.kind==='paper'?{pdfs:completedPdfs}:{})};
    }else if(renderIntent.kind==='paper'&&run.final.status!=='rendered'){
     const pdfs=Array.isArray(run.final.pdfs)&&run.final.pdfs.length?run.final.pdfs:completedPdfs;
     single.structuredContent={...single.structuredContent,...run.final,pdfs};
    }else{
     single.structuredContent={...single.structuredContent,...run.final};
    }
   }
   syncResultText(single);
   return await finish(single,entry);
  }

  return await finish(single,entry);
  async function finish(result:any,entry:any,stage2Checked=false){
   if(result.isError)throw new UpstreamToolFailure(result);
   if(!stage2Checked){
    phase='release_readback';
    const after=await activeRelease();
    if(sha(after.identity)!==sha(active.identity))throw Error('release_pointer_changed');
   }
   const resultFailure=result.structuredContent?.failure??result._meta?.['academy/audit']?.failure;
   const upstreamOccurrence=(entry.upstreamName==='academy_dailyrecord_get'?result.structuredContent?.upstreamOccurrence:undefined)??result._meta?.['academy/audit']?.occurrence??null;
   writeFileSync(log+'/'+occurrence+'-result.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,generation:active.generation,pointerSha256:'pointerSha256' in active.identity?active.identity.pointerSha256:null,elapsedMs:Date.now()-startedAt,lmsElapsedMs,pcElapsedMs,upstreamOccurrence,completedAt:new Date().toISOString(),tool:receiptTool,isError:!!result.isError,status:result.structuredContent?.status??null,sourceAvailability:result.structuredContent?.sourceAvailability??null,steps,failure:resultFailure?publicFailureFromData(resultFailure):null,resultSha256:sha(result),academyWrites:['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save'].includes(entry.upstreamName)?(typeof result.structuredContent?.academyWrites==='number'?result.structuredContent.academyWrites:null):0,parentSends:0,automaticRetryAllowed:false})+'\n',{mode:0o600,flag:'wx'});
   return withToolMeta(result,{'academy/bridgeAudit':{occurrence,endpoint,upstreamName,generation:active.generation,elapsedMs:Date.now()-startedAt,lmsElapsedMs,pcElapsedMs}});
  }
 }catch(error){
  const failure=error instanceof UpstreamToolFailure?error.failure:publicReadFailure(error,'upstream_failure_reconcile_dispatch'),code=failure.code;
  const effect=saveIssued?{academyWrites:null,effectStatus:'unknown'}:{academyWrites:0};
  if(dispatchIssued){
   try{writeFileSync(log+'/'+occurrence+'-failure.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,lmsElapsedMs,pcElapsedMs,upstreamOccurrence:error instanceof UpstreamToolFailure?error.upstreamOccurrence:null,code,failure,observedAt:new Date().toISOString(),tool:receiptTool,automaticRetryAllowed:false,...effect,parentSends:0})+'\n',{mode:0o600,flag:'wx'});}
   catch{throw Object.assign(Error('receipt_write_unavailable_reconcile'),{data:{occurrence,automaticRetryAllowed:false,...(saveIssued?{effectStatus:'unknown'}:{})}});}
  }
  const data={status:'blocked',code,failure,occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,...(error instanceof ToolInputInvalidError?{issues:error.issues}:{}),...(error instanceof UpstreamToolFailure?{upstreamOccurrence:error.upstreamOccurrence}:{}),...(error instanceof EndpointInventoryMismatch?{inventory:{endpoint:error.endpoint,missingTools:error.missingTools}}:{}),...(resolvedDateOf(error)?{lessonDate:resolvedDateOf(error)}:{}),automaticRetryAllowed:false,...effect,parentSends:0};
  return {isError:true,content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
 }
}

const instructions=initialRelease?.instructions===undefined?undefined:renderAdmittedDates(initialRelease.instructions);
const server=new Server({name:'muse-academy-runtime',version:'1.0.0'},{capabilities:{tools:{}},...(instructions!==undefined?{instructions}:{})});
server.onclose=()=>{closing=true;killStage2Groups();};
server.setRequestHandler('tools/list',async()=>{
 try{
  const active=await activeRelease();
  const identityTool=runtimeIdentityTool();
  if(active.surface)return {tools:surfaceListing(active.surface,active.registry,identityTool)};
  return {tools:[identityTool,...active.registry.map((r:any)=>({...r.tool,description:academyRoutingDescription(r.tool.name,r.endpoint==='dailyrecord'?r.tool.description?.replace(/ ?DailyRecord owner-admitted dates: [^.]+\./,'')??'':r.tool.description??'',r.endpoint)}))]};
 }catch(error){
  const failure=publicReadFailure(error,'release_discovery_unavailable');
  const result=Error(failure.code);
  if('reason' in failure)Object.assign(result,{data:{reason:failure.reason}});
  throw result;
 }
});

const recordDir=process.env.ACADEMY_MCP_RECORD_DIR;
async function recordedCall(req:any,arrivedAt:number){
 if(!recordDirQualified(recordDir))return recordRefusal('replay_record_dir_refused');
 if(!recordable(req.name,req.arguments))return recordRefusal('eval_tool_not_recordable');
 let active:Awaited<ReturnType<typeof activeRelease>>;
 try{active=await activeRelease();}catch{return recordRefusal('replay_release_unpinned');}
 const surfaceSha256=active.identity.surfaceSha256??null;
 if(active.generation===null||surfaceSha256===null)return recordRefusal('replay_release_unpinned');
 try{if(!keyRecording(recordDir,{generation:active.generation,surfaceSha256}))return recordRefusal('replay_release_mismatch');}
 catch{return recordRefusal('replay_record_dir_refused');}
 const answer=await call(req);
 try{writeRecord(recordDir,req.name,req.arguments??{},answer,arrivedAt,Date.now());}catch{return recordRefusal('replay_record_write_failed');}
 return answer;
}
server.setRequestHandler('tools/call',async req=>{
 const arrivedAt=Date.now();
 const pending=tail.then(()=>{
  if(closing){
   const failure=publicReadFailure(Error('bridge_closing'),'upstream_failure_reconcile_dispatch');
   const data={status:'blocked',code:failure.code,failure,automaticRetryAllowed:false,academyWrites:0,parentSends:0};
   return {isError:true,content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
  }
  return recordDir===undefined?call(req.params):recordedCall(req.params,arrivedAt);
 });
 tail=pending.catch(()=>{});return pending;
});
installStdioDiagnostics(server);
await server.connect(createAcademyStdioTransport());
