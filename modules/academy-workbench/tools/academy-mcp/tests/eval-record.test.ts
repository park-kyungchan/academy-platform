import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmod,chown,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {chownSync,existsSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {canonicalJson,dayFileRefuses,lessonWindowRefuses,pcPdfTools,realEduLessons,recordable,recordedTools,seoulTime} from '../src/eval-record.ts';
import {clockPreload,connectBridge,denyPreload,fakeBridge,linesSince,makeInstall,modeOf,moduleRoot,privateDir,recordFiles,recordScript,
 recordedReads,replayScript,scratch,sizeOf,snapshot,surfaceBytes,task,writeTasks,type Install} from './eval-fixtures.ts';

// specs/academy-mcp/eval-replay.md R1 to R5 and R8 to R13 (R13 for the recorder and the replay server), and the
// driver's half of R26: the bridge's recording mode (src/neutral-server.ts) and the recording driver
// (scripts/eval-record.ts) over the synthetic endpoints of tests/eval-fixture-endpoint.ts. Every fixture lives in a
// mktemp -d directory outside the work tree. The driver runs with tests/eval-clock-preload.ts on a frozen clock
// outside the lesson window (Saturday 2040-01-07 10:00 in Seoul, a date with no real day file), with `ont` and `edu`
// stand-ins first on PATH and /usr/local/bin off it.
// The owner cases give a directory to uid 65534; they need root that may give a file to that uid (a user namespace that
// maps root alone refuses it with EINVAL, so such hosts skip them as a nonroot host does).
const rootGivesAway=(()=>{
  if(process.getuid?.()!==0)return false;
  const probe=mkdtempSync(join(tmpdir(),'academy-chown-probe-'));
  try{chownSync(probe,65534,65534);return true;}catch{return false;}finally{rmSync(probe,{recursive:true,force:true});}
})();
const outside='2040-01-07T01:00:00.000Z',inside='2040-01-06T05:00:00.000Z';
let S:string,home:string,install:Install,bin:string,calls:string,memory:string,eduLessons:string,eduConfig:string,store:string,env:Record<string,string>;
const resolveRead=recordedReads.find(r=>r.tool==='academy_student_get')!;
const cismRead=recordedReads.find(r=>r.tool==='academy_cism_get')!;
const scheduleRead=recordedReads.find(r=>r.tool==='academy_attendance_get')!;
const invalidRead={tool:'academy_item_info_get',arguments:{studentName:'Invented Student'}};

beforeAll(async()=>{
 S=await scratch('academy-eval-record-');
 install=await makeInstall(join(S,'install'),{launcher:true});
 bin=await privateDir(join(S,'bin'));calls=join(bin,'calls.log');
 await writeFile(calls,'');await writeFile(join(bin,'held-dates.txt'),'2040-01-05\n');
 // The stand-ins log each call to calls.log: `ont <argv> <request>` and `edu <argv>`.
 await writeFile(join(bin,'ont.ts'),`import {appendFileSync,readFileSync} from 'node:fs';
const input=readFileSync(0,'utf8'),request=JSON.parse(input);
appendFileSync(${JSON.stringify(calls)},'ont '+JSON.stringify(process.argv.slice(2))+' '+JSON.stringify(request)+'\\n');
const held=readFileSync(${JSON.stringify(join(bin,'held-dates.txt'))},'utf8').split('\\n').filter(Boolean),date=request.where?.eq?.[1];
const objects=held.includes(date)?[{id:{object_type:'lesson_day',native_key:date},head:{fields:{lesson_date:{value:date}}}}]:[];
process.stdout.write(JSON.stringify({status:'ok',result:{objects,continuation:null,basis:{qualified:true}}})+'\\n');
`);
 await writeFile(join(bin,'edu.ts'),`import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
const argv=process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)},'edu '+JSON.stringify(argv)+'\\n');
const config=JSON.parse(readFileSync(argv[1],'utf8'));
appendFileSync(dirname(config.store)+'/lesson-runs.jsonl',JSON.stringify({time:0,verb:argv[3],dates:1,login:'none',requests:0,lock_wait_seconds:0,status:'ok'})+'\\n',{mode:0o600});
const hook=${JSON.stringify(join(bin,'after-edu'))};
if(existsSync(hook)){const day=readFileSync(hook,'utf8').trim();mkdirSync(dirname(day),{recursive:true});writeFileSync(day,'---\\nstatus: ACTIVE\\n---\\n');}
process.stdout.write(JSON.stringify({status:'ok',date:argv[4],rows:1})+'\\n| invented | table |\\n');
`);
 for(const name of ['ont','edu']){
  await writeFile(join(bin,name),`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin,name+'.ts'))} "$@"\n`);
  await chmod(join(bin,name),0o700);
 }
 store=join(await privateDir(join(S,'edu-store')),'store.sqlite');await writeFile(store,'');
 eduConfig=join(S,'edu-config.json');
 await writeFile(eduConfig,JSON.stringify({schemaVersion:'edu.lesson-config/1',ownerRoot:'/invented/owner',admissionSha256:'a'.repeat(64),
  rosterSha256:'b'.repeat(64),spool:'/invented/spool',store,secretFile:'/invented/secret.env',secretKey:'INVENTED_KEY',identityFile:'/invented/identity.json'}),{mode:0o600});
 memory=await privateDir(join(S,'memory-store'));await writeFile(join(memory,'invented-memory.json'),'{"invented":true}');
 eduLessons=await eduTree('edu-lessons');
 // HOME is outside S, so the runtime's own caches are not counted as effects of a recording.
 home=await scratch('academy-eval-record-home-');
 env={PATH:`${bin}:/usr/bin:/bin`,HOME:home};
},120000);
afterAll(async()=>{await rm(S,{recursive:true,force:true});await rm(home,{recursive:true,force:true});});

/** A synthetic edu-lessons tree with a closed earlier day. */
async function eduTree(name:string){
 const root=await privateDir(join(S,name));
 await mkdir(join(root,'days','20400105'),{recursive:true});
 await writeFile(join(root,'AGENTS.md'),'Invented instructions\n');
 await writeFile(join(root,'days','20400105','STATE.md'),'---\nstatus: CLOSED\n---\nInvented day\n');
 return root;
}
let records=0;
const newRecord=async()=>privateDir(join(S,'record-'+(++records)));
const args=(tasks:string,record:string,more:{install?:string;eduLessons?:string}={})=>['--tasks',tasks,'--record',record,'--install',more.install??install.base,
 '--memory-store',memory,'--edu-lessons',more.eduLessons??eduLessons,'--edu-config',eduConfig];
function driver(argv:string[],clock=outside,extra:Record<string,string>={}){
 const run=Bun.spawnSync([process.execPath,'--preload',clockPreload,recordScript,...argv],{env:{...env,EVAL_CLOCK:clock,...extra},stdout:'pipe',stderr:'pipe'});
 return {exitCode:run.exitCode,stdout:run.stdout.toString(),stderr:run.stderr.toString()};
}
let taskDirs=0;
const tasksOf=async(...tasks:ReturnType<typeof task>[])=>{const dir=join(S,'tasks-'+(++taskDirs));await writeTasks(dir,tasks);return dir;};
/** An install whose launcher.mjs is tests/eval-fake-bridge.ts. */
async function fakeInstall(){
 const base=await privateDir(join(S,'fake-install-'+(++taskDirs)));
 await writeFile(join(base,'launcher.mjs'),`await import(${JSON.stringify(fakeBridge)});\n`);
 return base;
}
const callLines=()=>readFileSync(calls,'utf8').split('\n').filter(Boolean);
const tools=(lines:string[])=>lines.map(l=>l.split(' ')[1]);

describe('the bridge records with ACADEMY_MCP_RECORD_DIR set',()=>{
 /** One call through a bridge: its refusal code and the endpoint requests it caused. */
 const attempt=async(client:Client,read:{tool:string;arguments:Record<string,unknown>})=>{
  const before=sizeOf(install.events);
  const result:any=await client.callTool({name:read.tool,arguments:read.arguments});
  return {code:result.isError?result.structuredContent?.code:null,requests:linesSince(install.events,before)};
 };

 test('eval_record_dir_must_be_absolute_owned_and_private',async()=>{
  const dir=join(S,'r1'),real=await privateDir(join(S,'r1-real'));
  const bridge=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:dir});
  try{
   const refused={code:'replay_record_dir_refused',requests:[]};
   expect(await attempt(bridge.client,resolveRead)).toEqual(refused);
   await symlink(real,dir);
   expect(await attempt(bridge.client,resolveRead)).toEqual(refused);
   expect(readdirSync(real)).toEqual([]);
   await rm(dir);await mkdir(dir,{mode:0o750});await chmod(dir,0o750);
   expect(await attempt(bridge.client,resolveRead)).toEqual(refused);
   await chmod(dir,0o700);await writeFile(join(S,'r1-file'),'');
   if(rootGivesAway){
    await chown(dir,65534,65534);
    expect(await attempt(bridge.client,resolveRead)).toEqual(refused);
    await chown(dir,0,0);
   }
   expect(readdirSync(dir)).toEqual([]);
   const recorded=await attempt(bridge.client,resolveRead);
   expect(recorded.code).toBeNull();expect(recorded.requests).toHaveLength(1);
   expect(recordFiles(dir)).toEqual(['000001-academy_student_get.json']);
  }finally{await bridge.close();}
  for(const value of ['relative-record',join(S,'r1-file'),dir+'/','']){
   const other=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:value});
   try{expect({value,...await attempt(other.client,resolveRead)}).toEqual({value,code:'replay_record_dir_refused',requests:[]});}
   finally{await other.close();}
  }
 },60000);

 test('eval_record_writes_one_file_per_call_with_its_six_members',async()=>{
  const dir=await newRecord(),reads=[resolveRead,cismRead];
  const bridge=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:dir});
  const answers:any[]=[];
  try{for(const read of reads)answers.push(await bridge.client.callTool({name:read.tool,arguments:read.arguments}));}
  finally{await bridge.close();}
  expect(recordFiles(dir)).toEqual(['000001-academy_student_get.json','000002-academy_cism_get.json']);
  recordFiles(dir).forEach((name,i)=>{
   const path=join(dir,name),record=JSON.parse(readFileSync(path,'utf8'));
   expect(modeOf(path)).toBe(0o600);
   expect(Object.keys(record)).toEqual(['tool','arguments','answer','observedAt','durationMs','answerBytes']);
   expect(record.tool).toBe(reads[i]!.tool);
   expect(JSON.stringify(record.arguments)).toBe(canonicalJson(reads[i]!.arguments));
   expect(answers[i].isError).toBeFalsy();
   expect(record.answer).toEqual(answers[i]);
   expect(record.answerBytes).toBe(Buffer.byteLength(JSON.stringify(record.answer),'utf8'));
   expect(Number.isSafeInteger(record.durationMs)&&record.durationMs>=0).toBe(true);
   expect(new Date(record.observedAt).toISOString()).toBe(record.observedAt);
  });
  expect(JSON.parse(readFileSync(join(dir,'release.json'),'utf8'))).toEqual({generation:install.generation,surfaceSha256:install.surfaceSha256});
  expect(modeOf(join(dir,'release.json'))).toBe(0o600);
  expect(readdirSync(dir).sort()).toEqual(['000001-academy_student_get.json','000002-academy_cism_get.json','release.json']);
 },60000);

 test('eval_record_refuses_an_unpinned_release',async()=>{
  const unpinned=await makeInstall(join(S,'install-unpinned'),{surface:false});
  const check=async()=>{
   const dir=await newRecord(),bridge=await connectBridge(unpinned,{ACADEMY_MCP_RECORD_DIR:dir});
   try{
    const before=sizeOf(unpinned.events);
    const result:any=await bridge.client.callTool({name:resolveRead.tool,arguments:resolveRead.arguments});
    expect(result.structuredContent?.code).toBe('replay_release_unpinned');
    expect(linesSince(unpinned.events,before)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
   }finally{await bridge.close();}
  };
  await check();
  // The legacy path: no pointer, so no pinned surface.
  await rm(join(unpinned.base,'release.json'));
  await check();
 },60000);

 test('eval_record_closed_list_is_the_fifteen_read_tools_of_the_surface',()=>{
  // ER-R1 / R26: 15 recordable reads; no review, save or PC PDF write; the surface holds every one of them.
  const surface=(JSON.parse(surfaceBytes()).tools as {name:string}[]).map(t=>t.name);
  expect(recordedTools).toHaveLength(15);
  expect(recordedTools.every(t=>surface.includes(t)&&/_get$|_identity$/.test(t)&&!pcPdfTools.includes(t))).toBe(true);
  expect(surface.filter(t=>/_(review|save)$/.test(t))).toHaveLength(8);
  for(const tool of [...surface.filter(t=>/_(review|save)$/.test(t)),...pcPdfTools])expect({tool,recordable:recordable(tool,{})}).toEqual({tool,recordable:false});
  for(const tool of recordedTools)expect({tool,recordable:recordable(tool,{})}).toEqual({tool,recordable:true});
  expect(recordable('academy_book_report_get',{renderPdf:true})).toBe(false);
  expect(recordable('academy_book_report_get',{outputPath:'x.pdf'})).toBe(false);
  expect(recordable('academy_official_report_get',{renderPdf:true})).toBe(false);
  expect(recordable('academy_official_report_get',{outputPath:'x.pdf'})).toBe(false);
  expect(recordable('academy_textbook_catalog_get',{downloadDocumentRef:'a'.repeat(64)})).toBe(false);
 });

 test('eval_record_refuses_tools_off_the_closed_list',async()=>{
  const dir=await newRecord(),bridge=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:dir});
  const receipts=()=>readdirSync(join(install.base,'receipts')).length;
  const before={events:sizeOf(install.events),lms:sizeOf(install.lms),receipts:receipts()};
  try{
   for(const name of ['academy_dailyrecord_review','academy_dailyrecord_save','academy_cism_weekly_review','academy_cism_weekly_save',
    'academy_clinic_paper_review','academy_clinic_paper_save','academy_exam_paper_review','academy_exam_paper_save',
    'academy_official_report_pdf_get','academy_paper_print_pdf_get','academy_book_report_pdf_get','academy_capabilities','academy_invented_tool']){
    const result:any=await bridge.client.callTool({name,arguments:{}});
    expect({name,code:result.structuredContent?.code}).toEqual({name,code:'eval_tool_not_recordable'});
   }
   // A textbook catalog read that downloads a document (a PDF write) is off the list, with or without a query.
   for(const extra of [{},{query:'Invented'}]){
    const result:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{...extra,downloadDocumentRef:'a'.repeat(64)}});
    expect({extra,code:result.structuredContent?.code}).toEqual({extra,code:'eval_tool_not_recordable'});
   }
  }finally{await bridge.close();}
  expect({events:sizeOf(install.events),lms:sizeOf(install.lms),receipts:receipts()}).toEqual(before);
  expect(readdirSync(dir)).toEqual([]);
 },60000);

 test('eval_record_keys_the_recording_by_generation_and_surface',async()=>{
  const dir=await newRecord(),bridge=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:dir});
  try{
   for(const release of [{generation:'another-generation',surfaceSha256:install.surfaceSha256},{generation:install.generation,surfaceSha256:'0'.repeat(64)},
    {generation:install.generation}]){
    await writeFile(join(dir,'release.json'),JSON.stringify(release),{mode:0o600});
    const result=await attempt(bridge.client,resolveRead);
    expect({release,...result}).toEqual({release,code:'replay_release_mismatch',requests:[]});
    expect(recordFiles(dir)).toEqual([]);
   }
   await rm(join(dir,'release.json'));
   const recorded=await attempt(bridge.client,resolveRead);
   expect(recorded.code).toBeNull();
   expect(recordFiles(dir)).toEqual(['000001-academy_student_get.json']);
   expect(JSON.parse(readFileSync(join(dir,'release.json'),'utf8'))).toEqual({generation:install.generation,surfaceSha256:install.surfaceSha256});
   expect((await attempt(bridge.client,cismRead)).code).toBeNull();
   expect(recordFiles(dir)).toEqual(['000001-academy_student_get.json','000002-academy_cism_get.json']);
  }finally{await bridge.close();}
 },60000);
});

