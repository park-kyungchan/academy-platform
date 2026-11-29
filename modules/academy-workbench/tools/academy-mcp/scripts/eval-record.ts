import {copyFileSync,constants as fsConstants,existsSync,lstatSync,mkdirSync,chmodSync,readdirSync,readFileSync,readlinkSync,realpathSync,symlinkSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {canonical,lessonWindowRefuses,realEduLessons,recordable,recordDirQualified,writeAtNextSequence,writeExclusive} from '../src/eval-record.ts';

// The recording driver of specs/academy-mcp/eval-replay.md (R8 to R12, the driver's half of R26):
//   bun scripts/eval-record.ts --tasks <dir> --record <dir> --install <dir> --memory-store <dir> --edu-lessons <dir> [--edu-config <file>]
// It launches the bridge of the install (<install>/launcher.mjs) with ACADEMY_MCP_RECORD_DIR=<record dir>, which
// writes one record file per call, and sends the reads the task files declare, one at a time, with no model. It runs
// each declared `edu lesson day` or `edu lesson record` argv whose date edu's read store holds and keeps its output
// in edu/<sequence>.json. It copies --memory-store and --edu-lessons into the record directory first. A refusal is
// its code alone on standard error with exit code 1; a void recording also writes VOID.json (R10).

class Refusal extends Error {constructor(readonly code:string){super(code);}}
const refuse=(code:string):never=>{throw new Refusal(code);};
const plainObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

type Options={tasks:string;record:string;install:string;memoryStore:string;eduLessons:string;eduConfig:string};
function options(argv:string[]):Options{
 const names:Record<string,keyof Options>={'--tasks':'tasks','--record':'record','--install':'install','--memory-store':'memoryStore',
  '--edu-lessons':'eduLessons','--edu-config':'eduConfig'};
 const given:Partial<Options>={};
 for(let i=0;i<argv.length;i+=2){
  const key=names[argv[i]!],value=argv[i+1];
  if(!key||value===undefined||given[key]!==undefined||!isAbsolute(value)||resolve(value)!==value)refuse('eval_usage_invalid');
  given[key!]=value;
 }
 // No default reads the real memory store or the real edu-lessons tree: both are given.
 if(!given.tasks||!given.record||!given.install||!given.memoryStore||!given.eduLessons)refuse('eval_usage_invalid');
 return {eduConfig:'/etc/education-platform/lesson.json',...given} as Options;
}

/** R26: a directory inside a Git work tree (a `.git` entry in it or above it, or Git's own answer) is refused. */
function insideWorkTree(path:string):boolean{
 let current:string;
 try{current=realpathSync(path);}catch{return true;}
 for(;;){
  if(existsSync(join(current,'.git')))return true;
  const parent=dirname(current);if(parent===current)break;current=parent;
 }
 const git=Bun.which('git');
 if(!git)return false;
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_')));
 const answer=Bun.spawnSync([git,'-C',path,'rev-parse','--is-inside-work-tree'],{env,stdout:'pipe',stderr:'ignore'});
 return answer.exitCode===0&&answer.stdout.toString().trim()==='true';
}

/** Interface "Task file"; the driver reads `reads` and `edu`, and checks every member. */
type Read={tool:string;arguments:Record<string,unknown>;expectedRefusal?:string};
type Task={id:string;reads:Read[];edu:string[][]};
function readTasks(dir:string):Task[]{
 const names=readdirSync(dir).filter(name=>name.endsWith('.json')&&name!=='suite.json').sort();
 return names.map(name=>{
  let task:any;
  try{task=JSON.parse(readFileSync(join(dir,name),'utf8'));}catch{refuse('eval_task_invalid');}
  const members=['id','pattern','turns','reads','edu','check'];
  if(!plainObject(task)||Object.keys(task).some(k=>!members.includes(k))||members.some(k=>!(k in task))||typeof task.id!=='string'||task.id+'.json'!==name
   ||typeof task.pattern!=='string'||!Array.isArray(task.turns)||!Array.isArray(task.reads)||!Array.isArray(task.edu)
   ||!Array.isArray(task.check)||task.check.length===0||task.check.some((w:unknown)=>typeof w!=='string'))refuse('eval_task_invalid');
  for(const read of task.reads){
   if(!plainObject(read)||Object.keys(read).some(k=>!['tool','arguments','expectedRefusal'].includes(k))||typeof read.tool!=='string'
    ||!plainObject(read.arguments)||(read.expectedRefusal!==undefined&&typeof read.expectedRefusal!=='string'))refuse('eval_task_invalid');
  }
  for(const argv of task.edu)if(!Array.isArray(argv)||argv.some((w:unknown)=>typeof w!=='string'))refuse('eval_task_invalid');
  return {id:task.id,reads:task.reads,edu:task.edu};
 });
}

/** R11: the words after `edu` of `lesson day <date>` or `lesson record <date> <student> [--exact]`, never `--refresh` or `--config`. Its date. */
function eduDate(argv:string[]):string{
 const [noun,verb,...rest]=argv;
 if(noun!=='lesson'||(verb!=='day'&&verb!=='record'))return refuse('eval_edu_argv_not_recordable');
 const flags=rest.filter(w=>w.startsWith('--')),words=rest.filter(w=>!w.startsWith('--'));
 const allowed=verb==='record'?['--exact']:[];
 if(flags.some(f=>!allowed.includes(f))||new Set(flags).size!==flags.length||words.length!==(verb==='day'?1:2)||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(words[0]!))
  refuse('eval_edu_argv_not_recordable');
 return words[0]!;
}
/** edu's read store: the `store` member of its configuration, nothing else of the file. */
function eduStore(configPath:string):string{
 let config:unknown;
 try{config=JSON.parse(readFileSync(configPath,'utf8'));}catch{return refuse('eval_edu_config_refused');}
 const store=plainObject(config)?config.store:undefined;
 if(typeof store!=='string'||!isAbsolute(store))refuse('eval_edu_config_refused');
 return store as string;
}
/** R11: an engine read of `lesson_day` of the date, through `ont` on PATH; true only for a qualified answer that holds it. */
function storeHolds(store:string,date:string):boolean{
 const ont=Bun.which('ont',{PATH:process.env.PATH??''});
 if(!ont)return false;
 const request={object_type:'lesson_day',where:{eq:['lesson_date',date]},limit:1};
 const answer=Bun.spawnSync([ont,'--store',store,'search'],{stdin:Buffer.from(JSON.stringify(request)+'\n'),stdout:'pipe',stderr:'ignore',env:process.env});
 if(answer.exitCode!==0)return false;
 let parsed:any;
 try{parsed=JSON.parse(answer.stdout.toString().trim());}catch{return false;}
 const objects=parsed?.result?.objects;
 return parsed?.result?.basis?.qualified===true&&Array.isArray(objects)&&objects.some((o:any)=>o?.head?.fields?.lesson_date?.value===date);
}

/** Interface "Record directory": a copy of a tree, every directory 0700 and every file 0600. A symbolic link is kept only
 * when it points inside the tree; `.git` is left out, so the copy is no Git work tree (R26). */
function copyTree(source:string,target:string){
 const root=realpathSync(source);
 if(!lstatSync(root).isDirectory())refuse('eval_copy_refused');
 const inside=(path:string)=>path===root||path.startsWith(root+sep);
 const walk=(from:string,to:string)=>{
  mkdirSync(to,{mode:0o700});chmodSync(to,0o700);
  for(const name of readdirSync(from).sort()){
   if(name==='.git')continue;
   const path=join(from,name),copy=join(to,name),status=lstatSync(path);
   if(status.isDirectory())walk(path,copy);
   else if(status.isFile()){copyFileSync(path,copy,fsConstants.COPYFILE_EXCL);chmodSync(copy,0o600);}
   else if(status.isSymbolicLink()){
    const target=resolve(dirname(path),readlinkSync(path));
    if(!inside(target))refuse('eval_copy_refused');
    symlinkSync(relative(dirname(path),target)||'.',copy);
   }else refuse('eval_copy_refused');
  }
 };
 walk(root,target);
}

/** The code of a refused answer: a tool error's `code`, from its structured content or its text. */
function refusalCode(answer:any):string|null{
 if(answer?.isError!==true)return null;
 const fromData=answer.structuredContent?.code;
 if(typeof fromData==='string')return fromData;
 try{const parsed=JSON.parse(answer.content?.[0]?.text??'');if(typeof parsed?.code==='string')return parsed.code;}catch{}
 return 'tool_error_without_code';
}

async function main(){
 const o=options(process.argv.slice(2));
 if(insideWorkTree(o.tasks)||insideWorkTree(o.record))refuse('eval_private_dir_refused');
 if(!recordDirQualified(o.record))refuse('replay_record_dir_refused');
 const tasks=readTasks(o.tasks);
 // Before any request: every declared read is recordable (R4) and every declared edu argv is one of the two forms (R11).
 for(const task of tasks){
  for(const read of task.reads)if(!recordable(read.tool,read.arguments))refuse('eval_tool_not_recordable');
  for(const argv of task.edu)eduDate(argv);
 }
 const eduRuns=tasks.some(task=>task.edu.length>0);
 const store=eduRuns?eduStore(o.eduConfig):'';
 for(const task of tasks)for(const argv of task.edu)if(!storeHolds(store,eduDate(argv)))refuse('replay_miss');
 // R12 (i) reads the day file in the copied tree's source and in the real edu-lessons tree.
 const roots=[o.eduLessons,realEduLessons];
 const window=()=>{if(lessonWindowRefuses(Date.now(),roots))refuse('lesson_window');};
 window();
 copyTree(o.memoryStore,join(o.record,'memory-store'));
 copyTree(o.eduLessons,join(o.record,'edu-lessons'));

 let sent=false,current:{task:string;tool:string}={task:'',tool:''};
 const transport=new StdioClientTransport({command:process.execPath,args:['--no-env-file',join(o.install,'launcher.mjs')],
  env:{...process.env,ACADEMY_MCP_INSTALL_DIR:o.install,ACADEMY_MCP_RECORD_DIR:o.record} as Record<string,string>,stderr:'inherit'});
 const client=new Client({name:'academy-eval-record',version:'1.0.0'});
 let reads=0,runs=0;
 try{
  await client.connect(transport);
  for(const task of tasks){
   for(const read of task.reads){
    current={task:task.id,tool:read.tool};
    window();
    sent=true;
    // R8: one call at a time, the next only after this answer.
    const answer=await client.callTool({name:read.tool,arguments:canonical(read.arguments) as Record<string,unknown>},{timeout:660000});
    reads++;
    const code=refusalCode(answer);
    // R10: busy, or a refusal the read did not declare, voids the recording.
    if(code==='owner_account_busy'||(code!==null&&code!==read.expectedRefusal))return void voidRecording(o.record,task.id,read.tool,code);
   }
   for(const argv of task.edu){
    current={task:task.id,tool:'edu'};
    window();
    const date=eduDate(argv);
    if(!storeHolds(store,date))refuse('replay_miss');
    const edu=Bun.which('edu',{PATH:process.env.PATH??''});
    if(!edu)refuse('eval_edu_unavailable');
    sent=true;
    const run=Bun.spawnSync([edu!,'--config',o.eduConfig,...argv],{stdin:'ignore',stdout:'pipe',stderr:'ignore',env:process.env});
    const stdout=run.stdout.toString('utf8'),exitCode=run.exitCode??-1;
    mkdirSync(join(o.record,'edu'),{recursive:true,mode:0o700});chmodSync(join(o.record,'edu'),0o700);
    writeAtNextSequence(o.record,sequence=>join('edu',sequence+'.json'),JSON.stringify({argv,stdout,exitCode})+'\n');
    runs++;
    let first:any=null;
    try{first=JSON.parse(stdout.split('\n')[0]!);}catch{}
    if(first?.status==='owner_account_busy')return void voidRecording(o.record,task.id,'edu','owner_account_busy');
   }
  }
 }catch(error){
  // A refusal after the first request leaves a partial recording, which is never replayed.
  if(error instanceof Refusal&&sent)voidRecording(o.record,current.task,current.tool,error.code,false);
  throw error;
 }finally{await client.close().catch(()=>{});await transport.close().catch(()=>{});}
 process.stdout.write(JSON.stringify({status:'ok',tasks:tasks.length,reads,edu:runs})+'\n');
}
function voidRecording(record:string,task:string,tool:string,code:string,exit=true){
 writeExclusive(join(record,'VOID.json'),JSON.stringify({task,tool,code})+'\n');
 if(exit){process.stderr.write('replay_recording_void\n');process.exitCode=1;}
}

try{await main();}
catch(error){
 const code=error instanceof Refusal?error.code:'eval_record_failed';
 process.stderr.write(code+'\n');
 process.exitCode=1;
}
