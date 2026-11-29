/** The caller of the read-only direct probe (specs/academy-mcp/direct-reads.md, Interface "Probe command"):
 *   bun <base>/releases/<active generation>/direct-probe.mjs --calls <file> --report <dir>
 * Installed by install/endpoint_install.py --endpoint direct_probe (R16), never run from a source checkout or a work
 * tree (R10). It checks that the active release carries the `direct_probe` endpoint and its pin (R10), checks the
 * lesson window (R15), then spawns that endpoint's command of the release's pinned endpoints.json locally, with its
 * argv and no shell, in its own process group, passes the call list on standard input, and writes the report lines the
 * endpoint returns to `<dir>/probe-<UTC time>.jsonl` (mode 0600). Exit 75 of the command alone is the account lock
 * still held after its wait (R8). It prints the report's file name and the run's code, never a value (R6); it opens no
 * credential and passes none (R12).
 * ACADEMY_DIRECT_PROBE_EXTRA_EDU_LESSONS=<dir> adds an edu-lessons tree whose day file the window rule also reads (a
 * test's scratch tree); the real tree is always read, so the variable can only add a refusal. */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync,existsSync,fsyncSync,lstatSync,openSync,readFileSync,realpathSync,writeSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {loadRuntimeRelease} from '../src/runtime-release.ts';
import {lessonWindowRefuses,realEduLessons} from '../src/eval-record.ts';
import {REPORT_LINE_MEMBERS,ROSTER_SHAPE_MEMBERS,RUN_LINE_MEMBERS,FIELD_NAME,type RunLine} from '../src/direct-reads.ts';

class Refusal extends Error {constructor(readonly code:string,readonly exit=1){super(code);}}
const refuse=(code:string,exit=1):never=>{throw new Refusal(code,exit);};
const BUNDLE_SUFFIX='/direct_probe-server.mjs';
const ENV_KEYS=['HOME','LOGNAME','PATH','SHELL','TERM','USER'];

