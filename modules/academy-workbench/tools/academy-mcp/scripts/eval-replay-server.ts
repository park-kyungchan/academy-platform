import {appendFileSync,closeSync,lstatSync,openSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {Server} from '@modelcontextprotocol/server';
import {installStdioDiagnostics,createAcademyStdioTransport} from '../src/stdio-diagnostics.ts';
import {loadPinnedSurface} from '../src/runtime-release.ts';
import {renderAdmittedDates,surfaceListing} from '../src/surface-listing.ts';
import {callKey,canonical,isPcWriteCall,readRecords,recordingRelease,type RecordFile} from '../src/eval-record.ts';

// The replay server of specs/academy-mcp/eval-replay.md (R14 to R19):
//   bun scripts/eval-replay-server.ts --record <dir> --install <dir> [--log <file>]
// A stdio MCP server that answers each call from the record directory, with the tools/list and the
// instructions of the release under test (the install's pointer and the surface it pins). It reads files
// only: it imports no LMS code, opens no socket and starts no process. A refusal to start is its code alone
// on standard error with exit code 1.

function refuseToStart(code:string):never{
 process.stderr.write(code+'\n');
 process.exit(1);
}
function options(argv:string[]){
 const given:Record<string,string>={};
 for(let i=0;i<argv.length;i+=2){
  const name=argv[i]!,value=argv[i+1];
  if(!['--record','--install','--log'].includes(name)||value===undefined||Object.hasOwn(given,name)||!isAbsolute(value)||resolve(value)!==value)
   refuseToStart('eval_usage_invalid');
  given[name]=value;
 }
 if(!given['--record']||!given['--install'])refuseToStart('eval_usage_invalid');
 return {record:given['--record']!,install:given['--install']!,log:given['--log']};
}
const {record,install,log}=options(process.argv.slice(2));

// R16 before anything else: a void recording is never replayed.
try{lstatSync(join(record,'VOID.json'));refuseToStart('replay_recording_void');}
catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')refuseToStart('replay_recording_void');}
let release:Awaited<ReturnType<typeof loadPinnedSurface>>;
try{release=await loadPinnedSurface(install);}catch{refuseToStart('replay_release_unreadable');}
// R15: the release under test is the one the recording was made with.
const recorded=recordingRelease(record);
if(!recorded||release.surface===undefined||release.surfaceSha256===null||recorded.generation!==release.generation||recorded.surfaceSha256!==release.surfaceSha256)
 refuseToStart('replay_release_mismatch');
let records:RecordFile[];
try{records=readRecords(record);}catch{refuseToStart('replay_record_invalid');}

/** R17: the records of one call key (src/eval-record.ts callKey), in sequence order, and how many were used. */
const byCall=new Map<string,{records:RecordFile[];used:number}>();
for(const entry of records){
 const key=callKey(entry.tool,entry.arguments);
 const found=byCall.get(key)??{records:[],used:0};found.records.push(entry);byCall.set(key,found);
}
const tools=surfaceListing(release.surface!,release.registry);
const instructions=release.instructions===undefined?undefined:renderAdmittedDates(release.instructions);

// The tool log: created 0600 when absent, appended to otherwise; a log that cannot be opened refuses the start.
if(log!==undefined){try{closeSync(openSync(log,'a',0o600));}catch{refuseToStart('eval_usage_invalid');}}
/** Interface "Replay answers": a refusal is a tool error whose text is `{"code":"<code>"}`. */
const refusal=(code:string)=>({isError:true,content:[{type:'text' as const,text:JSON.stringify({code})}]});
const schemas=new Map<string,any>(tools.map((t:any)=>[t.name,t.inputSchema]));
const typeHolds=(type:unknown,value:unknown)=>type===undefined||(type==='array'?Array.isArray(value):type==='object'?!!value&&typeof value==='object'&&!Array.isArray(value)
 :type==='integer'?Number.isInteger(value):type==='null'?value===null:typeof value===type);
/** R27: the members of `args` that the tool's pinned input schema (type, enum, required) does not accept; none for an unknown tool. */
function schemaFaults(name:string,args:unknown):string[]{
 const schema=schemas.get(name);
 if(!schema)return [];
 if(!args||typeof args!=='object'||Array.isArray(args))return ['arguments'];
 const given=args as Record<string,unknown>,properties=(schema.properties??{}) as Record<string,any>,faults:string[]=[];
 for(const key of schema.required??[])if(given[key]===undefined)faults.push(key);
 for(const [key,value] of Object.entries(given)){
  const rule=properties[key];
  if(value===undefined||!rule)continue;
  const types=Array.isArray(rule.type)?rule.type:[rule.type];
  if(!types.some((type:unknown)=>typeHolds(type,value))||(Array.isArray(rule.enum)&&!rule.enum.some((e:unknown)=>JSON.stringify(e)===JSON.stringify(value))))faults.push(key);
 }
 return faults;
}
const invalidInput=(fields:string[])=>{
 const data={code:'invalid_input',causeClass:'invalid_input',fields};
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(data)}]};
};
const sleep=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms));

async function answer(name:string,args:unknown,arrivedAt:number):Promise<{answer:any;answered:string}>{
 // R18: reviews, saves and the PC PDF tools are never recorded and never answered.
 if(/_review$/.test(name))return {answer:refusal('replay_review_not_recorded'),answered:'replay_review_not_recorded'};
 if(/_save$/.test(name)||isPcWriteCall(name,args))return {answer:refusal('replay_write_refused'),answered:'replay_write_refused'};
 // R27: arguments the pinned input schema of the tool does not accept answer `invalid_input`, as the live surface does.
 const fields=schemaFaults(name,args);
 if(fields.length>0)return {answer:invalidInput(fields),answered:'invalid_input'};
 const found=byCall.get(callKey(name,args));
 if(!found)return {answer:refusal('replay_miss'),answered:'replay_miss'};
 // In sequence order; once all were used, the last one again.
 const chosen=found.records[Math.min(found.used,found.records.length-1)]!;found.used++;
 // The full durationMs: a timer may fire up to 1 ms early, so sleep again until the clock is past it.
 for(let wait=arrivedAt+chosen.durationMs-Date.now();wait>=0;wait=arrivedAt+chosen.durationMs-Date.now())await sleep(wait+1);
 return {answer:chosen.answer,answered:'recorded'};
}

const server=new Server({name:'muse-academy-runtime',version:'1.0.0'},{capabilities:{tools:{}},...(instructions!==undefined?{instructions}:{})});
server.setRequestHandler('tools/list',async()=>({tools}));
server.setRequestHandler('tools/call',async req=>{
 const arrivedAt=Date.now(),name=req.params.name,args=req.params.arguments??{};
 const {answer:result,answered}=await answer(name,args,arrivedAt);
 const durationMs=Math.max(0,Date.now()-arrivedAt),answerBytes=Buffer.byteLength(JSON.stringify(result),'utf8');
 if(log!==undefined)appendFileSync(log,JSON.stringify({tool:name,arguments:canonical(args),answered,durationMs,answerBytes})+'\n',{mode:0o600});
 return result;
});
installStdioDiagnostics(server);
await server.connect(createAcademyStdioTransport());
