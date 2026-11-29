import {withToolMeta} from './tool-result.ts';
import {EndpointInventoryMismatch,verifyEndpointInventory} from './endpoint-inventory.ts';
import {UpstreamToolFailure} from './upstream-failure.ts';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/server/validators/ajv';
import {installStdioDiagnostics,createAcademyStdioTransport} from './stdio-diagnostics.ts';
import {publicReadFailure,publicFailureFromData,type ReadFailureCategory} from './read-failure.ts';
import {academyRoutingDescription} from './routing-context.ts';
// Source-owned version of the installed neutral bridge. Failures close per
// request. The endpoints own the teacher boundary; no date or student list gates a call.
import {Server} from '@modelcontextprotocol/server';
import {Client} from '@modelcontextprotocol/client';
import {ProcessGroupStdioTransport} from './upstream-process.ts';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {dailyRecordGetSchema,readDailyRecordByName} from './dailyrecord-read.ts';
import {dailyRecordScopeSchema,type DailyRecordScope} from './dailyrecord-context.ts';
import {dailyTestHeaderRouteSchema,readDailyTestHeaders} from './dailytest-header-route.ts';
import {resolvedDateOf} from './read-input.ts';
import {loadRuntimeRelease,withoutRetiredTools,type ToolSurface} from './runtime-release.ts';
import {PaperScopeUnresolvedError,selectPaperRoute} from './paper-scope-routing.ts';
import {observeAttribution} from './dailyrecord-workflow.ts';
import {dailyRecordWorkflowToolSchemas,prestudyGetSchema} from './dailyrecord.ts';
import {liftIntakeContext} from './dailyrecord-write-input.ts';
import {surfaceListing,runtimeIdentityTool,renderAdmittedDates} from './surface-listing.ts';
import {keyRecording,recordable,recordDirQualified,recordRefusal,writeRecord} from './eval-record.ts';
import {NON_MCP_ENDPOINTS} from './non-mcp-endpoints.ts';
import {compositionEntries,consolidatedTool,isCompositionEntry,planConsolidatedCall,projectPrestudy,ConsolidatedInputInvalid,type Plan,type PlannedStep} from './consolidated-tools.ts';
const processStartedAt=new Date().toISOString();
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
const PC_EXECUTOR_TOOLS:ReadonlySet<string>=new Set(['academy_official_report_pdf_get','academy_paper_print_pdf_get','academy_clinic_paper_save']);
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
   if(tool.name==='academy_dailyrecord_get'||tool.name==='academy_endpoint_identity'||tool.name==='academy_runtime_identity')continue;
   if(endpoint==='saved'&&/^academy_(dailyrecord_|cism_|item_answer_lookup|runtime_read_admission|student_metadata|student_resolve|endpoint_identity|runtime_identity)/.test(tool.name))continue;
   registry.push({endpoint,upstreamName:tool.name,tool:{...tool,name:endpoint==='paper2'?'class2_'+tool.name:tool.name,description:tool.description+' '+(endpoint==='saved'?'Preserved evidence only; coverage/freshness is explicit.':['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save'].includes(tool.name)?'One serialized native write batch; releases the account lock after completion. Requires a prior recorded review and the verbatim user instruction; the bridge records the observed caller attribution for audit. No printing, sending, automatic retry or credentials in arguments.':'One serialized native read batch; releases the account lock after completion. No saving, printing, sending, automatic retry or credentials in arguments.')}});
  }
 }
 // Preserve the native public route regardless of endpoint iteration order.
 // A saved snapshot remains explicitly callable under a source-qualified alias.
 const nativeNames=new Set(registry.filter(r=>r.endpoint!=='saved').map(r=>r.tool.name));
 for(const entry of registry)if(entry.endpoint==='saved'&&nativeNames.has(entry.tool.name)){
  entry.tool={...entry.tool,name:'saved_'+entry.tool.name,description:'Saved-source alias. '+entry.tool.description};
 }
 // The consolidated tools (src/consolidated-tools.ts): each composition routes to the
 // endpoint tools above, which stay registered as its hidden routes. A composition is
 // written when its endpoint exists and one of its routes is served (academy_dailyrecord_get
 // always, as before); one whose name an endpoint tool has takes that entry's place.
 for(const entry of compositionEntries()){
  const tool=consolidatedTool(entry.tool.name)!;
  const served=Object.values(tool.routes).some(route=>route.bridge==='identity'||registry.some(r=>r.upstreamName===route.upstream&&route.endpoints.includes(r.endpoint)));
  if(entry.tool.name!=='academy_dailyrecord_get'&&!(Object.hasOwn(endpoints,entry.endpoint)&&served))continue;
  const at=registry.findIndex(r=>r.tool.name===entry.tool.name);
  if(at<0)registry.push(entry);else registry[at]=entry;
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
 if(!release){if(sawRelease)throw Error('release_pointer_missing');return {registry,endpoints,generation:null,identity:{graphQualification:'legacy_graph_incomplete',surfaceSha256:null},endpointIdentities:{} as Record<string,unknown>,surface:undefined as ToolSurface|undefined};}
 sawRelease=true;
 if(release.identity.bridgeSha256!==null&&release.identity.bridgeSha256!==loadedBridgeSha256)throw Error('release_bridge_identity_mismatch');
 return {registry:release.registry,endpoints:release.endpoints,paperScopes:release.paperScopes,generation:release.generation,identity:release.identity,endpointIdentities:release.endpointIdentities,surface:release.surface};
}
class CompositeSourceUnavailable extends Error {
 constructor(readonly source:'metadata'|'paper',readonly sourceRequests:number|null,readonly failure:{category:ReadFailureCategory;code:string;evidenceLocator:string;automaticRetryAllowed:false}){super(failure.code);}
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

const handles=new Map<string,{original:string;intake:any;scope:DailyRecordScope;request:string;at:number;releaseIdentity:string}>();
const signature=(x:any)=>JSON.stringify({fields:x.fields?.map((f:any)=>({field:f.field,before:f.before?.state==='known'?{state:'known',value:f.before.value}:{state:'unknown',reasonCode:f.before?.reasonCode},target:f.target})),revision:x.source?.sourceRevision,wire:x.source?.wireDigest});
/** The input schemas of the routes the bridge serves itself, or whose registry name a composition holds. */
const bridgeRouteSchemas={record:z.toJSONSchema(dailyRecordGetSchema,{io:'input'}),headers:z.toJSONSchema(dailyTestHeaderRouteSchema,{io:'input'}),
 prestudy:z.toJSONSchema(prestudyGetSchema,{io:'input'})};
/** The registry entry of one step of a consolidated call and the schema its arguments must meet. */
function routeOf(registry:any[],composition:any,step:PlannedStep):{entry:any;schema:unknown;rename:Record<string,string>}{
 const rename=Object.fromEntries(Object.entries(consolidatedTool(composition.tool.name)!.routes[step.route]!.rename??{}).map(([k,v])=>[v,k]));
 if(step.bridge==='dailyrecord_record')return {entry:composition,schema:bridgeRouteSchemas.record,rename};
 if(step.bridge==='dailytest_headers')return {entry:{...composition,headersComposite:true},schema:bridgeRouteSchemas.headers,rename};
 const candidates=registry.filter(r=>r.upstreamName===step.upstream&&!isCompositionEntry(r)&&!r.tool.name.startsWith('saved_'));
 const hidden=step.endpoints.map(e=>candidates.find(r=>r.endpoint===e)).find(Boolean);
 if(hidden)return {entry:hidden,schema:hidden.tool.inputSchema,rename};
 // academy_prestudy_get: the composition holds the registry name of the endpoint tool it routes to.
 if(composition.upstreamName===step.upstream)return {entry:{endpoint:composition.endpoint,upstreamName:step.upstream,tool:{name:step.upstream}},schema:bridgeRouteSchemas.prestudy,rename};
 throw Error('consolidated_route_not_configured');
}
/** Validate one step's arguments with its route's schema; issues name the caller's arguments. */
function checkStep(route:{schema:unknown;rename:Record<string,string>},args:Record<string,unknown>){
 const validation=inputValidator.getValidator(route.schema as any)(args);
 if(validation.valid)return;
 const back=(name:string)=>route.rename[name]??name;
 throw new ToolInputInvalidError(sanitizeAjvInputIssues(route.schema,validation.errorMessage).map(issue=>({...issue,
  path:issue.path.map((p,i)=>i===0&&typeof p==='string'?back(p):p),...(issue.missingKey?{missingKey:back(issue.missingKey)}:{})})));
}
function identityData(active:Awaited<ReturnType<typeof activeRelease>>){
 return {...active.identity,processStartedAt,loadedBridgeSha256,qualification:'release_artifacts_only_live_source_and_existing_clients_unverified'};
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
  const scopes='paperScopes' in active?active.paperScopes:undefined;
  // A consolidated tool: its selector picks the routes; each route's arguments meet that
  // route's own schema before any upstream request (specs/academy-mcp/tool-surface.md R5).
  let plan:Plan|null=null,routes:{entry:any;schema:unknown;rename:Record<string,string>}[]=[];
  if(isCompositionEntry(registered)){
   try{plan=planConsolidatedCall(registered.tool.name,args);}
   catch(error){if(error instanceof ConsolidatedInputInvalid)throw new ToolInputInvalidError(error.issues);throw error;}
   if(plan.steps[0]!.bridge==='identity')return identityAnswer();
   routes=plan.steps.map(step=>routeOf(active.registry,registered,step));
   plan.steps.forEach((step,i)=>checkStep(routes[i]!,plan!.mode==='resolve_inventory'&&step.route==='inventory'?{...step.args,studentId:'1'}:step.args));
  }
  const runSteps=async(items:{entry:any;args:Record<string,unknown>}[])=>{
   const out:Record<string,unknown>[]=[];
   for(let i=0;i<items.length;){
    const group=items.slice(i).filter((item,k)=>items.slice(i,i+k+1).every(x=>x.entry.endpoint===items[i]!.entry.endpoint));
    endpoint=group[0]!.entry.endpoint;
    await upstream(group[0]!.entry.endpoint,async client=>{
     const expectedIdentity=active.endpointIdentities[group[0]!.entry.endpoint];
     if(expectedIdentity){const handshake=await client.callTool({name:'academy_endpoint_identity',arguments:{}});
      if(handshake.isError||JSON.stringify(handshake.structuredContent)!==JSON.stringify(expectedIdentity))throw Error('release_endpoint_identity_mismatch');}
     for(const item of group){
      const response=await client.callTool({name:item.entry.upstreamName,arguments:withAttribution(item.entry.upstreamName,item.args)});
      if(response.isError||!response.structuredContent)throw new UpstreamToolFailure(response);
      out.push(response.structuredContent as Record<string,unknown>);
     }
    },active.endpoints,active.registry);
    i+=group.length;
   }
   return out;
  };
  const answer=(data:Record<string,unknown>)=>({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data});
  if(plan&&plan.mode!=='single'){
   // Several routes in one call: each endpoint is opened once, in order; the call answers once.
   const steps=plan.steps;
   const entry={endpoint:registered.endpoint,upstreamName:registered.upstreamName};
   upstreamName=registered.upstreamName;phase='upstream';
   let data:Record<string,unknown>;
   if(plan.mode==='resolve_inventory'){
    const [resolved]=await runSteps([{entry:routes[0]!.entry,args:steps[0]!.args}]);
    if(resolved!.status!=='resolved'||typeof resolved!.studentKey!=='string')data=resolved!;
    else{
     const inventoryArgs={...steps[1]!.args,studentId:resolved!.studentKey};
     const [inventory]=await runSteps([{entry:selectPaperRoute(scopes,active.registry,routes[1]!.entry,inventoryArgs),args:inventoryArgs}]);
     data={...inventory!,studentResolution:{studentId:resolved!.studentKey,displayName:resolved!.displayName,
      ...(resolved!.fixedSourceFilter?{fixedSourceFilter:resolved!.fixedSourceFilter}:{})}};
    }
   }else{
    const results=await runSteps(steps.map((step,i)=>({entry:routes[i]!.entry,args:step.args})));
    if(plan.mode==='nested')data={include:steps.map(s=>s.route),...Object.fromEntries(steps.map((s,i)=>[s.route,results[i]]))};
    else{
     data=projectPrestudy(results[0]!,plan.prestudyView!);
     if(steps[1])data={...data,report:results[1]};
    }
   }
   return await finish(answer(data),entry);
  }
  if(plan){
   args=plan.steps[0]!.args;
   routes[0]!.entry=selectPaperRoute(scopes,active.registry,routes[0]!.entry,args);
  }
  const entry=plan?routes[0]!.entry:selectPaperRoute(scopes,active.registry,registered,args);
  endpoint=entry.endpoint;upstreamName=entry.upstreamName;phase='upstream';
  const single:any=entry.headersComposite?await (async()=>{
   const metadataEntry=active.registry.find((r:any)=>r.tool.name==='academy_student_metadata_get'&&r.endpoint==='dailyrecord');
   const paperEntry=active.registry.find((r:any)=>r.upstreamName==='academy_paper_headers'&&r.endpoint==='paper1')
    ??active.registry.find((r:any)=>r.upstreamName==='academy_paper_headers'&&r.endpoint==='paper2');
   if(!metadataEntry||!paperEntry)throw Error('dailytest_header_upstream_not_configured');
   const invoke=async(target:any,input:unknown,source:'metadata'|'paper')=>upstream(target.endpoint,async client=>{
    const expectedIdentity=active.endpointIdentities[target.endpoint];
    if(expectedIdentity){const handshake=await client.callTool({name:'academy_endpoint_identity',arguments:{}});
     if(handshake.isError||JSON.stringify(handshake.structuredContent)!==JSON.stringify(expectedIdentity))throw Error('release_endpoint_identity_mismatch');}
    const response=await client.callTool({name:target.upstreamName,arguments:input as Record<string,unknown>});
    const data=response.structuredContent as Record<string,unknown>|undefined;
    if((source==='paper'&&data?.status==='blocked')||(source==='metadata'&&data?.status==='unavailable')){
     const effects=data.effects as Record<string,unknown>|undefined;
     const metrics=data.metrics as Record<string,unknown>|undefined;
     const count=data.sourceRequests??effects?.sourceRequests??metrics?.sourceRequests;
     const reason=source==='paper'?data.code:data.reasonCode;
     const failure=source==='paper'?
      reason==='source_failure_latched_no_retry'?{category:'upstream_unavailable' as const,code:reason,evidenceLocator:'academy-mcp:paper-source-latch',automaticRetryAllowed:false as const}:
      {category:'upstream_unavailable' as const,code:'source_headers_read_failed',evidenceLocator:'academy-mcp:paper-source-read',automaticRetryAllowed:false as const}:
      publicReadFailure(Error(typeof reason==='string'?reason:''),'student_metadata_unqualified_no_automatic_retry');
     throw new CompositeSourceUnavailable(source,typeof count==='number'&&Number.isSafeInteger(count)&&count>=0&&count<=100000?count:null,failure);
    }
    if(response.isError||!data)throw new UpstreamToolFailure(response);
    return data;
   },active.endpoints,active.registry);
   // Close the metadata upstream before opening the independently admitted
   // paper reader: both may serialize on the same native account lock.
   const data=await readDailyTestHeaders(args,{metadata:input=>invoke(metadataEntry,input,'metadata'),headers:input=>{
    const selected=selectPaperRoute('paperScopes' in active?active.paperScopes:undefined,active.registry,paperEntry,input);
    return invoke(selected,input,'paper');
   }});
   return answer(data);
  })():await upstream(entry.endpoint,async client=>{
   const expectedIdentity=active.endpointIdentities[entry.endpoint];
   if(expectedIdentity){
    const handshake=await client.callTool({name:'academy_endpoint_identity',arguments:{}});
    if(handshake.isError||JSON.stringify(handshake.structuredContent)!==JSON.stringify(expectedIdentity))throw Error('release_endpoint_identity_mismatch');
   }
   if(entry.upstreamName==='academy_dailyrecord_get'){
    const invoke=async(name:string,input:unknown)=>{
     const response=await client.callTool({name,arguments:withAttribution(name,input as Record<string,unknown>)});
     if(response.isError||!response.structuredContent)throw new UpstreamToolFailure(response);
     const data=response.structuredContent as Record<string,unknown>;
     const nativeAudit=response._meta?.['academy/audit'] as {occurrence?:unknown;failure?:unknown}|undefined;
     const upstreamOccurrence=nativeAudit?.occurrence;
     const safeOccurrence=typeof upstreamOccurrence==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(upstreamOccurrence)?upstreamOccurrence:null;
     steps.push({tool:name,status:data.status??null,sourceAvailability:data.sourceAvailability??null,...(safeOccurrence?{upstreamOccurrence:safeOccurrence}:{})});
     return {...data,...(data.status==='unavailable'&&!data.failure&&nativeAudit?.failure?{failure:publicFailureFromData(nativeAudit.failure)}:{}),
      ...(safeOccurrence?{upstreamOccurrence:safeOccurrence}:{})};
    };
    const data=await readDailyRecordByName(args,{resolveStudent:input=>invoke('academy_student_resolve',input),intake:input=>invoke('academy_dailyrecord_intake',input)});
    return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
   }
   if(entry.upstreamName==='academy_dailyrecord_save'||entry.upstreamName==='academy_dailyrecord_review'){
    const legacyTicket=typeof args.observationHandle==='string'&&args.observationHandle.startsWith(bridgeTicketPrefix);
    if(legacyTicket){
     // Legacy upstreams keep process-local handles: exchange the bridge
     // ticket for a fresh upstream handle after an exact before-state
     // match. The caller's own reviewDigest is forwarded unchanged and the
     // upstream compares it with its recomputed review; the bridge never
     // substitutes a digest the caller did not review.
     const ticket=handles.get(args.observationHandle as string);
     const scope=dailyRecordScopeSchema.parse((args.context as any)?.scope);
     if(!ticket||ticket.releaseIdentity!==sha(active.identity)||Date.now()-ticket.at<0||Date.now()-ticket.at>300000||JSON.stringify(ticket.scope)!==JSON.stringify(scope)||ticket.request!==(args.context as any).currentRequestRef)throw Error('observation_ticket_expired_or_foreign');
     const fresh:any=await client.callTool({name:'academy_dailyrecord_intake',arguments:withAttribution('academy_dailyrecord_intake',{context:args.context})});
     if(fresh.isError||!fresh.structuredContent||signature(fresh.structuredContent)!==signature(ticket.intake))throw Error('fresh_before_state_changed_reconcile');
     args.observationHandle=fresh.structuredContent.observationHandle;
    }
    const forwarded=withAttribution(entry.upstreamName,args);
    // Mark a possible effect only once the save request is about to leave the bridge.
    if(entry.upstreamName==='academy_dailyrecord_save')saveIssued=true;
    return client.callTool({name:entry.upstreamName,arguments:forwarded});
   }
   if(entry.upstreamName==='academy_cism_weekly_save'||entry.upstreamName==='academy_clinic_paper_save'||entry.upstreamName==='academy_exam_paper_save')saveIssued=true;
   return client.callTool({name:entry.upstreamName,arguments:withAttribution(entry.upstreamName,args)});
  },active.endpoints,active.registry);
  const result=plan?.prestudyView&&!single.isError&&single.structuredContent?answer(projectPrestudy(single.structuredContent,plan.prestudyView)):single;
  return await finish(result,entry);
  async function finish(result:any,entry:any){
  if(result.isError)throw new UpstreamToolFailure(result);
  phase='release_readback';
  const after=await activeRelease();
  if(sha(after.identity)!==sha(active.identity))throw Error('release_pointer_changed');
  // Owner-durable handles are already portable across processes; only process-local ones are ticketed.
  if(entry.upstreamName==='academy_dailyrecord_intake'&&result.structuredContent?.observationHandle&&result.structuredContent.observationPersistence!=='owner_durable'){
   // Intake takes its context members flat or inside context; the ticket binds the lifted ones.
   const data=result.structuredContent,original=data.observationHandle,ticket='muse-academy-observation:'+randomUUID(),asked=liftIntakeContext(args as any).context;
   handles.set(ticket,{original,intake:structuredClone(data),scope:dailyRecordScopeSchema.parse(asked.scope),request:asked.currentRequestRef as string,at:Date.now(),releaseIdentity:sha(active.identity)});
   if(handles.size>64)handles.delete(handles.keys().next().value!);
   data.observationHandle=ticket;result.content=[{type:'text',text:JSON.stringify(data)}];
  }
  const resultFailure=result.structuredContent?.failure??result._meta?.['academy/audit']?.failure;
  writeFileSync(log+'/'+occurrence+'-result.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,generation:active.generation,pointerSha256:'pointerSha256' in active.identity?active.identity.pointerSha256:null,elapsedMs:Date.now()-startedAt,upstreamOccurrence:(entry.upstreamName==='academy_dailyrecord_get'?result.structuredContent?.upstreamOccurrence:undefined)??result._meta?.['academy/audit']?.occurrence??null,completedAt:new Date().toISOString(),tool:receiptTool,isError:!!result.isError,status:result.structuredContent?.status??null,sourceAvailability:result.structuredContent?.sourceAvailability??null,steps,failure:resultFailure?publicFailureFromData(resultFailure):null,resultSha256:sha(result),academyWrites:['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save'].includes(entry.upstreamName)?(typeof result.structuredContent?.academyWrites==='number'?result.structuredContent.academyWrites:null):0,parentSends:0,automaticRetryAllowed:false})+'\n',{mode:0o600,flag:'wx'});
  return withToolMeta(result,{'academy/bridgeAudit':{occurrence,endpoint,upstreamName,generation:active.generation,elapsedMs:Date.now()-startedAt}});
  }
 }catch(error){
  const failure=error instanceof CompositeSourceUnavailable||error instanceof UpstreamToolFailure?error.failure:publicReadFailure(error,'upstream_failure_reconcile_dispatch'),code=failure.code;
  // Before a durable dispatch receipt, no upstream operation has started and
  // the release base may not be a qualified or accessible receipt target.
  // Once the upstream save was invoked, neither a transport failure nor a
  // failed receipt proves whether the source write took effect.
  const effect=saveIssued?{academyWrites:null,effectStatus:'unknown'}:{academyWrites:0};
  if(dispatchIssued){
   try{writeFileSync(log+'/'+occurrence+'-failure.json',JSON.stringify({occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,upstreamOccurrence:error instanceof UpstreamToolFailure?error.upstreamOccurrence:null,code,failure,observedAt:new Date().toISOString(),tool:receiptTool,automaticRetryAllowed:false,...effect,parentSends:0})+'\n',{mode:0o600,flag:'wx'});}
   catch{throw Object.assign(Error('receipt_write_unavailable_reconcile'),{data:{occurrence,automaticRetryAllowed:false,...(saveIssued?{effectStatus:'unknown'}:{})}});}
  }
  const data={status:'blocked',code,failure,occurrence,phase,endpoint,upstreamName,elapsedMs:Date.now()-startedAt,...(error instanceof ToolInputInvalidError?{issues:error.issues}:{}),...(error instanceof UpstreamToolFailure?{upstreamOccurrence:error.upstreamOccurrence}:{}),...(error instanceof CompositeSourceUnavailable?{failedSource:error.source,reasonCode:error.failure.code,sourceRequests:error.sourceRequests}:{}),...(error instanceof EndpointInventoryMismatch?{inventory:{endpoint:error.endpoint,missingTools:error.missingTools}}:{}),...(error instanceof PaperScopeUnresolvedError?{paperScope:error.diagnostic,interviewRequired:true,interviewReason:'paper_scope_admission_missing'}:{}),...(resolvedDateOf(error)?{lessonDate:resolvedDateOf(error)}:{}),automaticRetryAllowed:false,...effect,parentSends:0};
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
