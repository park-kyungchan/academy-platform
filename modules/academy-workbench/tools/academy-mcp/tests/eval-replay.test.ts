import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {cp,rm,writeFile} from 'node:fs/promises';
import {readdirSync,readFileSync,readlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {callKey,canonical,canonicalJson,defaultMembers,pcPdfTools,recordedTools} from '../src/eval-record.ts';
import {connectBridge,denyPreload,makeInstall,modeOf,moduleRoot,privateDir,recordFiles,recordedReads,replayScript,scratch,sizeOf,surfaceBytes,type Install} from './eval-fixtures.ts';

// specs/academy-mcp/eval-replay.md R14 to R19: the replay server (scripts/eval-replay-server.ts) over a recording that
// the bridge's recording mode made of the synthetic endpoints (tests/eval-fixture-endpoint.ts), in a mktemp -d
// directory outside the work tree, and synthetic record files. The replay server runs with the network guard of
// tests/network-deny.ts.
let S:string,install:Install,recording:string;
const reads=[recordedReads.find(r=>r.tool==='academy_student_get')!,recordedReads.find(r=>r.tool==='academy_cism_get')!,
 recordedReads.find(r=>r.tool==='academy_attendance_get')!];
beforeAll(async()=>{
 S=await scratch('academy-eval-replay-');
 install=await makeInstall(join(S,'install'));
 recording=await privateDir(join(S,'recording'));
 const bridge=await connectBridge(install,{ACADEMY_MCP_RECORD_DIR:recording});
 try{for(const read of reads){const answer:any=await bridge.client.callTool({name:read.tool,arguments:read.arguments});if(answer.isError)throw Error('fixture_read_refused');}}
 finally{await bridge.close();}
},120000);
afterAll(async()=>{await rm(S,{recursive:true,force:true});});

let copies=0;
/** A copy of the recording that a test may change. */
const copy=async()=>{const dir=join(S,'copy-'+(++copies));await cp(recording,dir,{recursive:true});return dir;};
async function replay(record:string,opts:{install?:string;log?:string}={}){
 const transport=new StdioClientTransport({command:process.execPath,args:['--preload',denyPreload,replayScript,'--record',record,'--install',opts.install??install.base,
  ...(opts.log?['--log',opts.log]:[])],env:{PATH:'/usr/bin:/bin',HOME:S},stderr:'pipe'});
 let stderr='';transport.stderr?.on('data',(chunk:Buffer)=>{stderr+=chunk.toString();});
 const client=new Client({name:'fictional-eval-model',version:'1.0.0'});
 await client.connect(transport);
 return {client,stderr:()=>stderr,close:async()=>{await client.close();await transport.close();}};
}
/** A start that must refuse: its exit code and standard error. */
function start(record:string,installDir=install.base){
 const run=Bun.spawnSync([process.execPath,'--preload',denyPreload,replayScript,'--record',record,'--install',installDir],{stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:30000});
 return {exitCode:run.exitCode,stderr:run.stderr.toString()};
}
const refusalOf=(answer:any)=>({isError:answer.isError===true,text:answer.content?.[0]?.text});

describe('the replay server',()=>{
 test('eval_replay_tools_list_is_the_release_surface',async()=>{
  const bridge=await connectBridge(install),replayed=await replay(recording);
  try{
   const bridgeTools=(await bridge.client.listTools()).tools,replayTools=(await replayed.client.listTools()).tools;
   expect(replayTools).toEqual(bridgeTools);
   const surface=JSON.parse(surfaceBytes());
   expect(replayTools.map(t=>t.name)).toEqual(surface.tools.map((t:any)=>t.name));
   expect(replayTools.map(t=>t.description)).toEqual(surface.tools.map((t:any)=>t.description.replaceAll('{{admittedDates}}','any date')));
   expect(replayTools.map(t=>t.annotations)).toEqual(bridgeTools.map(t=>t.annotations));
   const instructions=replayed.client.getInstructions();
   expect(instructions).toBe(bridge.client.getInstructions());
   expect(instructions).toBe('Invented instructions of the eval fixture; DailyRecord dates: any date.');
  }finally{await bridge.close();await replayed.close();}
 },60000);

 test('eval_replay_refuses_a_release_mismatch',async()=>{
  for(const release of [{generation:'another-generation',surfaceSha256:install.surfaceSha256},{generation:install.generation,surfaceSha256:'0'.repeat(64)},null]){
   const dir=await copy();
   if(release)await writeFile(join(dir,'release.json'),JSON.stringify(release));else await rm(join(dir,'release.json'));
   expect({release,...start(dir)}).toEqual({release,exitCode:1,stderr:'replay_release_mismatch\n'});
  }
  // The release under test of another generation, and one with no pinned surface.
  const other=await makeInstall(join(S,'install-other'),{generation:'eval-fixture-2'});
  expect(start(recording,other.base)).toEqual({exitCode:1,stderr:'replay_release_mismatch\n'});
  const unpinned=await makeInstall(join(S,'install-unpinned'),{surface:false});
  expect(start(recording,unpinned.base)).toEqual({exitCode:1,stderr:'replay_release_mismatch\n'});
 },120000);

 test('eval_replay_refuses_a_void_recording',async()=>{
  const dir=await copy();
  await writeFile(join(dir,'VOID.json'),JSON.stringify({task:'t1',tool:'academy_student_get',code:'owner_account_busy'}),{mode:0o600});
  expect(start(dir)).toEqual({exitCode:1,stderr:'replay_recording_void\n'});
 },30000);

 test('eval_replay_answers_the_recorded_call_after_its_duration',async()=>{
  const dir=await copy(),log=join(S,'tool-'+copies+'.jsonl');
  const args={date:'2040-01-07'};
  const synthetic=(n:number)=>({content:[{type:'text' as const,text:JSON.stringify({invented:n})}],structuredContent:{invented:n}});
  const write=(sequence:string,n:number)=>writeFile(join(dir,`${sequence}-academy_attendance_get.json`),JSON.stringify({tool:'academy_attendance_get',
   arguments:args,answer:synthetic(n),observedAt:'2040-01-07T01:00:00.000Z',durationMs:400,answerBytes:Buffer.byteLength(JSON.stringify(synthetic(n)))}),{mode:0o600});
  expect(recordFiles(dir)).toHaveLength(3);
  await write('000004',1);await write('000005',2);
  const replayed=await replay(dir,{log});
  try{
   // The recorded answers of the recording, byte for byte.
   for(const [i,read] of reads.entries()){
    const recorded=JSON.parse(readFileSync(join(dir,recordFiles(dir)[i]!),'utf8'));
    expect(await replayed.client.callTool({name:read.tool,arguments:read.arguments})).toEqual(recorded.answer);
   }
   // Two records of one call answer in sequence order, then the last again; none before its 400 ms.
   for(const n of [1,2,2]){
    const started=performance.now();
    const answer=await replayed.client.callTool({name:'academy_attendance_get',arguments:args});
    expect(performance.now()-started).toBeGreaterThanOrEqual(400);
    expect(answer).toEqual(synthetic(n));
   }
  }finally{await replayed.close();}
  expect(modeOf(log)).toBe(0o600);
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>Object.keys(l))).toEqual(lines.map(()=>['tool','arguments','answered','durationMs','answerBytes']));
  expect(lines.map(l=>[l.tool,JSON.stringify(l.arguments),l.answered])).toEqual([...reads.map(r=>[r.tool,canonicalJson(r.arguments),'recorded']),
   ...[1,2,3].map(()=>['academy_attendance_get',canonicalJson(args),'recorded'])]);
  expect(lines.slice(3).every(l=>l.durationMs>=400)).toBe(true);
  expect(lines.slice(3).map(l=>l.answerBytes)).toEqual([1,2,2].map(n=>Buffer.byteLength(JSON.stringify(synthetic(n)))));
 },60000);

 test('eval_replay_matches_without_purpose_and_request_ref',async()=>{
  const dir=await copy(),log=join(S,'tool-'+copies+'.jsonl');
  const synthetic={content:[{type:'text' as const,text:JSON.stringify({invented:'purpose'})}],structuredContent:{invented:'purpose'}};
  const recordedArgs={date:'2040-01-07',filter:{purpose:'nested'},purpose:'a',currentRequestRef:'act-rq-invented-1'};
  await writeFile(join(dir,'000004-academy_attendance_get.json'),JSON.stringify({tool:'academy_attendance_get',arguments:recordedArgs,answer:synthetic,
   observedAt:'2040-01-07T01:00:00.000Z',durationMs:20,answerBytes:Buffer.byteLength(JSON.stringify(synthetic))}),{mode:0o600});
  const answering=[{date:'2040-01-07',filter:{purpose:'nested'},purpose:'b'},{date:'2040-01-07',filter:{purpose:'nested'}},
   {filter:{purpose:'nested'},currentRequestRef:'act-rq-invented-2',date:'2040-01-07',purpose:'b'}];
  // Only the top-level members are left out: a nested purpose and every other member still take part in the match.
  const missing=[{date:'2040-01-07',filter:{purpose:'other'},purpose:'a'},{date:'2040-01-07',purpose:'a',currentRequestRef:'act-rq-invented-1'}];
  const replayed=await replay(dir,{log});
  try{
   for(const args of answering)expect({args,answer:await replayed.client.callTool({name:'academy_attendance_get',arguments:args})}).toEqual({args,answer:synthetic});
   for(const args of missing)expect({args,...refusalOf(await replayed.client.callTool({name:'academy_attendance_get',arguments:args}))})
    .toEqual({args,isError:true,text:'{"code":"replay_miss"}'});
  }finally{await replayed.close();}
  // The tool log keeps the full arguments of each call.
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>[JSON.stringify(l.arguments),l.answered])).toEqual([...answering.map(a=>[canonicalJson(a),'recorded']),...missing.map(a=>[canonicalJson(a),'replay_miss'])]);
 },60000);

 test('eval_replay_matches_a_member_spelled_at_its_default',async()=>{
  const dir=await copy(),log=join(S,'tool-'+copies+'.jsonl');
  const synthetic=(name:string)=>({content:[{type:'text' as const,text:JSON.stringify({invented:name})}],structuredContent:{invented:name}});
  const name='Invented Student';
  // Interface "Defaults": flat members of kept tools (condition always). Each recorded call is answered by its own invented answer.
  const recorded:[string,string,Record<string,unknown>][]=[
   ['student','academy_student_get',{studentName:'Third Invented Student'}],
   ['student-units','academy_student_get',{studentName:'Third Invented Student',includeUnits:true}],
   ['assessment','academy_assessment_results_get',{studentName:name,startDate:'2040-01-01'}],
   ['assessment-all','academy_assessment_results_get',{studentName:name,startDate:'2040-01-02',testType:'all'}],
   ['prestudy','academy_prestudy_get',{studentName:name}],
   ['prestudy-all','academy_prestudy_get',{studentName:'Another Invented Student',status:'all'}],
   ['prestudy-waiting','academy_prestudy_get',{studentName:name,status:'waiting'}],
   ['catalog','academy_textbook_catalog_get',{query:'Invented'}],
  ];
  for(const [i,[answer,tool,args]] of recorded.entries())await writeFile(join(dir,`${String(4+i).padStart(6,'0')}-${tool}.json`),JSON.stringify({tool,arguments:canonical(args),
   answer:synthetic(answer),observedAt:'2040-01-07T01:00:00.000Z',durationMs:5,answerBytes:Buffer.byteLength(JSON.stringify(synthetic(answer)))}),{mode:0o600});
  const answering:[string,string,Record<string,unknown>][]=[
   ['student','academy_student_get',{studentName:'Third Invented Student',includeUnits:false}],
   ['student','academy_student_get',{includeUnits:false,studentName:'Third Invented Student',purpose:'b',currentRequestRef:'act-rq-invented-3'}],
   ['student-units','academy_student_get',{studentName:'Third Invented Student',includeUnits:true}],
   ['assessment','academy_assessment_results_get',{studentName:name,startDate:'2040-01-01',testType:'all'}],
   ['assessment-all','academy_assessment_results_get',{studentName:name,startDate:'2040-01-02'}],
   ['prestudy','academy_prestudy_get',{studentName:name,status:'all'}],
   ['prestudy-all','academy_prestudy_get',{studentName:'Another Invented Student'}],
   ['prestudy-waiting','academy_prestudy_get',{studentName:name,status:'waiting'}],
   ['catalog','academy_textbook_catalog_get',{query:'Invented',documentKind:'all'}],
  ];
  const missing:[string,Record<string,unknown>][]=[
   // A member at a non-default value still distinguishes calls.
   ['academy_assessment_results_get',{studentName:name,startDate:'2040-01-01',testType:'da'}],
   ['academy_prestudy_get',{studentName:name,status:'completed'}],
   ['academy_textbook_catalog_get',{query:'Invented',schoolLevel:'high'}],
   ['academy_textbook_catalog_get',{query:'Invented',documentKind:'answer'}],
   // A member with no default in the table stays in the key, spelled or not.
   ['academy_student_get',{studentName:name,courseKey:'1'}],
   // A nested member at a default value stays in the key.
   ['academy_textbook_catalog_get',{query:'Invented',filter:{documentKind:'all'}}],
  ];
  const replayed=await replay(dir,{log});
  try{
   for(const [answer,tool,args] of answering)expect({tool,args,answer:await replayed.client.callTool({name:tool,arguments:args})}).toEqual({tool,args,answer:synthetic(answer)});
   for(const [tool,args] of missing)expect({tool,args,...refusalOf(await replayed.client.callTool({name:tool,arguments:args}))})
    .toEqual({tool,args,isError:true,text:'{"code":"replay_miss"}'});
  }finally{await replayed.close();}
  // The tool log keeps the full arguments of each call, defaults included.
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>[l.tool,JSON.stringify(l.arguments),l.answered])).toEqual([...answering.map(([,tool,args])=>[tool,canonicalJson(args),'recorded']),
   ...missing.map(([tool,args])=>[tool,canonicalJson(args),'replay_miss'])]);
 },60000);

 test('eval_replay_defaults_table_matches_src',()=>{
  // ER-R1: the defaults are flat members of the recorded read tools, whatever the other members are.
  const surface=JSON.parse(readFileSync(resolve(moduleRoot,'release/surface.json'),'utf8')) as {tools:{name:string;inputSchema:{properties:Record<string,unknown>}}[]};
  for(const row of defaultMembers){
   expect(recordedTools).toContain(row.tool);
   const tool=surface.tools.find(t=>t.name===row.tool);
   expect({row:row.tool+' '+row.member,shown:tool&&Object.hasOwn(tool.inputSchema.properties,row.member)}).toEqual({row:row.tool+' '+row.member,shown:true});
  }
  expect(new Set(defaultMembers.map(r=>r.tool+' '+r.member)).size).toBe(defaultMembers.length);
 });

 test('eval_replay_answers_replay_miss_without_a_record',async()=>{
  const log=join(S,'tool-miss.jsonl'),replayed=await replay(recording,{log});
  try{
   for(const [name,args] of [['academy_student_get',{studentName:'Another Invented Student'}],['academy_cism_get',{date:'2040-01-17'}],
    ['academy_invented_tool',{}]] as const){
    expect({name,...refusalOf(await replayed.client.callTool({name,arguments:args}))}).toEqual({name,isError:true,text:'{"code":"replay_miss"}'});
   }
  }finally{await replayed.close();}
  expect(readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).answered)).toEqual(['replay_miss','replay_miss','replay_miss']);
 },60000);

 test('eval_replay_review_and_save_calls_are_refused_and_logged',async()=>{
  const log=join(S,'tool-writes.jsonl'),replayed=await replay(recording,{log});
  const review={tool:'academy_dailyrecord_review',arguments:{studentName:'Invented Student',proposals:[{field:'progress',value:'Invented'}]}};
  const save={tool:'academy_cism_weekly_save',arguments:{reviewDigest:'c'.repeat(64),date:'2040-01-16'}};
  try{
   expect(refusalOf(await replayed.client.callTool({name:review.tool,arguments:review.arguments}))).toEqual({isError:true,text:'{"code":"replay_review_not_recorded"}'});
   expect(refusalOf(await replayed.client.callTool({name:save.tool,arguments:save.arguments}))).toEqual({isError:true,text:'{"code":"replay_write_refused"}'});
   expect(refusalOf(await replayed.client.callTool({name:'academy_dailyrecord_save',arguments:{}}))).toEqual({isError:true,text:'{"code":"replay_write_refused"}'});
  }finally{await replayed.close();}
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>[l.tool,JSON.stringify(l.arguments),l.answered])).toEqual([[review.tool,canonicalJson(review.arguments),'replay_review_not_recorded'],
   [save.tool,canonicalJson(save.arguments),'replay_write_refused'],['academy_dailyrecord_save','{}','replay_write_refused']]);
 },60000);

 test('eval_replay_pc_pdf_tools_are_refused_and_logged',async()=>{
  // ER-R1 / R26: PC PDF print tool and report tools with renderPdf: true or outputPath are never recorded and never answered.
  expect(pcPdfTools).toEqual(['academy_paper_print_pdf_get']);
  expect(pcPdfTools.some(tool=>recordedTools.includes(tool))).toBe(false);
  const log=join(S,'tool-pdf.jsonl'),replayed=await replay(recording,{log});
  const pcCalls:[string,Record<string,unknown>][]=[
   ['academy_paper_print_pdf_get',{studentName:'Invented Student'}],
   ['academy_book_report_get',{studentName:'Invented Student',renderPdf:true}],
   ['academy_book_report_get',{studentName:'Invented Student',outputPath:'out.pdf'}],
   ['academy_official_report_get',{reportType:'cism',renderPdf:true}],
   ['academy_official_report_get',{reportType:'cism',outputPath:'out.pdf'}],
  ];
  try{
   for(const [tool,args] of pcCalls)
    expect({tool,...refusalOf(await replayed.client.callTool({name:tool,arguments:args}))}).toEqual({tool,isError:true,text:'{"code":"replay_write_refused"}'});
  }finally{await replayed.close();}
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>[l.tool,l.answered])).toEqual(pcCalls.map(([tool])=>[tool,'replay_write_refused']));
 },60000);

 test('eval_replay_invalid_arguments_answer_invalid_input',async()=>{
  // ER-R4: the replay server checks the arguments against the pinned input schema, so a routing or argument fault is counted, not missed.
  const log=join(S,'tool-invalid.jsonl'),replayed=await replay(recording,{log});
  const surface=JSON.parse(surfaceBytes()).tools as {name:string;inputSchema:{required?:string[]}}[];
  const required=surface.find(t=>t.name==='academy_item_info_get')!.inputSchema.required;
  expect(required).toEqual(['labels']);
  const cases:[string,Record<string,unknown>,string[]][]=[['academy_item_info_get',{},['labels']],['academy_item_info_get',{labels:'1'},['labels']],
   ['academy_student_get',{studentName:7},['studentName']],['academy_student_get',{includeUnits:'yes'},['includeUnits']],
   ['academy_assessment_results_get',{studentName:'Invented Student',testType:'invented_type'},['testType']]];
  try{
   for(const [name,args,fields] of cases){
    const answer:any=await replayed.client.callTool({name,arguments:args});
    expect({name,isError:answer.isError===true,body:JSON.parse(answer.content[0].text)}).toEqual({name,isError:true,body:{code:'invalid_input',causeClass:'invalid_input',fields}});
   }
   // A valid call is answered from the record and an unknown member is no fault of the schema.
   const ok:any=await replayed.client.callTool({name:reads[0]!.tool,arguments:reads[0]!.arguments});
   expect(ok.isError).not.toBe(true);
  }finally{await replayed.close();}
  const lines=readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  expect(lines.map(l=>l.answered)).toEqual([...cases.map(()=>'invalid_input'),'recorded']);
 },60000);

 test('eval_replay_key_has_no_route_condition',()=>{
  expect(callKey('academy_student_get',{studentName:'N',includeUnits:false,purpose:'x'})).toBe(callKey('academy_student_get',{studentName:'N'}));
  expect(callKey('academy_student_get',{studentName:'N',includeUnits:true})).not.toBe(callKey('academy_student_get',{studentName:'N'}));
  expect(callKey('academy_textbook_catalog_get',{documentKind:'all',book:'B'})).toBe(callKey('academy_textbook_catalog_get',{book:'B'}));
  expect(callKey('academy_dailyrecord_get',{studentName:'N',forWrite:false})).toBe(callKey('academy_dailyrecord_get',{studentName:'N'}));
  expect(callKey('academy_dailyrecord_get',{studentName:'N',forWrite:true})).not.toBe(callKey('academy_dailyrecord_get',{studentName:'N'}));
  expect(callKey('academy_student_get',{branchWide:false,includeReserved:false})).toBe(callKey('academy_student_get',{}));
  expect(callKey('academy_student_get',{branchWide:true})).not.toBe(callKey('academy_student_get',{}));
  expect(callKey('academy_student_get',{includeReserved:true})).not.toBe(callKey('academy_student_get',{}));
  expect(callKey('academy_assessment_results_get',{studentName:'N',includeAnswers:false})).toBe(callKey('academy_assessment_results_get',{studentName:'N'}));
  expect(callKey('academy_assessment_results_get',{studentName:'N',includeAnswers:true})).not.toBe(callKey('academy_assessment_results_get',{studentName:'N'}));
 });

 test('eval_replay_opens_no_network_connection',async()=>{
  const before={events:sizeOf(install.events),lms:sizeOf(install.lms)};
  const proc=Bun.spawn([process.execPath,'--preload',denyPreload,replayScript,'--record',recording,'--install',install.base],
   {stdin:'pipe',stdout:'pipe',stderr:'pipe',env:{PATH:'/usr/bin:/bin',HOME:S}});
  const reader=proc.stdout.getReader(),decoder=new TextDecoder();let buffer='';
  const send=(message:unknown)=>{proc.stdin.write(JSON.stringify(message)+'\n');proc.stdin.flush();};
  const response=async(id:number):Promise<any>=>{
   for(;;){
    const newline=buffer.indexOf('\n');
    if(newline>=0){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);const message=JSON.parse(line);if(message.id===id)return message;continue;}
    const {value,done}=await reader.read();if(done)throw Error('replay_closed');buffer+=decoder.decode(value);
   }
  };
  try{
   send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fictional-eval-model',version:'1'}}});
   expect((await response(1)).result).toBeDefined();
   send({jsonrpc:'2.0',method:'notifications/initialized'});
   send({jsonrpc:'2.0',id:2,method:'tools/list'});
   expect((await response(2)).result.tools.length).toBeGreaterThan(0);
   for(const [i,read] of reads.entries()){
    send({jsonrpc:'2.0',id:3+i,method:'tools/call',params:{name:read.tool,arguments:read.arguments}});
    expect((await response(3+i)).result.isError).toBeUndefined();
   }
   send({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'academy_dailyrecord_save',arguments:{}}});
   expect((await response(9)).result.isError).toBe(true);
   // No network socket: every socket the process holds is absent from its TCP and UDP tables (bun's own event-loop
   // socket pair is a unix socket).
   const inodes=readdirSync(`/proc/${proc.pid}/fd`).map(fd=>{try{return readlinkSync(`/proc/${proc.pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1];}catch{return undefined;}}).filter((i):i is string=>!!i);
   const net=['tcp','tcp6','udp','udp6'].map(t=>{try{return readFileSync(`/proc/${proc.pid}/net/${t}`,'utf8');}catch{return '';}}).join('\n');
   expect(inodes.filter(i=>new RegExp(`\\s${i}\\s`).test(net))).toEqual([]);
  }finally{proc.stdin.end();proc.kill();await proc.exited;}
  expect(await new Response(proc.stderr).text()).not.toContain('verification_outbound_network_attempt_blocked');
  // No endpoint was started: the fixture endpoints recorded no request.
  expect({events:sizeOf(install.events),lms:sizeOf(install.lms)}).toEqual(before);
  expect(readFileSync(replayScript,'utf8')).not.toMatch(/from 'node:(net|http|https|tls|dgram|child_process)'|Bun\.(spawn|connect|listen|serve)|fetch\(/);
 },60000);
});