describe('the recording driver',()=>{
 test('eval_record_task_declaring_an_unrecordable_tool_is_refused',async()=>{
  for(const read of [{tool:'academy_dailyrecord_save',arguments:{}},{tool:'academy_dailyrecord_review',arguments:{}},
   {tool:'academy_textbook_catalog_get',arguments:{downloadDocumentRef:'a'.repeat(64)}},{tool:'academy_paper_print_pdf_get',arguments:{}},
   {tool:'academy_book_report_pdf_get',arguments:{}},{tool:'academy_official_report_pdf_get',arguments:{}}]){
   const dir=await newRecord(),before=sizeOf(install.events);
   const run=driver(args(await tasksOf(task('a-first',[resolveRead]),task('b-second',[read])),dir));
   expect({tool:read.tool,exitCode:run.exitCode,stderr:run.stderr}).toEqual({tool:read.tool,exitCode:1,stderr:'eval_tool_not_recordable\n'});
   expect(linesSince(install.events,before)).toEqual([]);
   expect(readdirSync(dir)).toEqual([]);
  }
 },60000);

 test('eval_record_sends_exactly_the_declared_reads_serialized',async()=>{
  const dir=await newRecord(),first=recordedReads.slice(1,4),second=recordedReads.slice(4,6);
  const run=driver(args(await tasksOf(task('t1',first),task('t2',second)),dir));
  expect(run.stderr).toBe('');expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual({status:'ok',tasks:2,reads:5,edu:0});
  const files=recordFiles(dir);
  expect(files.map(f=>f.slice(0,6))).toEqual(['000001','000002','000003','000004','000005']);
  expect(files.map(f=>{const r=JSON.parse(readFileSync(join(dir,f),'utf8'));return [r.tool,JSON.stringify(r.arguments)];}))
   .toEqual([...first,...second].map(r=>[r.tool,canonicalJson(r.arguments)]));
  expect(readdirSync(join(dir,'memory-store'))).toEqual(['invented-memory.json']);
  expect(readFileSync(join(dir,'edu-lessons','days','20400105','STATE.md'),'utf8')).toContain('status: CLOSED');
  for(const path of [join(dir,'memory-store'),join(dir,'edu-lessons'),join(dir,'edu-lessons','days')])expect(modeOf(path)).toBe(0o700);
  for(const path of [join(dir,'memory-store','invented-memory.json'),join(dir,'edu-lessons','AGENTS.md')])expect(modeOf(path)).toBe(0o600);
  // One call at a time: a stand-in bridge that answers after 150 ms logs every arrival and answer.
  const fake=await fakeInstall(),log=join(S,'fake-serial.log');await writeFile(log,'');
  const reads=[resolveRead,cismRead,scheduleRead];
  const serial=driver(args(await tasksOf(task('t1',reads.slice(0,2)),task('t2',reads.slice(2))),await newRecord(),{install:fake}),outside,{EVAL_FAKE_LOG:log});
  expect(serial.exitCode).toBe(0);
  expect(readFileSync(log,'utf8').split('\n').filter(Boolean)).toEqual(reads.flatMap(r=>[`arrive ${r.tool} ${canonicalJson(r.arguments)}`,`answer ${r.tool}`]));
 },120000);

 test('eval_record_voids_on_busy_or_an_undeclared_refusal',async()=>{
  const dir=await newRecord(),before=sizeOf(install.events);
  const run=driver(args(await tasksOf(task('t1',[resolveRead,invalidRead,cismRead]),task('t2',[scheduleRead])),dir));
  expect(run.exitCode).toBe(1);
  expect(JSON.parse(readFileSync(join(dir,'VOID.json'),'utf8'))).toEqual({task:'t1',tool:'academy_item_info_get',code:'tool_input_invalid'});
  expect(modeOf(join(dir,'VOID.json'))).toBe(0o600);
  expect(recordFiles(dir)).toEqual(['000001-academy_student_get.json','000002-academy_item_info_get.json']);
  expect(tools(linesSince(install.events,before))).toEqual(['academy_student_get']);
  const replay=Bun.spawnSync([process.execPath,'--preload',denyPreload,replayScript,'--record',dir,'--install',install.base],{stdout:'pipe',stderr:'pipe',env});
  expect({exitCode:replay.exitCode,stderr:replay.stderr.toString()}).toEqual({exitCode:1,stderr:'replay_recording_void\n'});
  // A declared refusal is recorded and the run goes on.
  const declared=await newRecord();
  const ok=driver(args(await tasksOf(task('t1',[resolveRead,{...invalidRead,expectedRefusal:'tool_input_invalid'},cismRead]),task('t2',[scheduleRead])),declared));
  expect(ok.exitCode).toBe(0);expect(existsSync(join(declared,'VOID.json'))).toBe(false);
  expect(recordFiles(declared)).toHaveLength(4);
  // owner_account_busy voids even when declared.
  const busy=await newRecord();
  await writeFile(install.busy,'');
  try{
   const voided=driver(args(await tasksOf(task('t1',[{...resolveRead,expectedRefusal:'owner_account_busy'},cismRead])),busy));
   expect(voided.exitCode).toBe(1);
   expect(JSON.parse(readFileSync(join(busy,'VOID.json'),'utf8'))).toEqual({task:'t1',tool:'academy_student_get',code:'owner_account_busy'});
   expect(recordFiles(busy)).toEqual(['000001-academy_student_get.json']);
  }finally{await rm(install.busy,{force:true});}
 },120000);

 test('eval_record_edu_argv_reads_the_store_first_and_never_captures',async()=>{
  const dir=await newRecord(),start=callLines().length;
  const day=['lesson','day','2040-01-05'],record=['lesson','record','2040-01-05','77001','--exact'];
  const run=driver(args(await tasksOf(task('t1',[resolveRead],[day,record])),dir));
  expect(run.stderr).toBe('');expect(run.exitCode).toBe(0);
  const lines=callLines().slice(start);
  const search=`ont ${JSON.stringify(['--store',store,'search'])} ${JSON.stringify({object_type:'lesson_day',where:{eq:['lesson_date','2040-01-05']},limit:1})}`;
  // The store is read for every argv before any request, and again just before each run; edu runs with --config.
  expect(lines).toEqual([search,search,search,`edu ${JSON.stringify(['--config',eduConfig,...day])}`,search,`edu ${JSON.stringify(['--config',eduConfig,...record])}`]);
  expect(readdirSync(join(dir,'edu')).sort()).toEqual(['000002.json','000003.json']);
  expect(modeOf(join(dir,'edu'))).toBe(0o700);
  const kept=JSON.parse(readFileSync(join(dir,'edu','000002.json'),'utf8'));
  expect(Object.keys(kept)).toEqual(['argv','stdout','exitCode']);
  expect(kept).toEqual({argv:day,stdout:JSON.stringify({status:'ok',date:'2040-01-05',rows:1})+'\n| invented | table |\n',exitCode:0});
  expect(modeOf(join(dir,'edu','000003.json'))).toBe(0o600);
  // A date the store does not hold is refused before any request, and edu never runs (so it never captures).
  const missing=await newRecord(),before={calls:callLines().length,events:sizeOf(install.events)};
  const miss=driver(args(await tasksOf(task('t1',[resolveRead],[['lesson','day','2040-01-04']])),missing));
  expect({exitCode:miss.exitCode,stderr:miss.stderr}).toEqual({exitCode:1,stderr:'replay_miss\n'});
  expect(callLines().slice(before.calls).filter(l=>l.startsWith('edu '))).toEqual([]);
  expect(linesSince(install.events,before.events)).toEqual([]);expect(readdirSync(missing)).toEqual([]);
  // --refresh, --config and the other verbs are not recordable; nothing runs.
  for(const argv of [['lesson','day','2040-01-05','--refresh'],['--config','/invented/lesson.json','lesson','day','2040-01-05'],['lesson','record','2040-01-05','77001','--refresh'],
   ['lesson','history','77001'],['lesson','refresh','2040-01-05'],['edu','lesson','day','2040-01-05'],['lesson','day','2040-01-05','--config','/x']]){
   const target=await newRecord(),mark=callLines().length;
   const refused=driver(args(await tasksOf(task('t1',[resolveRead],[argv])),target));
   expect({argv,exitCode:refused.exitCode,stderr:refused.stderr}).toEqual({argv,exitCode:1,stderr:'eval_edu_argv_not_recordable\n'});
   expect(callLines().slice(mark)).toEqual([]);
  }
 },120000);

 test('eval_record_effects_on_owner_stores_are_only_the_listed_ones',async()=>{
  const dir=await newRecord(),tasksDir=await tasksOf(task('t1',recordedReads.slice(0,6),[['lesson','day','2040-01-05']]),task('t2',recordedReads.slice(6)));
  const before=snapshot(S);
  const run=driver(args(tasksDir,dir));
  expect(run.stderr).toBe('');expect(run.exitCode).toBe(0);
  const after=snapshot(S);
  const changed=[...after].filter(([path,hash])=>before.get(path)!==hash).map(([path])=>path.slice(S.length+1));
  const gone=[...before.keys()].filter(path=>!after.has(path));
  expect(gone).toEqual([]);
  const recordPrefix=dir.slice(S.length+1)+'/';
  const listed=(path:string)=>path.startsWith(recordPrefix)
   ||/^install\/receipts\/[0-9a-f-]{36}-(dispatch|result|failure)\.json$/.test(path)
   ||path==='edu-store/lesson-runs.jsonl'
   // The fixtures' and stand-ins' own logs.
   ||['install/events.txt','install/lms.txt','bin/calls.log'].includes(path);
  expect(changed.filter(path=>!listed(path))).toEqual([]);
  expect(changed).toContain('edu-store/lesson-runs.jsonl');
  // No save and no review was called, and every result receipt counts no LMS write.
  expect(readFileSync(install.events,'utf8').split('\n').filter(l=>/ academy_[a-z0-9_]+_(save|review) /.test(l))).toEqual([]);
  // The bridge's own academy_runtime_identity receipt (status identity_observed) counts no count member: it reaches no endpoint.
  for(const path of changed.filter(p=>/-result\.json$/.test(p))){
   const receipt=JSON.parse(readFileSync(join(S,path),'utf8'));
   if(receipt.status==='identity_observed')expect({endpoint:receipt.endpoint,academyWrites:receipt.academyWrites}).toEqual({endpoint:null,academyWrites:undefined});
   else expect(receipt.academyWrites).toBe(0);
  }
 },180000);

 test('eval_record_lesson_window_refuses_before_each_call_and_each_edu_run',async()=>{
  // The Seoul clock: a weekday afternoon refuses before anything.
  const early=await newRecord(),before=sizeOf(install.events);
  const refused=driver(args(await tasksOf(task('t1',[resolveRead])),early),inside);
  expect({exitCode:refused.exitCode,stderr:refused.stderr}).toEqual({exitCode:1,stderr:'lesson_window\n'});
  expect(linesSince(install.events,before)).toEqual([]);expect(readdirSync(early)).toEqual([]);
  // A day file of today that is not CLOSED opens the window mid-run: the next call is not sent.
  const fake=await fakeInstall(),log=join(S,'fake-window.log');await writeFile(log,'');
  const tree=await eduTree('edu-lessons-mid'),dayFile=join(tree,'days','20400107','STATE.md'),mid=await newRecord();
  const midRun=driver(args(await tasksOf(task('t1',[resolveRead,cismRead])),mid,{install:fake,eduLessons:tree}),outside,{EVAL_FAKE_LOG:log,EVAL_FAKE_DAY_FILE:dayFile});
  expect({exitCode:midRun.exitCode,stderr:midRun.stderr}).toEqual({exitCode:1,stderr:'lesson_window\n'});
  expect(readFileSync(log,'utf8').split('\n').filter(Boolean)).toEqual([`arrive academy_student_get ${canonicalJson(resolveRead.arguments)}`,'answer academy_student_get']);
  expect(JSON.parse(readFileSync(join(mid,'VOID.json'),'utf8'))).toEqual({task:'t1',tool:'academy_cism_get',code:'lesson_window'});
  // And before each edu run: the first run opens the day; the second is not run.
  const eduTreeD=await eduTree('edu-lessons-edu'),eduRecord=await newRecord(),mark=callLines().length;
  await writeFile(join(bin,'after-edu'),join(eduTreeD,'days','20400107','STATE.md'));
  try{
   const run=driver(args(await tasksOf(task('t1',[],[['lesson','day','2040-01-05'],['lesson','record','2040-01-05','77001']])),eduRecord,{eduLessons:eduTreeD}));
   expect({exitCode:run.exitCode,stderr:run.stderr}).toEqual({exitCode:1,stderr:'lesson_window\n'});
  }finally{await rm(join(bin,'after-edu'),{force:true});}
  expect(callLines().slice(mark).filter(l=>l.startsWith('edu '))).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(eduRecord,'VOID.json'),'utf8'))).toEqual({task:'t1',tool:'edu',code:'lesson_window'});
 },120000);

 test('eval_record_lesson_window_reads_the_day_file_status_and_the_seoul_clock',async()=>{
  expect(realEduLessons).toBe('/root/workspace/work/edu-lessons');
  expect(readFileSync(recordScript,'utf8')).toContain('const roots=[o.eduLessons,realEduLessons];');
  // Seoul is UTC+9: Friday 2040-01-06 13:00 to 22:30 refuses; Saturday never does with no day file.
  const at=(iso:string)=>lessonWindowRefuses(Date.parse(iso),[join(S,'no-tree')]);
  expect(seoulTime(Date.parse('2040-01-06T15:30:00Z'))).toEqual({date:'20400107',weekday:6,minutes:30});
  expect([at('2040-01-06T03:59:59Z'),at('2040-01-06T04:00:00Z'),at('2040-01-06T13:29:59Z'),at('2040-01-06T13:30:00Z'),at('2040-01-07T05:00:00Z'),at('2040-01-02T04:00:00Z')])
   .toEqual([false,true,true,false,false,true]);
  const tree=await eduTree('edu-lessons-status'),day=join(tree,'days','20400107');
  await mkdir(day,{recursive:true});
  const file=join(day,'STATE.md');
  const cases:[string,boolean][]=[['---\nstatus: CLOSED\n---\n',false],['---\nstatus: "CLOSED"\n---\n',false],['---\nstatus: PLANNED\n---\n',true],
   ['---\nstatus: ACTIVE\n---\n',true],['---\ntitle: invented\n---\nstatus: CLOSED\n',true],['status: CLOSED\n',true],['',true]];
  for(const [body,refuses] of cases){
   await writeFile(file,body);
   expect({body,refuses:dayFileRefuses(file),window:lessonWindowRefuses(Date.parse(outside),[tree])}).toEqual({body,refuses,window:refuses});
  }
  // A day file that exists and cannot be read refuses.
  await rm(file);await mkdir(file);
  expect(dayFileRefuses(file)).toBe(true);
  // The driver reads the day file of the copy's source.
  await rm(file,{recursive:true});await writeFile(file,'---\nstatus: PLANNED\n---\n');
  const planned=await newRecord();
  const run=driver(args(await tasksOf(task('t1',[resolveRead])),planned,{eduLessons:tree}));
  expect({exitCode:run.exitCode,stderr:run.stderr}).toEqual({exitCode:1,stderr:'lesson_window\n'});
  expect(readdirSync(planned)).toEqual([]);
  await writeFile(file,'---\nstatus: CLOSED\n---\n');
  const closed=driver(args(await tasksOf(task('t1',[resolveRead])),await newRecord(),{eduLessons:tree}));
  expect(closed.exitCode).toBe(0);
 },120000);

 test('eval_private_dirs_outside_a_work_tree_driver',async()=>{
  const inTree=join(moduleRoot,'tests');
  const refused=driver(args(inTree,await newRecord()));
  expect({exitCode:refused.exitCode,stderr:refused.stderr}).toEqual({exitCode:1,stderr:'eval_private_dir_refused\n'});
  const repo=join(S,'invented-repo');
  expect(Bun.spawnSync(['git','init','-q',repo],{env}).exitCode).toBe(0);
  const inRepo=await privateDir(join(repo,'record'));
  const tasksDir=await tasksOf(task('t1',[resolveRead]));
  const record=driver(args(tasksDir,inRepo));
  expect({exitCode:record.exitCode,stderr:record.stderr}).toEqual({exitCode:1,stderr:'eval_private_dir_refused\n'});
  expect(readdirSync(inRepo)).toEqual([]);
  const tasksInRepo=join(repo,'tasks');await writeTasks(tasksInRepo,[task('t1',[resolveRead])]);
  expect(driver(args(tasksInRepo,await newRecord())).stderr).toBe('eval_private_dir_refused\n');
  // The same fixtures outside a work tree are recorded.
  expect(driver(args(tasksDir,await newRecord())).exitCode).toBe(0);
 },60000);
});