function options(argv:readonly string[]){
 if(argv.length!==4)refuse('usage: direct-probe.mjs --calls <file> --report <dir>',2);
 const o:Record<string,string>={};
 for(let i=0;i<4;i+=2){
  const key=argv[i]!,value=argv[i+1]!;
  if((key!=='--calls'&&key!=='--report')||key in o||!value)refuse('usage: direct-probe.mjs --calls <file> --report <dir>',2);
  o[key]=value;
 }
 return {calls:o['--calls']!,report:o['--report']!};
}
function insideWorkTree(path:string):boolean{
 let current=path;
 for(;;){
  if(existsSync(join(current,'.git')))return true;
  const parent=dirname(current);if(parent===current)return false;current=parent;
 }
}
/** R10: the installed caller, its release, and the probe endpoint with its pin. */
async function installedProbe(){
 let self:string;
 try{self=realpathSync(process.argv[1]!);}catch{return refuse('direct_probe_not_installed');}
 const generation=basename(dirname(self)),releases=dirname(dirname(self)),base=dirname(releases);
 if(basename(self)!=='direct-probe.mjs'||basename(releases)!=='releases'||insideWorkTree(dirname(self)))refuse('direct_probe_not_installed');
 let release:Awaited<ReturnType<typeof loadRuntimeRelease>>;
 try{release=await loadRuntimeRelease(base);}
 catch(error){return refuse(error instanceof Error&&/^[a-z][a-z0-9_]{0,63}$/.test(error.message)?error.message:'direct_probe_not_installed');}
 if(!release||release.generation!==generation)refuse('direct_probe_not_installed');
 const spec=(release!.endpoints as Record<string,{command?:unknown;args?:unknown;env?:unknown;cwd?:unknown}>).direct_probe;
 if(!spec||typeof spec!=='object')refuse('direct_probe_not_installed');
 const {command,args}=spec!;
 if(typeof command!=='string'||!Array.isArray(args)||!args.every(a=>typeof a==='string'))refuse('release_endpoint_identity_mismatch');
 // R8: the account lock prefix `flock --wait 45 --conflict-exit-code 75 <account lock>`.
 if(basename(command as string)!=='flock'||JSON.stringify((args as string[]).slice(0,4))!==JSON.stringify(['--wait','45','--conflict-exit-code','75'])||!(args as string[])[4]?.startsWith('/'))
  refuse('release_endpoint_identity_mismatch');
 // R16: under academy.mcp-release/1 the endpoint's identity is the `pins` entry of its spec.
 const json=(args as string[]).filter(a=>a.startsWith('{'));
 let inner:{argv?:unknown;pins?:unknown}={};
 try{if(json.length!==1)throw Error();inner=JSON.parse(json[0]!);}catch{refuse('release_endpoint_identity_mismatch');}
 const argv=Array.isArray(inner.argv)?inner.argv.filter((a):a is string=>typeof a==='string'&&a.endsWith(BUNDLE_SUFFIX)):[];
 const pins=inner.pins&&typeof inner.pins==='object'?inner.pins as Record<string,unknown>:{};
 if(argv.length!==1||typeof pins[argv[0]!]!=='string')refuse('release_endpoint_identity_mismatch');
 let digest='';
 try{digest=createHash('sha256').update(readFileSync(argv[0]!)).digest('hex');}catch{}
 if(digest!==pins[argv[0]!])refuse('release_endpoint_identity_mismatch');
 const env:Record<string,string>={};
 for(const key of ENV_KEYS)if(process.env[key]!==undefined)env[key]=process.env[key]!;
 if(spec!.env&&typeof spec!.env==='object')for(const [k,v] of Object.entries(spec!.env as Record<string,unknown>))if(typeof v==='string')env[k]=v;
 return {generation,command:command as string,args:args as string[],env,cwd:typeof spec!.cwd==='string'?spec!.cwd:undefined};
}
function lessonWindow(){
 const roots=[realEduLessons,...(process.env.ACADEMY_DIRECT_PROBE_EXTRA_EDU_LESSONS?[process.env.ACADEMY_DIRECT_PROBE_EXTRA_EDU_LESSONS]:[])];
 if(lessonWindowRefuses(Date.now(),roots))refuse('lesson_window');
}
const groupAlive=(pgid:number)=>{try{process.kill(-pgid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
async function endGroup(pgid:number|undefined){
 if(pgid===undefined)return;
 for(const signal of ['SIGTERM','SIGKILL'] as const){
  if(!groupAlive(pgid))return;
  try{process.kill(-pgid,signal);}catch{}
  for(let i=0;i<100&&groupAlive(pgid);i++)await new Promise(r=>setTimeout(r,20));
 }
}
/** Spawns the endpoint command as src/upstream-process.ts launches an endpoint: argv, no shell, detached. */
function launch(probe:Awaited<ReturnType<typeof installedProbe>>,stdin:Buffer):Promise<{exitCode:number|null;stdout:string}>{
 return new Promise((resolve,reject)=>{
  const child=spawn(probe.command,probe.args,{env:probe.env,cwd:probe.cwd,stdio:['pipe','pipe','pipe'],shell:false,detached:true});
  const out:Buffer[]=[];let size=0;
  child.once('error',reject);
  child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<=4*1024*1024)out.push(chunk);});
  // The endpoint's standard error is not forwarded; reading it keeps a full pipe from blocking it.
  child.stderr.resume();
  child.stdin.on('error',()=>{});
  child.stdin.end(stdin);
  child.once('close',async code=>{await endGroup(child.pid);resolve({exitCode:code,stdout:Buffer.concat(out).toString('utf8')});});
 });
}
const exact=(value:unknown,members:readonly string[])=>value!==null&&typeof value==='object'&&!Array.isArray(value)
 &&JSON.stringify(Object.keys(value).sort())===JSON.stringify([...members].sort());
const count=(v:unknown)=>typeof v==='number'&&Number.isInteger(v)&&v>=0;
const mediaType=(v:unknown)=>typeof v==='string'&&/^([a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}|unparsed|)$/.test(v);
const time=(v:unknown)=>v===null||(typeof v==='number'&&Number.isFinite(v)&&v>=0);
/** A report line of exactly the members of Interface "Report line", each a shape, never a value (R5, R6). */
function reportLineQualified(v:any){
 return exact(v,REPORT_LINE_MEMBERS)&&typeof v.call==='string'&&/^[A-Za-z0-9./]{1,200} [A-Za-z][A-Za-z0-9_]{0,63}$/.test(v.call)
  &&count(v.httpStatus)&&mediaType(v.contentType)
  &&typeof v.json==='boolean'&&Array.isArray(v.fields)&&v.fields.every((f:any)=>exact(f,['name','type'])&&typeof f.name==='string'&&FIELD_NAME.test(f.name)
   &&['string','number','boolean','null','array','object'].includes(f.type))
  &&count(v.opaqueFieldCount)&&count(v.rowCount)&&count(v.outOfScopeRows)&&count(v.bytes)&&time(v.wallMs)&&v.wallMs!==null;
}
/** The run line's `rosterShape` (Interface "Run line"): null, or the shape of a refused roster answer, each member name
 * checked against FIELD_NAME (R6). */
