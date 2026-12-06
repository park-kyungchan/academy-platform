import {withToolMeta} from './tool-result.ts';
import {EndpointInventoryMismatch,verifyEndpointInventory} from './endpoint-inventory.ts';
import {UpstreamToolFailure} from './upstream-failure.ts';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/server/validators/ajv';
import {installStdioDiagnostics,createAcademyStdioTransport} from './stdio-diagnostics.ts';
import {publicReadFailure,publicFailureFromData,structuredFailure,type ReadFailureCategory} from './read-failure.ts';
import {catalogTocResult,loadDefaultTextbookIndex,loadPinnedTextbookIndex,lookupTextbookToc,textbookCatalogTocArgsSchema,type TextbookIndex} from './textbook-toc.ts';
import {academyRoutingDescription} from './routing-context.ts';
// Source-owned version of the installed neutral bridge. Failures close per
// request. The endpoints own the teacher boundary; no date or student list gates a call.
import {Server} from '@modelcontextprotocol/server';
import {Client} from '@modelcontextprotocol/client';
import {ProcessGroupStdioTransport} from './upstream-process.ts';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {dailyRecordScopeSchema,type DailyRecordScope} from './dailyrecord-context.ts';
import {resolvedDateOf} from './read-input.ts';
import {loadRuntimeRelease,withoutRetiredTools,type ToolSurface} from './runtime-release.ts';
import {observeAttribution} from './dailyrecord-workflow.ts';
import {dailyRecordWorkflowToolSchemas} from './dailyrecord.ts';
import {surfaceListing,runtimeIdentityTool,renderAdmittedDates} from './surface-listing.ts';
import {keyRecording,recordable,recordDirQualified,recordRefusal,writeRecord} from './eval-record.ts';
import {NON_MCP_ENDPOINTS} from './non-mcp-endpoints.ts';
import {bridgeBindingReader} from './historical-binding-reader.ts';
import {preResolvedBindingsSchema,type PreResolvedBinding} from './book-key-resolver.ts';
const processStartedAt=new Date().toISOString();
// --memory-bindings <memoryBin> <storePath>, or <install base>/memory-bindings.json (PC-R2, PC-R3; the launcher passes no argument): the bridge runs as root and is the only reader of the root-only
// `edu-academy-memory` store. It forwards the active bindings of the student of a book report as `preResolvedBindings`, so the
// uid 10000 endpoint never opens the store. Read subcommands only (src/historical-binding-reader.ts); without the option nothing is forwarded.
const memoryBindings=bridgeBindingReader(process.argv.slice(2).filter(a=>a!=='--discover'),process.env.ACADEMY_MCP_INSTALL_DIR??'/root/.local/share/academy-mcp');
const PRE_RESOLVED_TOOLS:ReadonlySet<string>=new Set(['academy_book_report_get','academy_textbook_results_get','academy_student_brief_get']);
/** The arguments of an upstream call: a caller's own `preResolvedBindings` is always dropped; the bridge's reading replaces it. A store that
 * cannot be read or names the student twice forwards nothing: the endpoint then resolves from the live list, its cache and GetMyCourseList. */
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
// Owner workflow attribution: what this bridge actually observes
// about its caller (MCP client info, process, parent command, Herdr pane),
// plus the caller's declared actor. A caller-typed attribution is discarded.
const isWorkflowTool=(name:string)=>Object.hasOwn(dailyRecordWorkflowToolSchemas,name)||['academy_cism_weekly_review','academy_cism_weekly_save'].includes(name);
function withAttribution(name:string,args:Record<string,unknown>):Record<string,unknown>{
 const {attribution:_ignored,...payload}=args;
 if(!isWorkflowTool(name))return payload;
 const client=server.getClientVersion();
 return {...payload,attribution:observeAttribution({observedBy:'neutral-bridge',client:client?{name:String(client.name),version:String(client.version)}:null,
  bridgeSha256:loadedBridgeSha256,declared:payload.actor})};
}
const bridgeTicketPrefix='muse-academy-observation:';
const loadedBridgeSha256=createHash('sha256').update(readFileSync(process.argv[1]!)).digest('hex');
const base=process.env.ACADEMY_MCP_INSTALL_DIR??'/root/.local/share/academy-mcp';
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
// The bound of one upstream tool call: the SDK's default of 60 s unless the
// launch sets ACADEMY_MCP_UPSTREAM_TIMEOUT_MS (1000 to 600000).
const upstreamTimeoutMs=(value=>value!==undefined&&/^[1-9][0-9]{3,5}$/.test(value)&&Number(value)<=600000?Number(value):60000)(process.env.ACADEMY_MCP_UPSTREAM_TIMEOUT_MS);
// The tools that drive the PC executor (specs/academy-mcp/tool-surface.md R15): one call
// runs several items of up to 300 s each on the user's PC, so the bridge bounds it by at
// least 600 s; the executor's own bounds stay.
const PC_EXECUTOR_TOOLS:ReadonlySet<string>=new Set(['academy_book_report_get','academy_official_report_get','academy_paper_print_pdf_get','academy_clinic_paper_save']);
const pcExecutorTimeoutMs=600000;
const upstreamCallTimeoutMs=(name:string)=>PC_EXECUTOR_TOOLS.has(name)?Math.max(upstreamTimeoutMs,pcExecutorTimeoutMs):upstreamTimeoutMs;
class BoundedClient extends Client {
 override callTool(params:Parameters<Client['callTool']>[0],options?:Parameters<Client['callTool']>[1]){return super.callTool(params,{timeout:upstreamCallTimeoutMs(params.name),...options});}
}
// Each call starts its endpoint in a new process group and ends the whole
// group when the call ends, whether it succeeded, failed or timed out
// (src/upstream-process.ts): nothing the call started outlives it.
/** Whether the endpoint command ended with flock's conflict exit: its exit status may land just after the failed connect. */
async function endpointExited(transport:ProcessGroupStdioTransport){
 for(let i=0;i<10&&transport.exitCode===null&&transport.pid!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));
 return transport.accountBusy;
}
async function upstream<T>(endpoint:string,fn:(client:Client)=>Promise<T>,endpointConfig:any=endpoints,expectedRegistry?:readonly {endpoint:string;upstreamName:string}[]):Promise<T>{

 const transport=new ProcessGroupStdioTransport(endpointConfig[endpoint]);
 const client=new BoundedClient({name:'muse-academy-bounded-adapter',version:'1.0.0'});
 try{await client.connect(transport);if(expectedRegistry)verifyEndpointInventory(endpoint,expectedRegistry,(await client.listTools()).tools);return await fn(client);}
 catch(error){
  // R10 of specs/academy-mcp/direct-key-lookup.md: flock's conflict exit 75 is the account lock still held after its wait.
  if(transport.accountBusy||await endpointExited(transport))throw Error('owner_account_busy');
  throw error;
 }
 finally{await client.close();await transport.close();}
}
if(process.argv.includes('--discover')){
 const registry:any[]=[];
 for(const endpoint of Object.keys(endpoints)){
  // A non-MCP endpoint (the read-only probe, specs/academy-mcp/direct-reads.md R11, R16) has no tool to list.
  if(NON_MCP_ENDPOINTS.has(endpoint))continue;
  const listed=await upstream(endpoint,c=>c.listTools());
  for(const tool of listed.tools){
   // The neutral route composes both reads in one upstream lifetime/account lock.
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
 if(!release){if(sawRelease)throw Error('release_pointer_missing');return {registry,endpoints,generation:null,identity:{graphQualification:'legacy_graph_incomplete',surfaceSha256:null},endpointIdentities:{} as Record<string,unknown>,surface:undefined as ToolSurface|undefined,textbookStructure:null};}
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
 // At most five issues: enough to correct a call, short enough for a small model.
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
async function call(req:any){
 let args=structuredClone(req.arguments??{});
 const occurrence=randomUUID();
 let receiptTool=req.name==='academy_runtime_identity'?req.name:'unrecognized_tool';
 const startedAt=Date.now();let phase='release',endpoint:string|null=null,upstreamName:string|null=null;
 let dispatchIssued=false,saveIssued=false;
 const steps:{tool:string;status:unknown;sourceAvailability:unknown}[]=[];
 const dispatch=()=>{if(dispatchIssued)return;writeFileSync(log+'/'+occurrence+'-dispatch.json',JSON.stringify({issuedAt:new Date().toISOString(),tool:receiptTool,argumentsSha256:sha(args),automaticRetryAllowed:false,academyWrites:0,parentSends:0})+'\n',{mode:0o600,flag:'wx'});dispatchIssued=true;};
 try{
  const active=await activeRelease();
  // A pinned surface is the whole callable set: an unlisted name is an unknown tool.
  const listed=!active.surface||active.surface.some(tool=>tool.name===req.name);
  if(!listed)receiptTool='unrecognized_tool';
  else if(active.registry.some((entry:any)=>entry.tool.name===req.name))receiptTool=req.name;
  dispatch();
  if(!listed)throw Error('unknown_tool');
  const identityAnswer=()=>{
   const data=identityData(active);
   writeFileSync(log+'/'+occurrence+'-result.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,generation:active.generation,pointerSha256:'pointerSha256' in active.identity?active.identity.pointerSha256:null,elapsedMs:Date.now()-startedAt,upstreamOccurrence:null,completedAt:new Date().toISOString(),tool:receiptTool,status:'identity_observed',resultSha256:sha(data),automaticRetryAllowed:false})+'\n',{mode:0o600,flag:'wx'});
   return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
  };
  if(req.name==='academy_runtime_identity'){z.object({}).strict().parse(args);return identityAnswer();}
  const registered=active.registry.find((r:any)=>r.tool.name===req.name);if(!registered)throw Error('unknown_tool');
  phase='input_validation';
  // Always the registry's schema: a displayed surface schema never changes what is accepted.
  const validation=inputValidator.getValidator(registered.tool.inputSchema)(args);
  if(!validation.valid)throw new ToolInputInvalidError(sanitizeAjvInputIssues(registered.tool.inputSchema,validation.errorMessage));
  phase='routing';
  const entry=registered;
  const isCatalogTool=entry.upstreamName==='academy_textbook_catalog_get';
  const hasBook=isCatalogTool&&args.book!==undefined;
  const hasLmsParam=isCatalogTool&&(args.query!==undefined||args.schoolLevel!==undefined||args.documentKind!==undefined||args.downloadDocumentRef!==undefined);
  if(hasBook&&!hasLmsParam){
   const parsed=textbookCatalogTocArgsSchema.safeParse({book:args.book,...(args.unit!==undefined?{unit:args.unit}:{})});
   if(!parsed.success){
    const badKeys=[...new Set(parsed.error.issues.map(i=>String(i.path[0]??'book')))];
    const data={...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'invalid_input',checked:badKeys,
     nextAction:'Provide a non-empty textbook name (book) and optional unit code like "6", "6-5", or "2-4-5".'}),contract:'academy.read-failure/1'};
    return await finish({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data},entry);
   }
   const data=catalogTocResult(parsed.data.book,parsed.data.unit,await textbookIndexOf(active));
   return await finish({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data},entry);
  }
  endpoint=entry.endpoint;upstreamName=entry.upstreamName;phase='upstream';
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
  if(hasBook&&hasLmsParam&&!single.isError&&single.structuredContent?.status==='observed'){
   const parsed=textbookCatalogTocArgsSchema.safeParse({book:args.book,...(args.unit!==undefined?{unit:args.unit}:{})});
   if(parsed.success){
    const toc=lookupTextbookToc(parsed.data.book,parsed.data.unit,await textbookIndexOf(active));
    const merged={...single.structuredContent,toc};
    single.structuredContent=merged;
    if(Array.isArray(single.content)&&single.content[0]?.type==='text')single.content[0].text=JSON.stringify(merged);
   }
  }
  return await finish(single,entry);
  async function finish(result:any,entry:any){
  if(result.isError)throw new UpstreamToolFailure(result);
  phase='release_readback';
  const after=await activeRelease();
  if(sha(after.identity)!==sha(active.identity))throw Error('release_pointer_changed');
  const resultFailure=result.structuredContent?.failure??result._meta?.['academy/audit']?.failure;
  writeFileSync(log+'/'+occurrence+'-result.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,generation:active.generation,pointerSha256:'pointerSha256' in active.identity?active.identity.pointerSha256:null,elapsedMs:Date.now()-startedAt,upstreamOccurrence:(entry.upstreamName==='academy_dailyrecord_get'?result.structuredContent?.upstreamOccurrence:undefined)??result._meta?.['academy/audit']?.occurrence??null,completedAt:new Date().toISOString(),tool:receiptTool,isError:!!result.isError,status:result.structuredContent?.status??null,sourceAvailability:result.structuredContent?.sourceAvailability??null,steps,failure:resultFailure?publicFailureFromData(resultFailure):null,resultSha256:sha(result),academyWrites:['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save'].includes(entry.upstreamName)?(typeof result.structuredContent?.academyWrites==='number'?result.structuredContent.academyWrites:null):0,parentSends:0,automaticRetryAllowed:false})+'\n',{mode:0o600,flag:'wx'});
  return withToolMeta(result,{'academy/bridgeAudit':{occurrence,endpoint,upstreamName,generation:active.generation,elapsedMs:Date.now()-startedAt}});
  }
 }catch(error){
  const failure=error instanceof UpstreamToolFailure?error.failure:publicReadFailure(error,'upstream_failure_reconcile_dispatch'),code=failure.code;
  // Before a durable dispatch receipt, no upstream operation has started and
  // the release base may not be a qualified or accessible receipt target.
  // Once the upstream save was invoked, neither a transport failure nor a
  // failed receipt proves whether the source write took effect.
  const effect=saveIssued?{academyWrites:null,effectStatus:'unknown'}:{academyWrites:0};
  if(dispatchIssued){
   try{writeFileSync(log+'/'+occurrence+'-failure.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,upstreamOccurrence:error instanceof UpstreamToolFailure?error.upstreamOccurrence:null,code,failure,observedAt:new Date().toISOString(),tool:receiptTool,automaticRetryAllowed:false,...effect,parentSends:0})+'\n',{mode:0o600,flag:'wx'});}
   catch{throw Object.assign(Error('receipt_write_unavailable_reconcile'),{data:{occurrence,automaticRetryAllowed:false,...(saveIssued?{effectStatus:'unknown'}:{})}});}
  }
  const data={status:'blocked',code,failure,occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,...(error instanceof ToolInputInvalidError?{issues:error.issues}:{}),...(error instanceof UpstreamToolFailure?{upstreamOccurrence:error.upstreamOccurrence}:{}),...(error instanceof EndpointInventoryMismatch?{inventory:{endpoint:error.endpoint,missingTools:error.missingTools}}:{}),...(resolvedDateOf(error)?{lessonDate:resolvedDateOf(error)}:{}),automaticRetryAllowed:false,...effect,parentSends:0};
  return {isError:true,content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
 }
}
// The surface's instructions of the release loaded at start, fixed for the life of the process.
// No date window gates a read: the placeholder {{admittedDates}} of an older surface renders as `any date`.
const instructions=initialRelease?.instructions===undefined?undefined:renderAdmittedDates(initialRelease.instructions);
const server=new Server({name:'muse-academy-runtime',version:'1.0.0'},{capabilities:{tools:{}},...(instructions!==undefined?{instructions}:{})});
server.setRequestHandler('tools/list',async()=>{
 try{
 const active=await activeRelease();
 const identityTool=runtimeIdentityTool();
 // The surface's text is shown verbatim; only {{admittedDates}} renders as `any date` (src/surface-listing.ts).
 if(active.surface)return {tools:surfaceListing(active.surface,active.registry,identityTool)};
 return {tools:[identityTool,...active.registry.map((r:any)=>({...r.tool,description:academyRoutingDescription(r.tool.name,r.endpoint==='dailyrecord'?r.tool.description?.replace(/ ?DailyRecord owner-admitted dates: [^.]+\./,'')??'':r.tool.description??'',r.endpoint)}))]};
 }catch(error){
  const failure=publicReadFailure(error,'release_discovery_unavailable');
  const result=Error(failure.code);
  if('reason' in failure)Object.assign(result,{data:{reason:failure.reason}});
  throw result;
 }
});
// Recording mode (specs/academy-mcp/eval-replay.md R1 to R4, R9): only with ACADEMY_MCP_RECORD_DIR set. Its checks run
// before call(), so a refused call sends no request and writes no record; the answer of a recorded call is call()'s own.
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
 const pending=tail.then(()=>recordDir===undefined?call(req.params):recordedCall(req.params,arrivedAt));
 tail=pending.catch(()=>{});return pending;
});
installStdioDiagnostics(server);
await server.connect(createAcademyStdioTransport());
