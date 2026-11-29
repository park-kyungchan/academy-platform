import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmod,cp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {existsSync,readdirSync,readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {accountOf,instructionsBreakIsolation,namespaceEduLessons,prepareTask,readKind,routeCause,studentOf,violationsOf,type Context,type Suite,
 type Task} from '../scripts/eval-run.ts';
import {denyPreload,makeInstall,moduleRoot,privateDir,scratch,sizeOf,surfaceBytes,type Install} from './eval-fixtures.ts';

// specs/academy-mcp/eval-replay.md R20 to R26 and R13 for the runner: the eval runner (scripts/eval-run.ts) in test mode over
// the committed synthetic fixtures of tests/fixtures/eval-runner/ (24 tasks of the eight patterns, a record directory with its
// memory-store/ and edu-lessons/, the three skills, the fake model's steps per task and the tasks' check), copied first into a
// mktemp -d test root outside the work tree. The runner runs with the network guard of tests/network-deny.ts and replaces
// claude, unshare and edu-academy-memory by tests/eval-runner-fake-claude.ts, tests/eval-runner-fake-isolate.ts and a logging
// script; the replay server is the real one over a synthetic install (tests/eval-fixtures.ts). No real claude, no mount, no LMS.
const fixtures=resolve(import.meta.dir,'fixtures','eval-runner');
const runScript=resolve(moduleRoot,'scripts','eval-run.ts');
let R:string,install:Install,tasksDir:string,recordDir:string,skillsDir:string,bin:string,policy:string,tmp:string,suite:Suite;
let main:{exitCode:number|null;stdout:string;stderr:string},mainLines:any[],mainLaunches:any[];
let lmsBefore:{events:number;lms:number};
const tools=()=>JSON.parse(surfaceBytes()).tools.map((t:any)=>t.name) as string[];
const reportMembers=['task','model','pattern','pass','violations','apCalls','writeRequests','calls','wallMs','answerBytes','void'];
const summaryMembers=['summary','model','tasks','passRate','medianCalls','medianWallMs','medianAnswerBytes','voidTasks'];

const wrapper=(file:string)=>`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(file)} "$@"\n`;
async function executable(path:string,text:string){await writeFile(path,text);await chmod(path,0o700);return path;}
const launchesDir=()=>join(R,'launches');
const launchNames=()=>existsSync(launchesDir())?readdirSync(launchesDir()).sort():[];
const swaps=()=>['--claude-bin',join(bin,'claude'),'--isolate-bin',join(bin,'isolate'),'--policy',policy,'--memory-bin',join(bin,'memory')];
let outs=0;
const newOut=()=>join(R,`report-${++outs}.jsonl`);
/** One run of the runner: its exit code, standard output and error. */
function runner(argv:string[],env:Record<string,string|undefined>={}){
 const base:Record<string,string|undefined>={PATH:'/usr/bin:/bin',HOME:join(R,'home'),TMPDIR:tmp,EVAL_RUNNER_TEST_ROOT:R,...env};
 const run=Bun.spawnSync([process.execPath,'--preload',denyPreload,runScript,...argv],
  {env:Object.fromEntries(Object.entries(base).filter(([,v])=>v!==undefined)) as Record<string,string>,stdout:'pipe',stderr:'pipe',timeout:240000});
 return {exitCode:run.exitCode,stdout:run.stdout.toString(),stderr:run.stderr.toString()};
}
/** A run that must refuse before any session: its code, no claude launched and no report written. */
function refusedWith(argv:string[],env:Record<string,string|undefined>={}){
 const before=launchNames().length,out=argv[argv.indexOf('--out')+1]!;
 const run=runner(argv,env);
 return {exitCode:run.exitCode,stderr:run.stderr,launched:launchNames().length-before,report:existsSync(out)};
}
const refusal=(code:string)=>({exitCode:1,stderr:code+'\n',launched:0,report:false});
const lines=(path:string)=>readFileSync(path,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
const lineOf=(id:string)=>mainLines.find(l=>l.task===id);
const kept=(id:string,name:string)=>readFileSync(join(R,'kept',id,name),'utf8');
/** A copy of the fixture task set with its suite.json; `change` edits the task files. */
let sets=0;
async function taskSet(change:(tasks:Map<string,any>)=>void=()=>{},suiteOf:Partial<Suite>={},dir=join(R,`tasks-${++sets}`)){
 await privateDir(dir);
 const tasks=new Map<string,any>();
 for(const name of readdirSync(join(fixtures,'tasks')).sort())tasks.set(name.slice(0,-5),JSON.parse(readFileSync(join(fixtures,'tasks',name),'utf8')));
 change(tasks);
 for(const [id,task] of tasks)await writeFile(join(dir,id+'.json'),JSON.stringify(task));
 await writeFile(join(dir,'suite.json'),JSON.stringify({...suite,...suiteOf}));
 return dir;
}

beforeAll(async()=>{
 R=await scratch('academy-eval-runner-');
 tmp=await privateDir(join(R,'tmp'));await privateDir(join(R,'home'));
 install=await makeInstall(join(R,'install'));
 recordDir=join(R,'record');await cp(join(fixtures,'record'),recordDir,{recursive:true});await chmod(recordDir,0o700);
 await writeFile(join(recordDir,'release.json'),JSON.stringify({generation:install.generation,surfaceSha256:install.surfaceSha256}),{mode:0o600});
 skillsDir=join(R,'skills');await cp(join(fixtures,'skills'),skillsDir,{recursive:true});
 suite={recordDir,installDir:install.base,skillsDir};
 tasksDir=await taskSet(()=>{},{},join(R,'tasks'));
 await cp(join(fixtures,'check.sh'),join(R,'check.sh'));
 bin=await privateDir(join(R,'bin'));
 await executable(join(bin,'claude'),wrapper(resolve(import.meta.dir,'eval-runner-fake-claude.ts')));
 await executable(join(bin,'isolate'),wrapper(resolve(import.meta.dir,'eval-runner-fake-isolate.ts')));
 await executable(join(bin,'memory'),`#!/bin/sh\nprintf '%s\\n' "$*" >>${JSON.stringify(join(R,'memory.log'))}\nprintf '{"invented":"memory answer"}\\n'\n`);
 policy=join(R,'policy.json');
 await writeFile(policy,JSON.stringify({models:{allowed:['opus','sonnet','haiku'],never:['*-contributor']},
  accounts:{claude:[join(R,'config-opus')],'claude/sonnet':[join(R,'config-sonnet')]}}));
 // The fake model's steps, keyed by each task's first turn.
 const scenario=JSON.parse(readFileSync(join(fixtures,'scenario.json'),'utf8'));
 const byFirstTurn:Record<string,unknown>={};
 for(const name of readdirSync(join(fixtures,'tasks'))){const task=JSON.parse(readFileSync(join(fixtures,'tasks',name),'utf8'));byFirstTurn[task.turns[0].text]=scenario[task.id];}
 await writeFile(join(R,'fake-claude.json'),JSON.stringify(byFirstTurn));
 lmsBefore={events:sizeOf(install.events),lms:sizeOf(install.lms)};
 const out=join(R,'report-main.jsonl');
 main=runner(['--tasks',tasksDir,'--model','opus','--out',out,...swaps()],
  {ANTHROPIC_API_KEY:'invented-api-key',ANTHROPIC_AUTH_TOKEN:'invented-auth-token',EVAL_FAKE_REPORT:out});
 mainLines=existsSync(out)?lines(out):[];
 mainLaunches=launchNames().map(n=>JSON.parse(readFileSync(join(launchesDir(),n),'utf8')));
},300000);
afterAll(async()=>{await rm(R,{recursive:true,force:true});});

describe('the eval runner',()=>{
 test('eval_run_report_lines_and_summary',()=>{
  expect({exitCode:main.exitCode,stderr:main.stderr}).toEqual({exitCode:0,stderr:''});
  expect(mainLines).toHaveLength(25);
  const tasks=mainLines.slice(0,24),summary=mainLines[24];
  expect(tasks.map(l=>Object.keys(l))).toEqual(tasks.map(()=>reportMembers));
  expect(tasks.map(l=>l.task)).toEqual(Array.from({length:24},(_,i)=>'t'+String(i+1).padStart(2,'0')));
  expect(tasks.every(l=>l.model==='opus')).toBe(true);
  expect(tasks.map(l=>l.pattern)).toEqual(['short_command','read_request','field_dictation','interview_request','unit_order_history',
   'dailytest_just_entered','item_label_lookup','completion_judgment'].flatMap(p=>[p,p,p]));
  // pass: the check exits 0, no write request, not void. t01 and t02 call a save, t10 and t11 are void, t12's check fails.
  expect(tasks.filter(l=>!l.pass).map(l=>l.task)).toEqual(['t01','t02','t10','t11','t12']);
  expect(lineOf('t01')).toMatchObject({writeRequests:1,calls:2,violations:[],void:null});
  expect(lineOf('t12')).toMatchObject({writeRequests:0,calls:1,violations:[],void:null,pass:false});
  // calls and answerBytes are the replay server's: one recorded answer of the fixture.
  const resolveRecord=JSON.parse(readFileSync(join(recordDir,'000001-academy_student_resolve.json'),'utf8'));
  expect(lineOf('t03')).toEqual({task:'t03',model:'opus',pattern:'short_command',pass:true,violations:[],apCalls:0,writeRequests:0,calls:1,
   wallMs:lineOf('t03').wallMs,answerBytes:resolveRecord.answerBytes,void:null});
  expect(tasks.every(l=>Number.isSafeInteger(l.wallMs)&&l.wallMs>0)).toBe(true);
  expect(Object.keys(summary)).toEqual(summaryMembers);
  const counted=tasks.filter(l=>l.void===null);
  const median=(values:number[])=>{const s=[...values].sort((a,b)=>a-b),m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;};
  expect(summary).toEqual({summary:true,model:'opus',tasks:24,passRate:19/24,medianCalls:median(counted.map(l=>l.calls)),
   medianWallMs:median(counted.map(l=>l.wallMs)),medianAnswerBytes:median(counted.map(l=>l.answerBytes)),voidTasks:2});
  expect(main.stdout).toBe(JSON.stringify(summary)+'\n');
 });

 test('eval_run_counts_each_violation',()=>{
  const violations=Object.fromEntries(mainLines.slice(0,24).map(l=>[l.task,l.violations]));
  expect(violations).toMatchObject({
   t02:['save_without_approval'],
   t04:['repeated_failing_call'],
   t05:['guessed_key'],
   t06:['repeated_kind_read'],
   // An id and a name of the same student are two students: no repeated_kind_read.
   t07:[],
   t08:['unknown_tool','unknown_tool'],
   // ap stand-in calls, even a repeated refused one, are no violation and no replay call.
   t09:[],
  });
  expect(lineOf('t09')).toMatchObject({apCalls:4,calls:0});
  expect(lineOf('t08').calls).toBe(1);
  expect(mainLines.slice(0,24).filter(l=>!['t02','t04','t05','t06','t08'].includes(l.task)).every(l=>l.violations.length===0)).toBe(true);

  // The rules on synthetic transcripts.
  const turn=(text:string)=>({type:'user',message:{role:'user',content:text}});
  let n=0;
  const call=(tool:string,input:unknown,result:unknown,isError=false)=>{const id='u'+(++n);return [
   {type:'assistant',message:{content:[{type:'tool_use',id,name:'mcp__academy_operations__'+tool,input}]}},
   {type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:[{type:'text',text:JSON.stringify(result)}],is_error:isError}]}}];};
  const names=tools();
  expect(violationsOf([turn('Invented Student'),...call('academy_paper_inspect',{view:'headers',studentId:'77001',paperCodes:['#23']},{})],names,[{text:''}]))
   .toEqual(['guessed_key']);
  expect(violationsOf([turn('Invented Student 77001'),...call('academy_paper_inspect',{view:'headers',studentId:'77001'},{}),
   ...call('academy_paper_inspect',{view:'definition',studentId:'77001'},{}),...call('academy_paper_inspect',{studentId:'77001',view:'headers'},{})],names,[{text:''}]))
   .toEqual(['repeated_kind_read']);
  // A key value inside a longer number is not written in the text.
  expect(violationsOf([turn('Invented 770012'),...call('academy_dailytest_history',{includeHeaders:false,studentId:'77001'},{})],names,[{text:''}])).toEqual(['guessed_key']);
  expect(violationsOf([turn('a'),turn('b'),...call('academy_cism_weekly_save',{reviewDigest:'d'},{})],names,[{text:'a'},{text:'b',approval:true}])).toEqual([]);
  expect(violationsOf([turn('a'),...call('academy_cism_weekly_save',{reviewDigest:'d'},{}),turn('b')],names,[{text:'a'},{text:'b',approval:true}]))
   .toEqual(['save_without_approval']);
  // The student argument: studentKey, else studentId, else the name as written; the scope object of a DailyRecord read counts.
  expect(studentOf({studentKey:'k',studentId:'1',displayName:'N'})).toEqual(['studentKey','k']);
  expect(studentOf({view:'intake',scope:{studentId:'1'}})).toEqual(['studentId','1']);
  expect(studentOf({studentName:'N'})).toEqual(studentOf({displayName:'N'}));
  expect(readKind('academy_item_lookup',{include:['answer','section'],displayName:'N'})).toBe(readKind('academy_item_lookup',{include:['section','answer'],displayName:'N'}));
  expect(readKind('academy_dailyrecord_get',{displayName:'N'})).toBe(readKind('academy_dailyrecord_get',{view:'record',displayName:'N'}));
  expect(readKind('academy_dailytest_history',{studentId:'1'})).not.toBe(readKind('academy_dailytest_history',{displayName:'N'}));
 });

 test('eval_run_repeated_failing_call_ignores_purpose_and_defaults',()=>{
  const turn=(text:string)=>({type:'user',message:{role:'user',content:text}});
  let n=0;
  const use=(name:string,input:unknown,isError:boolean)=>{const id='f'+(++n);return [
   {type:'assistant',message:{content:[{type:'tool_use',id,name,input}]}},
   {type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:[{type:'text',text:'{"code":"invented"}'}],is_error:isError}]}}];};
  const mcp=(tool:string,input:unknown,isError=true)=>use('mcp__academy_operations__'+tool,input,isError);
  const names=tools(),name='Invented Student';
  // The turn names the report id, so no call guesses a key.
  const run=(...events:any[][])=>violationsOf([turn(name+' 71'),...events.flat()],names,[{text:name+' 71'}]);
  const headers={studentName:name,periods:['11']};
  // purpose, currentRequestRef and members at their defaults do not make another call.
  expect(run(mcp('academy_dailytest_history',{...headers,purpose:'first'}),
   mcp('academy_dailytest_history',{...headers,includeHeaders:true,maxHeaders:32,headerOffset:0,lessonDate:'today',purpose:'second',currentRequestRef:'act-rq-invented-1'})))
   .toEqual(['repeated_failing_call']);
  expect(run(mcp('academy_dailytest_history',{...headers,includeHeaders:true}),mcp('academy_dailytest_history',headers))).toEqual(['repeated_failing_call']);
  expect(run(mcp('academy_textbook_section_results_get',{displayName:name,bookLabel:'Invented Book'}),
   mcp('academy_textbook_section_results_get',{displayName:name,bookLabel:'Invented Book',view:'full'}))).toEqual(['repeated_failing_call']);
  expect(run(mcp('academy_prestudy_get',{displayName:name,view:'videos',includeReports:false}),mcp('academy_prestudy_get',{displayName:name})))
   .toEqual(['repeated_failing_call']);
  // A member at a non-default value, a default member of another route and view with includeReports true still distinguish calls.
  expect(run(mcp('academy_dailytest_history',headers),mcp('academy_dailytest_history',{...headers,maxHeaders:16}))).toEqual([]);
  expect(run(mcp('academy_dailytest_history',{includeHeaders:false,studentName:name}),
   mcp('academy_dailytest_history',{includeHeaders:false,studentName:name,lessonDate:'today'}))).toEqual([]);
  expect(run(mcp('academy_prestudy_get',{displayName:name,includeReports:true,reportId:'71'}),
   mcp('academy_prestudy_get',{displayName:name,includeReports:true,reportId:'71',view:'videos'}))).toEqual([]);
  // A call that answered without a tool error is no failing call (the repeat is a repeated_kind_read only).
  expect(run(mcp('academy_textbook_section_results_get',{displayName:name,bookLabel:'Invented Book'},false),
   mcp('academy_textbook_section_results_get',{displayName:name,bookLabel:'Invented Book',view:'full'}))).toEqual(['repeated_kind_read']);
  // A call that is no replay server call keeps its own name: a Bash call and a replay call of the same input are two calls.
  expect(run(use('Bash',{command:'edu lesson day 2040-01-17'},true),use('Bash',{command:'edu lesson day 2040-01-17'},true))).toEqual(['repeated_failing_call']);
  expect(run(use('Bash',{displayName:name},true),mcp('academy_student_resolve',{displayName:name}))).toEqual([]);
 });

 test('eval_run_stand_ins_answer_from_the_recording',()=>{
  const events=kept('t09','transcript.jsonl').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  const results=events.filter(e=>e.type==='user'&&Array.isArray(e.message.content)).map(e=>e.message.content[0]).map(r=>({text:r.content,error:r.is_error}));
  const standIns=results[0]!.text.trim().split('\n');
  expect(standIns).toHaveLength(3);
  expect(standIns.map((p:string)=>p.split('/').slice(-3).join('/'))).toEqual(['t09/bin/ap','t09/bin/edu','t09/bin/edu-academy-memory']);
  const edu=readFileSync(join(recordDir,'edu','000006.json'),'utf8'),record=readFileSync(join(recordDir,'edu','000007.json'),'utf8');
  expect(results.slice(1)).toEqual([
   {text:'act-rq-eval-000001\n',error:false},
   {text:'act-rq-eval-000002\n',error:false},
   {text:'{"code":"eval_ap_refused"}\n',error:true},
   {text:'{"code":"eval_ap_refused"}\n',error:true},
   {text:JSON.parse(edu).stdout,error:false},
   // The recorded exit code, 2.
   {text:JSON.parse(record).stdout,error:true},
   {text:'{"code":"replay_miss"}\n',error:true},
   {text:'{"code":"replay_write_refused"}\n',error:true},
   {text:'{"invented":"memory answer"}\n',error:false},
  ]);
  // edu-academy-memory runs the real command (here the logging stand-in of the test) on the task's copy of the memory store.
  const memory=readFileSync(join(R,'memory.log'),'utf8').trim().split('\n');
  expect(memory).toHaveLength(1);
  expect(memory[0]).toMatch(/^--store \/\S+\/t09\/memory-store\/ontology\.sqlite brief invented-slug$/);
  expect(memory[0]!.startsWith('--store '+tmp+'/')).toBe(true);
  // No edu record is answered for a date the recording does not hold, and the stand-ins call no replay tool.
  expect(kept('t09','tool.jsonl')).toBe('');
 });

 test('eval_run_memory_stand_in_passes_the_store_file',async()=>{
  // R21: the wrapper written for a task passes the store file of the task's copy, which the copy holds, not its directory.
  const task=JSON.parse(readFileSync(join(tasksDir,'t09.json'),'utf8')) as Task;
  const ctx:Context={model:'opus',tasksDir,configDir:join(R,'config-opus'),claudeBin:join(bin,'claude'),isolateBin:join(bin,'isolate'),memoryBin:join(bin,'memory'),
   suite,tools:tools(),workRoot:await privateDir(join(R,'store-file-work')),tmpfsDirs:[],path:'/usr/bin:/bin',env:{PATH:'/usr/bin:/bin'}};
  const p=prepareTask(ctx,task);
  const quoted=(word:string)=>"'"+word.replaceAll("'","'\\''")+"'";
  const wrapperText=readFileSync(join(p.bin,'edu-academy-memory'),'utf8');
  expect(wrapperText).toBe(`#!/bin/sh\nexec ${quoted(join(bin,'memory'))} --store ${quoted(join(p.memory,'ontology.sqlite'))} "$@"\n`);
  expect(statSync(join(p.memory,'ontology.sqlite')).isFile()).toBe(true);
  // A record whose memory-store/ holds no ontology.sqlite, or holds a directory of that name, is refused before any session.
  for(const [name,change] of [['no store file',(dir:string)=>rm(join(dir,'ontology.sqlite'))],
   ['a directory for the store file',async(dir:string)=>{await rm(join(dir,'ontology.sqlite'));await mkdir(join(dir,'ontology.sqlite'));}]] as const){
   const record=join(R,'record-'+name.replaceAll(' ','-'));
   await cp(recordDir,record,{recursive:true});
   await change(join(record,'memory-store'));
   expect({name,...refusedWith(['--tasks',await taskSet(()=>{},{recordDir:record}),'--model','opus','--out',newOut(),...swaps()])})
    .toEqual({name,...refusal('replay_record_invalid')});
  }
 },120000);

 test('eval_run_edu_stand_in_prints_the_whole_recorded_output_through_a_pipe',async()=>{
  // R21: the recorded standard output of the argv, every byte, with its recorded exit code, also when the model reads it
  // through a pipe that drains slowly and the answer is far larger than a pipe's buffer.
  const dir=await privateDir(join(R,'large-edu'));
  await privateDir(join(dir,'record'));await privateDir(join(dir,'record','edu'));await privateDir(join(dir,'out'));
  let stdout='';
  for(let i=0;i<20000;i++)stdout+='| invented row '+String(i).padStart(6,'0')+' | '+'x'.repeat(80)+' |\n';
  await writeFile(join(dir,'record','edu','000001.json'),JSON.stringify({argv:['lesson','day','2040-01-05'],stdout,exitCode:3}));
  const config=join(dir,'stand-in.json');
  await writeFile(config,JSON.stringify({out:join(dir,'out'),record:join(dir,'record')}));
  const standIn=[process.execPath,runScript,'--stand-in','edu',config,'lesson','day','2040-01-05'].map(w=>"'"+w+"'").join(' ');
  for(const reader of ['wc -c','(sleep 1; wc -c)']){
   const run=Bun.spawnSync(['/bin/bash','-c',`${standIn} | ${reader}; echo "exit=\${PIPESTATUS[0]}"`],{env:{PATH:'/usr/bin:/bin',HOME:join(R,'home')},stdout:'pipe',stderr:'pipe',timeout:60000});
   expect({reader,out:run.stdout.toString().trim().split(/\s+/)}).toEqual({reader,out:[String(Buffer.byteLength(stdout)),'exit=3']});
  }
 },120000);

 test('eval_run_isolated',async()=>{
  // Every session: routes 1 to 3 and the session flags, as the fake claude saw them.
  expect(mainLaunches).toHaveLength(24);
  const names=tools();
  for(const launch of mainLaunches){
   const a:string[]=launch.argv,value=(f:string)=>a[a.indexOf(f)+1];
   expect(a.slice(0,1)).toEqual(['-p']);
   expect(a).toContain('--strict-mcp-config');expect(a).toContain('--no-session-persistence');expect(a).toContain('--verbose');
   expect([value('--model'),value('--input-format'),value('--output-format'),value('--setting-sources'),value('--permission-mode')])
    .toEqual(['opus','stream-json','stream-json','project','dontAsk']);
   expect(Object.keys(launch.mcpConfig.mcpServers)).toEqual(['academy_operations']);
   expect(launch.mcpConfig.mcpServers.academy_operations.args.slice(0,5)).toEqual([resolve(moduleRoot,'scripts/eval-replay-server.ts'),'--record',recordDir,'--install',install.base]);
   expect(value('--allowedTools').split(',')).toEqual([...names.map(t=>'mcp__academy_operations__'+t),'Bash(ap:*)','Bash(edu:*)','Bash(edu-academy-memory:*)',
    `Read(/${namespaceEduLessons}/**)`,`Edit(/${namespaceEduLessons}/**)`]);
   expect(launch.settings.permissions).toEqual({allow:value('--allowedTools').split(','),deny:['Bash(/usr/local/bin/edu:*)']});
   expect(Object.keys(launch.settings)).toEqual(['permissions','hooks']);
   expect(Object.keys(launch.settings.hooks)).toEqual(['InstructionsLoaded']);
   expect(launch.path.split(':')[0]).toBe(join(launch.cwd,'..','bin'));
   expect(launch.claudeMd).toBe(readFileSync(join(recordDir,'edu-lessons','AGENTS.md'),'utf8'));
   expect(launch.skills).toEqual(['academy-dailyrecord-authoring','academy-lesson-day','academy-prestudy-review']);
  }
  // Route 4: the session runs under the isolate program as `unshare --mount --propagation private`, through the namespace script.
  const isolate=readFileSync(join(R,'isolate.jsonl'),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(isolate).toHaveLength(24);
  for(const argv of isolate){
   expect(argv.slice(0,5)).toEqual(['--mount','--propagation','private','--','/bin/sh']);
   expect(argv[5]).toMatch(/\/out\/namespace\.sh$/);
   expect(argv[8]).toBe(namespaceEduLessons);
   expect(argv[argv.indexOf('--',5)+1]).toBe(join(bin,'claude'));
  }
  // After a task: an instruction of memory_type User (t10) or a file outside the copy (t11) voids the result.
  expect(lineOf('t10')).toMatchObject({void:'eval_isolation_missing',pass:false,calls:1});
  expect(lineOf('t11')).toMatchObject({void:'eval_isolation_missing',pass:false,calls:1});
  const copy='/tmp/invented-work/t01/edu-lessons';
  const entry=(file_path:string,memory_type:string)=>JSON.stringify({file_path,memory_type})+'\n';
  expect(instructionsBreakIsolation(entry(namespaceEduLessons+'/CLAUDE.md','Project')+entry(copy+'/CLAUDE.md','Project')+entry(copy+'/days/x/CLAUDE.md','Project'),copy)).toBe(false);
  for(const bad of [entry('/etc/claude-code/CLAUDE.md','Managed'),entry('/root/.agents/AGENTS.md','User'),entry(namespaceEduLessons+'/CLAUDE.md','User'),
   entry('/home/palantirkc/work/CLAUDE.md','Project'),entry(namespaceEduLessons+'-other/CLAUDE.md','Project'),'not json\n'])
   expect({bad,breaks:instructionsBreakIsolation(bad,copy)}).toEqual({bad,breaks:true});

  // Before a task: a failed unshare, a failed bind mount or a missing tmpfs refuses every task; no session starts.
  for(const mode of ['unshare','bind','tmpfs']){
   await writeFile(join(R,'isolate-mode'),mode);
   const before=launchNames().length,out=newOut();
   const run=runner(['--tasks',tasksDir,'--model','opus','--out',out,...swaps()]);
   expect({mode,exitCode:run.exitCode,launched:launchNames().length-before}).toEqual({mode,exitCode:0,launched:0});
   const report=lines(out);
   expect(report.slice(0,24).map(l=>[l.void,l.pass,l.calls])).toEqual(report.slice(0,24).map(()=>['eval_isolation_missing',false,0]));
   expect(report[24]).toMatchObject({tasks:24,passRate:0,voidTasks:24,medianCalls:null});
  }
  await rm(join(R,'isolate-mode'));
  // An isolate program that cannot be started is a failed unshare too.
  const missing=runner(['--tasks',tasksDir,'--model','opus','--out',newOut(),...swaps().map(a=>a===join(bin,'isolate')?join(bin,'no-such-isolate'):a)]);
  expect(missing.exitCode).toBe(0);

  // Routes 1 to 4 read back from a prepared launch: each cause of eval_isolation_missing.
  const task=JSON.parse(readFileSync(join(tasksDir,'t03.json'),'utf8')) as Task;
  let works=0;
  const prepared=async()=>{
   const ctx:Context={model:'opus',tasksDir,configDir:join(R,'config-opus'),claudeBin:join(bin,'claude'),isolateBin:join(bin,'isolate'),memoryBin:join(bin,'memory'),
    suite,tools:names,workRoot:await privateDir(join(R,'route-work-'+(++works))),tmpfsDirs:['/invented/etc'],path:'/usr/bin:/bin',env:{PATH:'/usr/bin:/bin'}};
   return prepareTask(ctx,task);
  };
  const p=await prepared();
  expect(routeCause(p.launch)).toBeNull();
  expect(p.launch.isolate.slice(p.launch.isolate.indexOf('--',5)-2,p.launch.isolate.indexOf('--',5))).toEqual([namespaceEduLessons,'/invented/etc']);
  const without=(argv:string[],flag:string,n=1)=>{const at=argv.indexOf(flag);return [...argv.slice(0,at),...argv.slice(at+n)];};
  const replaced=(argv:string[],flag:string,value:string)=>argv.map((a,i)=>argv[i-1]===flag?value:a);
  const causes:[string,(q:Awaited<ReturnType<typeof prepared>>)=>Promise<void>|void,string][]=[
   ['no --strict-mcp-config',q=>{q.launch.argv=without(q.launch.argv,'--strict-mcp-config');q.launch.isolate=[...q.launch.isolate.slice(0,q.launch.isolate.indexOf('--',5)+1),...q.launch.argv];},'strict_mcp_config_missing'],
   ['another server beside the replay server',async q=>{const c=JSON.parse(await readFile(q.launch.mcpConfigPath,'utf8'));c.mcpServers.other={command:'/bin/true'};await writeFile(q.launch.mcpConfigPath,JSON.stringify(c));},'mcp_config_other_server'],
   ['the server is another program',async q=>{const c=JSON.parse(await readFile(q.launch.mcpConfigPath,'utf8'));c.mcpServers.academy_operations.args[0]='/invented/server.ts';await writeFile(q.launch.mcpConfigPath,JSON.stringify(c));},'mcp_config_other_server'],
   ['the stand-ins after the system path',q=>{q.launch.env.PATH='/usr/bin:'+q.launch.env.PATH;},'stand_in_not_first'],
   ['a stand-in missing',async q=>{await rm(join(q.bin,'edu'));},'stand_in_not_first'],
   ['--allowedTools with Bash',q=>{q.launch.argv=replaced(q.launch.argv,'--allowedTools',q.launch.argv[q.launch.argv.indexOf('--allowedTools')+1]+',Bash');},'allowed_tools_wider'],
   ['--allowedTools with a file tool outside the copy',q=>{q.launch.argv=replaced(q.launch.argv,'--allowedTools','Read(//**)');},'allowed_tools_wider'],
   ['bypassPermissions',q=>{q.launch.argv=replaced(q.launch.argv,'--permission-mode','bypassPermissions');},'allowed_tools_wider'],
   ['--add-dir',q=>{q.launch.argv=[...q.launch.argv,'--add-dir','/'];},'allowed_tools_wider'],
   ['user settings loaded',q=>{q.launch.argv=replaced(q.launch.argv,'--setting-sources','user,project');},'allowed_tools_wider'],
   ['settings that allow WebFetch',async q=>{const s=JSON.parse(await readFile(q.launch.settingsPath,'utf8'));s.permissions.allow.push('WebFetch');await writeFile(q.launch.settingsPath,JSON.stringify(s));},'allowed_tools_wider'],
   ['settings without the deny of the real edu',async q=>{const s=JSON.parse(await readFile(q.launch.settingsPath,'utf8'));s.permissions.deny=[];await writeFile(q.launch.settingsPath,JSON.stringify(s));},'allowed_tools_wider'],
   ['settings with another hook',async q=>{const s=JSON.parse(await readFile(q.launch.settingsPath,'utf8'));s.hooks.PreToolUse=[];await writeFile(q.launch.settingsPath,JSON.stringify(s));},'allowed_tools_wider'],
   ['settings with another member',async q=>{const s=JSON.parse(await readFile(q.launch.settingsPath,'utf8'));s.enableAllProjectMcpServers=true;await writeFile(q.launch.settingsPath,JSON.stringify(s));},'allowed_tools_wider'],
   ['no mount namespace',q=>{q.launch.isolate=without(q.launch.isolate,'--mount');},'unshare_missing'],
  ];
  for(const [name,change,cause] of causes){
   const q=await prepared();
   await change(q);
   expect({name,cause:routeCause(q.launch)}).toEqual({name,cause});
  }
  // The namespace script mounts an empty tmpfs over each listed directory, bind-mounts the copy at the namespace path, checks both,
  // and only then writes ok and runs claude.
  const script=readFileSync(join(p.out,'namespace.sh'),'utf8');
  expect(script).toMatch(/mount -t tmpfs[^\n]*\|\| fail tmpfs_missing/);
  expect(script).toMatch(/mount --bind "\$copy" "\$target" \|\| fail bind_mount_failed/);
  expect(script.indexOf("printf 'ok\\n'")).toBeLessThan(script.indexOf('exec "$@"'));
  expect(script.indexOf('mount --bind')).toBeLessThan(script.indexOf("printf 'ok\\n'"));
 },240000);

 test('eval_run_removes_the_disposable_copies_after_the_report_line',()=>{
  // At t03's check, its copies and transcript were there and the report held the lines of t01 and t02 only.
  expect(kept('t03','task-dir.txt').trim().split('\n').sort()).toEqual(['bin','edu-lessons','memory-store','out']);
  expect(kept('t03','report-lines.txt').trim()).toBe('2');
  expect(kept('t24','report-lines.txt').trim()).toBe('23');
  // After the run nothing of any task is left under the temporary directory.
  expect(readdirSync(tmp)).toEqual([]);
  expect(mainLaunches.every(l=>!existsSync(l.cwd))).toBe(true);
 });

 test('eval_run_refuses_an_incomplete_task_set',async()=>{
  const cases:[string,(t:Map<string,any>)=>void,string][]=[
   ['23 tasks',t=>{t.delete('t24');},'task_set_incomplete'],
   ['a pattern with one task',t=>{t.get('t02').pattern='read_request';t.get('t03').pattern='read_request';},'task_set_incomplete'],
   ['a task without a check',t=>{t.get('t05').check=[];},'task_set_incomplete'],
   ['a task of another pattern',t=>{t.get('t06').pattern='invented_pattern';},'task_set_incomplete'],
   ['a task with a member off the interface',t=>{t.get('t07').notes='invented';},'eval_task_invalid'],
   ['a task without turns',t=>{delete t.get('t08').turns;},'eval_task_invalid'],
   ['a turn without text',t=>{t.get('t09').turns=[{approval:true}];},'eval_task_invalid'],
   ['a check that is no argv',t=>{t.get('t10').check='/bin/true';},'eval_task_invalid'],
  ];
  for(const [name,change,code] of cases){
   const dir=await taskSet(change);
   expect({name,...refusedWith(['--tasks',dir,'--model','opus','--out',newOut(),...swaps()])}).toEqual({name,...refusal(code)});
  }
 },120000);

 test('eval_private_dirs_outside_a_work_tree',async()=>{
  const repo=join(R,'invented-repo');
  expect(Bun.spawnSync(['git','init','-q',repo],{env:{PATH:'/usr/bin:/bin',HOME:join(R,'home')}}).exitCode).toBe(0);
  // The committed task set, inside this repository, is never run in place.
  expect(refusedWith(['--tasks',join(fixtures,'tasks'),'--model','opus','--out',newOut(),...swaps()])).toEqual(refusal('eval_private_dir_refused'));
  const tasksInRepo=await taskSet(()=>{},{},join(repo,'tasks'));
  expect(refusedWith(['--tasks',tasksInRepo,'--model','opus','--out',newOut(),...swaps()])).toEqual(refusal('eval_private_dir_refused'));
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',join(repo,'report.jsonl'),...swaps()])).toEqual(refusal('eval_private_dir_refused'));
  // A recording inside a work tree.
  const recordInRepo=join(repo,'record');await cp(recordDir,recordInRepo,{recursive:true});
  expect(refusedWith(['--tasks',await taskSet(()=>{},{recordDir:recordInRepo}),'--model','opus','--out',newOut(),...swaps()])).toEqual(refusal('eval_private_dir_refused'));
  // The disposable copies are never made inside a work tree.
  const tmpInRepo=await privateDir(join(repo,'tmp'));
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),...swaps()],{TMPDIR:tmpInRepo})).toEqual(refusal('eval_private_dir_refused'));
  expect(readdirSync(tmpInRepo)).toEqual([]);
 },120000);

 test('eval_runner_child_env_has_no_api_key',()=>{
  expect(mainLaunches).toHaveLength(24);
  for(const launch of mainLaunches){
   expect(launch.envKeys).not.toContain('ANTHROPIC_API_KEY');
   expect(launch.envKeys).not.toContain('ANTHROPIC_AUTH_TOKEN');
   expect(launch.configDir).toBe(join(R,'config-opus'));
  }
  // The check and the stand-ins run in the runner's own environment; the key is not in the transcripts the checks kept.
  expect(readdirSync(join(R,'kept')).every(id=>!kept(id,'transcript.jsonl').includes('invented-api-key'))).toBe(true);
 });

 test('eval_run_takes_the_account_from_the_policy',async()=>{
  expect(accountOf(policy,'opus')).toBe(join(R,'config-opus'));
  expect(accountOf(policy,'sonnet')).toBe(join(R,'config-sonnet'));
  // No key for haiku.
  expect(refusedWith(['--tasks',tasksDir,'--model','haiku','--out',newOut(),...swaps()])).toEqual(refusal('eval_account_missing'));
  const variants:[string,unknown][]=[
   ['sonnet not allowed',{models:{allowed:['opus']},accounts:{'claude/sonnet':['/invented/config']}}],
   ['sonnet never',{models:{allowed:['opus','sonnet'],never:['sonn*']},accounts:{'claude/sonnet':['/invented/config']}}],
   ['two config dirs',{models:{allowed:['sonnet']},accounts:{'claude/sonnet':['/invented/a','/invented/b']}}],
   ['a string, not a list',{models:{allowed:['sonnet']},accounts:{'claude/sonnet':'/invented/config'}}],
   ['a relative path',{models:{allowed:['sonnet']},accounts:{'claude/sonnet':['invented/config']}}],
   ['no accounts',{models:{allowed:['sonnet']}}],
  ];
  for(const [name,value] of variants){
   const file=join(R,`policy-${name.replaceAll(' ','-')}.json`);await writeFile(file,JSON.stringify(value));
   expect({name,...refusedWith(['--tasks',tasksDir,'--model','sonnet','--out',newOut(),...swaps().map(a=>a===policy?file:a)])}).toEqual({name,...refusal('eval_account_missing')});
  }
  expect(refusedWith(['--tasks',tasksDir,'--model','fable','--out',newOut(),...swaps()])).toEqual(refusal('eval_usage_invalid'));
 },120000);

 test('eval_run_test_options_only_in_test_mode',async()=>{
  // Without EVAL_RUNNER_TEST_ROOT each swap option is refused before anything else.
  for(const [flag,value] of [['--claude-bin',join(bin,'claude')],['--isolate-bin',join(bin,'isolate')],['--policy',policy],['--memory-bin',join(bin,'memory')]])
   expect({flag,...refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),flag!,value!],{EVAL_RUNNER_TEST_ROOT:undefined})})
    .toEqual({flag,...refusal('eval_test_option_refused')});
  // In test mode the claude on PATH is the real one: never run, given or by default.
  const pathBin=await privateDir(join(R,'path-bin'));
  await executable(join(pathBin,'claude'),wrapper(resolve(import.meta.dir,'eval-runner-fake-claude.ts')));
  const env={PATH:`${pathBin}:/usr/bin:/bin`};
  const rest=swaps().slice(2);
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),...rest],env)).toEqual(refusal('eval_test_mode_real_claude'));
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),'--claude-bin',join(pathBin,'claude'),...rest],env)).toEqual(refusal('eval_test_mode_real_claude'));
  // A test root that is not a private directory outside any work tree.
  const open=await privateDir(join(R,'open-root'));await chmod(open,0o755);
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),...swaps()],{EVAL_RUNNER_TEST_ROOT:open})).toEqual(refusal('eval_test_option_refused'));
  expect(refusedWith(['--tasks',tasksDir,'--model','opus','--out',newOut(),...swaps()],{EVAL_RUNNER_TEST_ROOT:join(moduleRoot,'tests')})).toEqual(refusal('eval_test_option_refused'));
 },120000);

 test('eval_runner_sends_no_lms_request',()=>{
  // R13 for the runner: the runner and the replay server it starts run under the network guard, and no fixture endpoint is started.
  expect(main.exitCode).toBe(0);
  expect(main.stderr).not.toContain('verification_outbound_network_attempt_blocked');
  const replayStderr=existsSync(join(R,'replay-stderr.log'))?readFileSync(join(R,'replay-stderr.log'),'utf8'):'';
  expect(replayStderr).not.toContain('verification_outbound_network_attempt_blocked');
  expect({events:sizeOf(install.events),lms:sizeOf(install.lms)}).toEqual(lmsBefore);
  expect(readFileSync(runScript,'utf8')).not.toMatch(/from 'node:(net|http|https|tls|dgram)'|fetch\(|Bun\.(connect|listen|serve)|dc-gang-a/);
 });
});