function rosterShapeQualified(v:any){
 return v===null||(exact(v,ROSTER_SHAPE_MEMBERS)&&mediaType(v.contentType)&&typeof v.json==='boolean'&&Array.isArray(v.memberNames)
  &&v.memberNames.every((n:unknown)=>typeof n==='string'&&FIELD_NAME.test(n))&&count(v.opaqueFieldCount)&&count(v.bytes));
}
function runLineQualified(v:any){
 return exact(v,RUN_LINE_MEMBERS)&&v.run===true&&typeof v.startedAt==='string'&&!Number.isNaN(Date.parse(v.startedAt))
  &&time(v.loginMs)&&time(v.rosterMs)&&(v.rosterRows===null||count(v.rosterRows))&&rosterShapeQualified(v.rosterShape)&&count(v.calls)&&(v.requests===null||count(v.requests))&&typeof v.code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(v.code);
}
/** The report lines of the endpoint's output, then the run line, with the active generation filled. */
function reportOf(stdout:string,exitCode:number|null,generation:string,startedAt:string):{lines:unknown[];run:RunLine}{
 const fallback=(code:string,requests:number|null):RunLine=>({run:true,generation,startedAt,loginMs:null,rosterMs:null,rosterRows:null,rosterShape:null,calls:0,requests,code});
 // R8: only exit 75 is busy; the endpoint never started, and no request was sent.
 if(exitCode===75)return {lines:[],run:fallback('owner_account_busy',0)};
 const lines:unknown[]=[];
 for(const text of stdout.split('\n').filter(Boolean)){
  let value:any;try{value=JSON.parse(text);}catch{break;}
  if(reportLineQualified(value)){lines.push(value);continue;}
  if(runLineQualified(value)&&value.calls===lines.length)return {lines,run:{...value,generation}};
  break;
 }
 return {lines,run:{...fallback('direct_probe_endpoint_failed',null),calls:lines.length}};
}
function writeReport(dir:string,lines:readonly unknown[]):string{
 let st;try{st=lstatSync(dir);}catch{return refuse('direct_report_dir_refused');}
 if(!st.isDirectory())refuse('direct_report_dir_refused');
 const stamp='probe-'+new Date().toISOString().replace(/[-:]/g,'');
 // A new file: a name taken already (a second run in the same millisecond) gets a suffix.
 let name=stamp+'.jsonl';
 for(let i=2;existsSync(join(dir,name));i++)name=stamp+'-'+i+'.jsonl';
 const fd=openSync(join(dir,name),'wx',0o600);
 try{writeSync(fd,lines.map(line=>JSON.stringify(line)+'\n').join(''));fsyncSync(fd);}finally{closeSync(fd);}
 return name;
}

async function main(){
 const o=options(process.argv.slice(2));
 const probe=await installedProbe();
 let calls:Buffer;
 try{calls=readFileSync(o.calls);}catch{return refuse('direct_call_list_invalid');}
 if(calls.length>1024*1024)refuse('direct_call_list_invalid');
 try{lstatSync(o.report).isDirectory()||refuse('direct_report_dir_refused');}catch(error){if(error instanceof Refusal)throw error;refuse('direct_report_dir_refused');}
 // R15: before the launch, on this side, where edu-lessons' days/ is.
 lessonWindow();
 const startedAt=new Date().toISOString();
 const ended=await launch(probe,calls);
 const {lines,run}=reportOf(ended.stdout,ended.exitCode,probe.generation,startedAt);
 const name=writeReport(o.report,[...lines,run]);
 process.stdout.write(JSON.stringify({report:name,code:run.code,calls:run.calls})+'\n');
 if(run.code!=='ok')refuse(run.code);
}

try{await main();}
catch(error){
 const refusal=error instanceof Refusal?error:new Refusal('direct_probe_failed');
 process.stderr.write(refusal.code+'\n');
 process.exitCode=refusal.exit;
}