describe('R13 for the recorder and the replay server',()=>{
 test('eval_record_replay_and_runner_send_no_write_request',async()=>{
  const dir=await newRecord(),lmsBefore=sizeOf(install.lms);
  const run=driver(args(await tasksOf(task('t1',recordedReads)),dir));
  expect(run.stderr).toBe('');expect(run.exitCode).toBe(0);
  const lms=linesSince(install.lms,lmsBefore);
  expect(lms.length).toBeGreaterThan(0);
  expect(lms.filter(line=>!line.startsWith('read '))).toEqual([]);
  expect(new Set(recordFiles(dir).map(f=>f.slice(7,-5)))).toEqual(new Set(recordedReads.map(r=>r.tool)));
  // The replay of that recording sends no request: no endpoint is started and the network guard sees nothing.
  const before={events:sizeOf(install.events),lms:sizeOf(install.lms)};
  const transport=new StdioClientTransport({command:process.execPath,args:['--preload',denyPreload,replayScript,'--record',dir,'--install',install.base],
   env:{PATH:'/usr/bin:/bin',HOME:home},stderr:'pipe'});
  let stderr='';transport.stderr?.on('data',(chunk:Buffer)=>{stderr+=chunk.toString();});
  const client=new Client({name:'fictional-eval-client',version:'1.0.0'});
  await client.connect(transport);
  try{
   for(const [i,read] of recordedReads.entries()){
    const answer:any=await client.callTool({name:read.tool,arguments:read.arguments});
    const recorded=JSON.parse(readFileSync(join(dir,recordFiles(dir)[i]!),'utf8'));
    expect({tool:read.tool,answer}).toEqual({tool:read.tool,answer:recorded.answer});
   }
  }finally{await client.close();await transport.close();}
  expect({events:sizeOf(install.events),lms:sizeOf(install.lms)}).toEqual(before);
  expect(stderr).not.toContain('verification_outbound_network_attempt_blocked');
 },180000);
});
