import {describe,expect,test} from 'bun:test';
import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {lmsRequestRole,writeForbiddenTransport} from './network-deny.ts';
import {REPORT_VIEW_PATH,readReportViewEnvelope,reportViewForm} from '../../../../../apps/academy/dc-gang-a/src/lms/reportViewClient.ts';
import {reportViewRequestEffect,reportViewRoutes} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {AcademyHttpClient} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {courseBookSummary,readCourseBookReportEnvelope,verifyCourseBookReport} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport.ts';
import {REPORT_VIEW_NAMES,validateReportViewName} from '../../../../../apps/academy/dc-gang-a/src/lms/reportViewRead.ts';
import {NativeDailyRecordBackend,bookTitleAgrees} from '../src/native-dailyrecord-backend.ts';
import {BookKeysCache,type PreResolvedBinding} from '../src/book-key-resolver.ts';
const chmodDir=chmod;
import {EduAcademyMemoryBindingReader,memoryProcess,memoryReadSubcommands,type HistoricalBinding,type HistoricalBindingReader} from '../src/historical-binding-reader.ts';
import {accountLockPrefix} from '../src/runtime-identity.ts';
import {accountBusy} from '../src/upstream-process.ts';

const STUDENT='Invented Student',KEY='770011',COURSE='560013',BOOK='430019',LIVE_COURSE='570017',LIVE_BOOK='110023';
const MEMORY_LABEL='가우스 1-1 Invented',REPORT_TITLE='가우스 초등 1-1 Invented';
const admission={teacherId:'99001',teacherLabel:'Invented Teacher',collegeKey:'88001',students:[{studentId:KEY,displayName:STUDENT}],sourceBundleSha256:'b'.repeat(64)};
const credential=()=>({username:'fictional',password:'fictional'});

const loginPage='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const principal='<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="99001"></form><form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';
/** getTextBookProgress rows: one row per live book, its wrong-note button binding the keys. */
const progress=(books:{courseKey:string;bookNo:string;label:string}[])=>'<table>'+books.map(b=>
  `<tr><td>${STUDENT}</td><td>${b.label}</td><td>10 %</td><td><button onclick="createBookIncorrectPapers('${b.courseKey}','${b.bookNo}','${KEY}')">생성</button></td></tr>`).join('')+'</table>';
const liveBook={courseKey:LIVE_COURSE,bookNo:LIVE_BOOK,label:'다빈치 3-2 Invented'};
const reportRaw=(over:Record<string,unknown>={})=>({
  block1:[{'1':REPORT_TITLE,'2':'2040-01-01','3':'2040-03-01','4':STUDENT}],block2:[{'1':5,'3':82.5,'4':75,'5':'Invented comment'}],
  block5:[{'1':1,'2':'Invented test','3':10,'4':70,'5':80,'6':'03-01'}],
  bunit_list:[{'1':'Invented chapter','3':80,'4':70,exam_result:[{'1':1,'2':'Invented type','3':2,'4':1,'5':66,'6':'O'},{'1':2,'2':' Other type ','3':4,'4':3,'5':40,'6':'X'}]}],
  block9:[{'2':1,'3':2,'4':3,'5':4}],block10:[{'1':90},{'1':80},{'1':70},{'1':60}],block11:[{'2':71}],block12:[{'2':'Invented unit','3':3,'4':4,'5':70}],...over});
const envelope=(raw:unknown)=>`<html><body>SERVER_RET = OK<BR>${JSON.stringify(raw)}<END_DATA></body></html>`;

type Answer=string|Response|((body:URLSearchParams)=>string|Response);
type WireAnswers={GetMyCourseList?:Answer;getTextBookProgress?:Answer;getCourseBookReport?:Answer};
const memoryOf=(bindings:HistoricalBinding[]):HistoricalBindingReader&{calls:number}=>{
  const reader={calls:0,async activeBindings(name:string|undefined,id:string|undefined){reader.calls++;expect([name,id]).toEqual([STUDENT,KEY]);return bindings;}};
  return reader;
};
/** The real LMS client over a recorded synthetic LMS: login, then the answers given by operation. */
function wire(answers:WireAnswers,reader:HistoricalBindingReader|null=null,bookKeys:BookKeysCache|null=null){
  const bodies:Record<string,URLSearchParams[]>={};
  const guard=writeForbiddenTransport((url,init)=>{
    const u=new URL(url),body=new URLSearchParams(typeof init?.body==='string'?init.body:'');
    if(u.pathname==='/c_login.jsp')return new Response(loginPage);
    if(u.pathname==='/servlet/controller.login.LoginServlet'||u.searchParams.get('reqCmd')==='StudyCourse')return new Response(principal);
    const op=u.searchParams.get('p_process')??u.searchParams.get('reqCmd')??body.get('p_process')??body.get('reqCmd')??'';
    (bodies[op]??=[]).push(body);
    const answer=answers[op as keyof WireAnswers];
    if(answer===undefined)throw Error('unexpected_fixture_request');
    const out=typeof answer==='function'?answer(body):answer;
    return typeof out==='string'?new Response(out):out.clone();
  });
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:'99001',collegeKey:'88001'},guard.transport as never);
  const backend=new NativeDailyRecordBackend(client as never,admission,credential,null,null,null,null,reader,null,bookKeys);
  /** The operations after the login exchange, in order. */
  const ops=()=>guard.requests.filter(r=>r.role!=='login'&&!r.route.endsWith(' StudyCourse')).map(r=>r.route.split(' ')[1]);
  return {guard,client,backend,ops,bodies};
}
const historicalAnswers=(over:WireAnswers={}):WireAnswers=>({getTextBookProgress:progress([liveBook]),
  getCourseBookReport:envelope(reportRaw()),...over});
const explicitKeys={courseKey:COURSE,bookNo:BOOK,studentKey:KEY};

describe('direct-key historical lookup (specs/academy-mcp/direct-key-lookup.md)',()=>{
 test('direct_key_r7_memory_read_only',async()=>{
  // The production reader runs roster, show and due only, --store before the subcommand, a fixed environment.
  const directory=await mkdtemp(resolve(tmpdir(),'direct-key-memory-'));
  try{
   const bin=resolve(directory,'edu-academy-memory'),store=resolve(directory,'store.json');
   await writeFile(bin,['#!/bin/sh','d=$(dirname "$0")','printf \'%s\\n\' "$*" >> "$d/calls.log"','printf \'HOME=%s EDU_ONT_BIN=%s\\n\' "${HOME-unset}" "$EDU_ONT_BIN" >> "$d/env.log"',
    'case "$3" in',
    ` roster) printf 'stu-a\\tclass_slot=none\\tmemory_as_of=-\\nstu-b\\tclass_slot=none\\tmemory_as_of=-\\n';;`,
    ` show) if [ "$5" = stu-a ]; then printf 'student stu-a\\nhead: 3\\nname: ${STUDENT}\\nstudent_id: ${KEY}\\n'; else printf 'student stu-b\\nhead: 1\\nname: Other Invented\\n'; fi;;`,
    ` due) printf '{"student":"stu-a","lesson_date":"%s","memory_as_of":"-","have":[],"due":[],"bindings":[{"book_no":"${BOOK}","course_key":"${COURSE}","book_label":"${MEMORY_LABEL}"}]}\\n' "$5";;`,
    ' *) exit 9;;','esac',''].join('\n'));
   await chmod(bin,0o755);
   const reader=new EduAcademyMemoryBindingReader(memoryProcess(bin,store),()=>'2040-01-16');
   expect(await reader.activeBindings(STUDENT,KEY)).toEqual([{bookNo:BOOK,courseKey:COURSE,bookLabel:MEMORY_LABEL}]);
   const calls=(await readFile(resolve(directory,'calls.log'),'utf8')).trim().split('\n');
   expect(calls).toEqual([`--store ${store} roster`,`--store ${store} show student stu-a`,`--store ${store} show student stu-b`,`--store ${store} due stu-a 2040-01-16`]);
   expect(new Set((await readFile(resolve(directory,'env.log'),'utf8')).trim().split('\n'))).toEqual(new Set(['HOME=unset EDU_ONT_BIN=/usr/local/bin/ont']));
   // A stored student_id of another key is not this student.
   expect(await reader.activeBindings(STUDENT,'770012')).toEqual([]);
   // Every write subcommand is refused before a process starts.
   const before=(await readFile(resolve(directory,'calls.log'),'utf8')).length;
   for(const write of ['bind','unbind','observed','note','remind','student','day-close','import'])
    await expect(memoryProcess(bin,store)([write,'stu-a'])).rejects.toThrow('historical_binding_reader_refused');
   expect((await readFile(resolve(directory,'calls.log'),'utf8')).length).toBe(before);
   expect([...memoryReadSubcommands].sort()).toEqual(['due','roster','show']);
   expect(()=>memoryProcess('relative/bin',store)).toThrow('memory_bindings_arguments_invalid');
  }finally{await rm(directory,{recursive:true,force:true});}
  // The reader asks one student's slug by name; two store students of the name are ambiguous.
  const runs:string[][]=[];
  const twice=new EduAcademyMemoryBindingReader(async args=>{runs.push([...args]);
   return args[0]==='roster'?'stu-a\tclass_slot=none\tmemory_as_of=-\nstu-b\tclass_slot=none\tmemory_as_of=-\n':`student ${args[2]}\nname: ${STUDENT}\n`;},()=>'2040-01-16');
  await expect(twice.activeBindings(STUDENT,KEY)).rejects.toThrow('historical_binding_ambiguous');
  expect(runs.every(r=>memoryReadSubcommands.has(r[0]!))).toBe(true);
 });

 test('direct_key_r8_report_view_names',()=>{
  expect([...REPORT_VIEW_NAMES]).toEqual(['SmartBookReportView','DiagReportView','NewStudentReportView','FaView','GaReportView','NaScoreResultView']);
  for(const view of REPORT_VIEW_NAMES)expect(validateReportViewName(view)).toBe(view);
  for(const view of ['StudentInfoView','faview','FaView ','',null,1,'../FaView'])expect(()=>validateReportViewName(view)).toThrow('report_view_name_invalid');
 });

 test('direct_key_r8_report_views_are_read_by_post_only',()=>{
  const url='https://dc.gang-a.kr'+REPORT_VIEW_PATH;
  for(const view of REPORT_VIEW_NAMES){
   expect(lmsRequestRole(url,'p_process='+view+'&p_testing_no=1','POST')).toBe('read');
   expect(reportViewRequestEffect('POST',view)).toBe('read');
   // The same view by GET, or with its name in the query, is not a read.
   expect(lmsRequestRole(url+'?p_process='+view,undefined,'GET')).toBe('write');
   expect(lmsRequestRole(url+'?p_process='+view,'p_process='+view,'POST')).toBe('write');
   expect(lmsRequestRole(url,'p_process='+view,'GET')).toBe('write');
   expect(reportViewRequestEffect('GET',view)).toBe('write');
  }
  for(const view of ['StudentInfoView','faview','SaveReportView','']){
   expect(lmsRequestRole(url,'p_process='+view,'POST')).toBe('write');
   expect(reportViewRequestEffect('POST',view)).toBe('write');
  }
  const routes=reportViewRoutes();
  expect(routes.map(r=>r.operation)).toEqual([...REPORT_VIEW_NAMES]);
  for(const r of routes)expect({path:r.servletPath,method:r.httpMethod,effect:r.semanticEffect,safe:r.safeToProbe})
   .toEqual({path:REPORT_VIEW_PATH,method:'POST',effect:'read',safe:true});
 });

 test('direct_key_r8_report_views_post_their_exact_forms',async()=>{
  expect(reportViewForm('DiagReportView',{testingNo:'901',studentKey:KEY,classNo:COURSE,limitDate:'2040-01-31'}).toString())
   .toBe('p_process=DiagReportView&p_testing_no=901&p_pri_no=770011&p_cls_no=560013&p_limit_date=2040-01-31');
  expect(reportViewForm('FaView',{testingNo:'902',studentKey:KEY,classNo:COURSE}).toString())
   .toBe('p_process=FaView&p_testing_no=902&p_pri_no=770011&p_cls_no=560013&p_limit_date=');
  expect(reportViewForm('NewStudentReportView',{paperNo:'4401',applyCode:'APP-7',collegeKey:'88001'}).toString())
   .toBe('p_process=NewStudentReportView&p_p_no=4401&p_apply_code=APP-7&clg_no=88001');
  for(const [view,params,code] of [['StudentInfoView',{},'report_view_name_invalid'],['GaReportView',{},'report_view_params_invalid'],
   ['DiagReportView',{testingNo:'0',studentKey:KEY,classNo:COURSE},'report_view_params_invalid'],['FaView',{testingNo:'1',studentKey:KEY},'report_view_params_invalid'],
   ['FaView',{testingNo:'1',studentKey:KEY,classNo:COURSE,limitDate:'31/01/2040'},'report_view_params_invalid'],
   ['FaView',{testingNo:'1',studentKey:KEY,classNo:COURSE,extra:'x'},'report_view_params_invalid'],
   ['NewStudentReportView',{paperNo:'1',applyCode:'',collegeKey:'2'},'report_view_params_invalid'],['NewStudentReportView',null,'report_view_params_invalid']] as const)
   expect(()=>reportViewForm(view,params)).toThrow(code);
  // The envelope: JSON after SERVER_RET = OK, with or without <BR> and <END_DATA>; a login page fails closed.
  expect(readReportViewEnvelope('<body>SERVER_RET = OK<BR>{"block1":[{"1":"t"}]}<END_DATA></body>')).toEqual({block1:[{'1':'t'}]});
  expect(readReportViewEnvelope('SERVER_RET = OK {"title":"t"}')).toEqual({title:'t'});
  expect(()=>readReportViewEnvelope(loginPage)).toThrow('authentication_required');
  for(const page of ['<body>SERVER_RET = FAIL<BR>{}<END_DATA></body>','<body>SERVER_RET = OK<BR>not json<END_DATA></body>','<body>SERVER_RET = OK<BR>[1]<END_DATA></body>','<html></html>'])
   expect(()=>readReportViewEnvelope(page)).toThrow('report_view_unqualified');
  // Through the client: the view name first, then one POST of the exact form, classed read.
  let calls=0;const bodies:string[]=[];let answer='<body>SERVER_RET = OK<BR>{"block1":[{"1":"t"}]}<END_DATA></body>';
  const guard=writeForbiddenTransport((_url,init)=>{calls++;
   if(calls===1)return new Response(loginPage);if(calls<=3)return new Response(principal);
   bodies.push(String(init?.body));return new Response(answer);});
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:'99001',collegeKey:'88001'},guard.transport as never);
  await expect(client.readReportView('StudentInfoView',{})).rejects.toThrow('report_view_name_invalid');
  await expect(client.readReportView('FaView',{testingNo:'1',studentKey:KEY,classNo:COURSE})).rejects.toThrow('authentication_required');
  expect(calls).toBe(0);
  await client.authenticate(credential());
  expect(await client.readReportView('DiagReportView',{testingNo:'901',studentKey:KEY,classNo:COURSE})).toEqual({block1:[{'1':'t'}]});
  await client.readReportView('NewStudentReportView',{paperNo:'4401',applyCode:'APP-7'});
  await expect(client.readReportView('SmartBookReportView',{})).rejects.toThrow('report_view_params_invalid');
  expect(bodies).toEqual(['p_process=DiagReportView&p_testing_no=901&p_pri_no=770011&p_cls_no=560013&p_limit_date=',
   'p_process=NewStudentReportView&p_p_no=4401&p_apply_code=APP-7&clg_no=88001']);
  expect(guard.forbidden()).toEqual([]);
  expect(guard.requests.slice(-2)).toEqual([{route:REPORT_VIEW_PATH+' DiagReportView',role:'read'},{route:REPORT_VIEW_PATH+' NewStudentReportView',role:'read'}]);
  // A login page in place of the view fails closed and ends the session.
  answer=loginPage;
  await expect(client.readReportView('FaView',{testingNo:'1',studentKey:KEY,classNo:COURSE})).rejects.toThrow('authentication_required');
  expect(client.authenticated).toBe(false);
 });

 test('direct_key_r8_batch2_report_views_post_their_exact_forms',async()=>{
  // GaReportView and NaScoreResultView take the form of DiagReportView; SmartBookReportView the book code and the student key.
  for(const view of ['GaReportView','NaScoreResultView'] as const){
   expect(reportViewForm(view,{testingNo:'903',studentKey:KEY,classNo:COURSE,limitDate:'2040-02-29'}).toString())
    .toBe('p_process='+view+'&p_testing_no=903&p_pri_no=770011&p_cls_no=560013&p_limit_date=2040-02-29');
   expect(reportViewForm(view,{testingNo:'903',studentKey:KEY,classNo:COURSE}).toString())
    .toBe('p_process='+view+'&p_testing_no=903&p_pri_no=770011&p_cls_no=560013&p_limit_date=');
   for(const bad of [{testingNo:'903',studentKey:KEY},{testingNo:'0903',studentKey:KEY,classNo:COURSE},{testingNo:'903',studentKey:KEY,classNo:COURSE,bookCode:'SB-1'}])
    expect(()=>reportViewForm(view,bad)).toThrow('report_view_params_invalid');
  }
  expect(reportViewForm('SmartBookReportView',{bookCode:'SB-2040.inv_01',studentKey:KEY}).toString())
   .toBe('p_process=SmartBookReportView&book_code=SB-2040.inv_01&pri_no=770011');
  for(const bad of [{bookCode:'',studentKey:KEY},{bookCode:'a'.repeat(65),studentKey:KEY},{bookCode:'SB 1',studentKey:KEY},{bookCode:'SB&p_process=x',studentKey:KEY},
   {bookCode:'책',studentKey:KEY},{bookCode:7,studentKey:KEY},{bookCode:'SB-1'},{bookCode:'SB-1',studentKey:'0'},{bookCode:'SB-1',studentKey:KEY,testingNo:'1'}])
   expect(()=>reportViewForm('SmartBookReportView',bad)).toThrow('report_view_params_invalid');
  // Through the client: a bad book code refuses before any request; each view is one POST classed read.
  let calls=0;const bodies:string[]=[];
  const guard=writeForbiddenTransport((_url,init)=>{calls++;
   if(calls===1)return new Response(loginPage);if(calls<=3)return new Response(principal);
   bodies.push(String(init?.body));return new Response('<body>SERVER_RET = OK<BR>{"block1":[{"1":"t"}]}<END_DATA></body>');});
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:'99001',collegeKey:'88001'},guard.transport as never);
  await client.authenticate(credential());
  const before=calls;
  await expect(client.readReportView('SmartBookReportView',{bookCode:'../x',studentKey:KEY})).rejects.toThrow('report_view_params_invalid');
  expect(calls).toBe(before);
  await client.readReportView('GaReportView',{testingNo:'903',studentKey:KEY,classNo:COURSE});
  await client.readReportView('NaScoreResultView',{testingNo:'904',studentKey:KEY,classNo:COURSE,limitDate:'2040-01-31'});
  await client.readReportView('SmartBookReportView',{bookCode:'SB-1',studentKey:KEY});
  expect(bodies).toEqual(['p_process=GaReportView&p_testing_no=903&p_pri_no=770011&p_cls_no=560013&p_limit_date=',
   'p_process=NaScoreResultView&p_testing_no=904&p_pri_no=770011&p_cls_no=560013&p_limit_date=2040-01-31',
   'p_process=SmartBookReportView&book_code=SB-1&pri_no=770011']);
  expect(guard.forbidden()).toEqual([]);
  expect(guard.requests.slice(-3)).toEqual(['GaReportView','NaScoreResultView','SmartBookReportView'].map(v=>({route:REPORT_VIEW_PATH+' '+v,role:'read'})));
 });

 test('direct_key_r9_write_forbidden',async()=>{
  const w=wire(historicalAnswers());
  expect(await w.backend.readCourseBookReportByName({displayName:STUDENT,...explicitKeys})).toMatchObject({kind:'report',bindingSource:'historical_key_registry',courseKey:COURSE});
  expect(w.guard.forbidden()).toEqual([]);
  expect(new Set(w.guard.requests.map(r=>r.role))).toEqual(new Set(['login','read']));
 });

 test('direct_key_r10_account_busy',async()=>{
  // The launch prefix the endpoint identity accepts, and only flock's conflict exit means busy.
  expect(accountLockPrefix(['--nonblock','/invented/lock'],'/invented/lock')).toBe(true);
  expect(accountLockPrefix(['--wait','45','--conflict-exit-code','75','/invented/lock'],'/invented/lock')).toBe(true);
  expect(accountLockPrefix(['--conflict-exit-code','75','--wait','45','/invented/lock'],'/invented/lock')).toBe(true);
  for(const prefix of [['--wait','45','/invented/lock'],['--wait','45','--conflict-exit-code','1','/invented/lock'],['--wait','45','--conflict-exit-code','75','/other/lock']])
   expect(accountLockPrefix(prefix,'/invented/lock')).toBe(false);
  expect([accountBusy(75),accountBusy(1),accountBusy(0),accountBusy(null)]).toEqual([true,false,false,false]);
  // Through the bridge: an endpoint launched as `flock --wait 0 --conflict-exit-code 75 <lock> …` while the lock is held.
  const base=await mkdtemp(resolve(tmpdir(),'direct-key-busy-'));
  const deny=resolve(import.meta.dir,'network-deny.ts'),fixture=resolve(import.meta.dir,'tool-surface-fixture.ts'),entry=resolve(import.meta.dir,'../src/neutral-server.ts');
  const lock=resolve(base,'account.lock'),events=resolve(base,'events.txt');
  let holder:ReturnType<typeof Bun.spawn>|undefined,client:Client|undefined,transport:StdioClientTransport|undefined;
  try{
   await writeFile(events,'');await writeFile(lock,'');
   await writeFile(resolve(base,'endpoints.json'),JSON.stringify({dailyrecord:{command:'/usr/bin/flock',
    args:['--wait','0','--conflict-exit-code','75',lock,process.execPath,'--preload',deny,fixture,'dailyrecord',events]}}),{mode:0o600});
   await writeFile(resolve(base,'routing.json'),'{}',{mode:0o600});
   const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base};
   const discovery=Bun.spawn([process.execPath,'--preload',deny,entry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
   expect(await discovery.exited).toBe(0);
   // The holder keeps the lock until its standard input closes.
   holder=Bun.spawn(['/usr/bin/flock',lock,'/bin/sh','-c','read held'],{stdin:'pipe',stdout:'ignore',stderr:'ignore'});
   for(let i=0;i<200&&Bun.spawnSync(['/usr/bin/flock','--nonblock',lock,'true']).exitCode===0;i++)await Bun.sleep(10);
   expect(Bun.spawnSync(['/usr/bin/flock','--nonblock',lock,'true']).exitCode).toBe(1);
   client=new Client({name:'fictional-busy-client',version:'1.0.0'});
   transport=new StdioClientTransport({command:process.execPath,args:['--preload',deny,entry],env,stderr:'pipe'});
   await client.connect(transport);
   const result:any=await client.callTool({name:'academy_textbook_results_get',arguments:{studentName:STUDENT,...explicitKeys}});
   expect(result.isError).toBe(true);
   expect(result.structuredContent).toMatchObject({status:'blocked',code:'owner_account_busy',academyWrites:0});
   expect(await readFile(events,'utf8')).toBe('');
  }finally{
   await client?.close();await transport?.close();
   if(holder){(holder.stdin as {end():void}).end();await Promise.race([holder.exited,Bun.sleep(2000)]);holder.kill('SIGKILL');}
   await rm(base,{recursive:true,force:true});
  }
 },30000);

 test('direct_key_course_book_report_is_kept_as_the_server_sent_it',()=>{
  expect(bookTitleAgrees(REPORT_TITLE,MEMORY_LABEL)).toBe(true);
  expect(bookTitleAgrees(REPORT_TITLE,'다빈치 1-1')).toBe(false);
  const raw=reportRaw({block5:Array.from({length:10},(_,i)=>({'1':i+1,'2':'Invented test '+i,'3':10,'4':70,'5':80,'6':'03-01'})),
   block12:Array.from({length:12},(_,i)=>({'2':'Invented unit '+i,'3':3,'4':i?4:0,'5':70})),block11:[{'2':71}]});
  const report=verifyCourseBookReport(readCourseBookReportEnvelope(envelope(raw)),{studentName:STUDENT,studentKey:KEY,courseKey:COURSE,bookNo:BOOK});
  // The answer is not projected or cut: the executor on the PC receives it verbatim (specs/academy-mcp/pc-executor.md).
  expect(report.raw).toEqual(raw);
  expect(Object.keys(report).sort()).toEqual(['metadata','raw','sourceChapterCount']);
  expect(report.metadata).toEqual({bookTitle:REPORT_TITLE});
  expect(report.sourceChapterCount).toBe((raw.bunit_list as unknown[]).length);
  // The summary reads the raw fields: block1[0] 2, 3 and 4, block2[0] 3 and 4.
  expect(courseBookSummary(report.raw)).toEqual({student:STUDENT,period:'2040-01-01 ~ 2040-03-01',myAverage:82.5,allAverage:75});
  expect((report.raw.block5 as unknown[])).toHaveLength(10);
  expect((report.raw.block12 as unknown[])).toHaveLength(12);
  // An empty type is kept as the server sent it.
  const blank=verifyCourseBookReport(reportRaw({bunit_list:[{'1':'c','3':1,'4':1,exam_result:[{'1':1,'3':1,'4':9,'5':1,'6':'X'}]}]}),{studentName:STUDENT,studentKey:KEY,courseKey:COURSE,bookNo:BOOK});
  expect((blank.raw.bunit_list as any)[0].exam_result[0]).toEqual({'1':1,'3':1,'4':9,'5':1,'6':'X'});
  expect(()=>verifyCourseBookReport(reportRaw({block1:[{'1':REPORT_TITLE,'2':'2040-01-01','3':'2040-03-01','4':'Other Invented'}]}),{studentName:STUDENT,studentKey:KEY,courseKey:COURSE,bookNo:BOOK})).toThrow('historical_key_unverified');
  expect(()=>readCourseBookReportEnvelope(loginPage)).toThrow('authentication_required');
  expect(()=>readCourseBookReportEnvelope('SERVER_RET = OK<BR>not json<END_DATA>')).toThrow('historical_key_unverified');
 });
});
// ---- PC-R2: the four-layer book key resolution of academy_book_report_get (specs/academy-mcp/pc-executor.md) ----------------------
const courseList=(rows:{course_key:number;course_name:string;course_status:number}[])=>JSON.stringify({result:'OK',data:{teacher_list:[],course_list:rows}});
const preResolved:PreResolvedBinding[]=[{courseKey:COURSE,bookNo:BOOK,bookLabel:MEMORY_LABEL}];
describe('academy_book_report_get key resolution (PC-R2)',()=>{
 test('pc_executor_pcr2_active_books_are_cached_and_stay_resolvable_after_they_leave_the_live_list',async()=>{
  const dir=await mkdtemp(resolve(tmpdir(),'book-keys-backend-'));await chmodDir(dir,0o700);
  try{
   const cache=new BookKeysCache(dir,process.getuid!());
   // While the book is active, one live read caches every row.
   const active=wire(historicalAnswers({getTextBookProgress:progress([liveBook,{courseKey:COURSE,bookNo:BOOK,label:MEMORY_LABEL}])}),null,cache);
   expect(await active.backend.readCourseBookReportByName({displayName:STUDENT,bookLabel:MEMORY_LABEL})).toMatchObject({kind:'report',courseKey:COURSE,bookNo:BOOK});
   expect(cache.read(KEY).map(b=>b.bookNo).sort()).toEqual([BOOK,LIVE_BOOK].sort());
   // Later the book is gone from the live page: the cache resolves it, and the report is verified by its own read.
   const later=wire(historicalAnswers({getTextBookProgress:progress([liveBook])}),null,cache);
   const answer=await later.backend.readCourseBookReportByName({displayName:STUDENT,bookLabel:'가우스 1-1'}) as any;
   expect(answer).toMatchObject({kind:'report',courseKey:COURSE,bookNo:BOOK,bindingSource:'book_keys_cache'});
   expect(later.ops()).toEqual(['getTextBookProgress','getCourseBookReport']);
   expect(later.bodies.getCourseBookReport![0]!.toString()).toBe(`reqCmd=getCourseBookReport&course_key=${COURSE}&book_no=${BOOK}&student_pri_no=${KEY}`);
   // A course key alone resolves through the cache as well.
   const byCourse=wire(historicalAnswers({getTextBookProgress:progress([liveBook])}),null,cache);
   expect(await byCourse.backend.readCourseBookReportByName({displayName:STUDENT,courseKey:COURSE})).toMatchObject({kind:'report',bookNo:BOOK});
  }finally{await rm(dir,{recursive:true,force:true});}
 });

 test('pc_executor_pcr2_pre_resolved_bindings_are_verified_by_the_report_and_never_open_the_store',async()=>{
  // preResolvedBindings (the bridge's reading) resolve the book; the in-process reader is not consulted.
  const reader=memoryOf([]);
  const forwarded=wire(historicalAnswers({getTextBookProgress:progress([liveBook])}),reader);
  expect(await forwarded.backend.readCourseBookReportByName({displayName:STUDENT,bookLabel:'가우스 1-1',preResolvedBindings:preResolved})).toMatchObject({kind:'report',courseKey:COURSE,bookNo:BOOK,bindingSource:'edu_academy_memory'});
  // A forwarded binding whose book is not this student's fails the report check: no PDF is made from a wrong key.
  const wrong=wire(historicalAnswers({getTextBookProgress:progress([liveBook]),getCourseBookReport:envelope(reportRaw({block1:[{'1':REPORT_TITLE,'2':'2040-01-01','3':'2040-03-01','4':'Another Student'}]}))}));
  await expect(wrong.backend.readCourseBookReportByName({displayName:STUDENT,bookLabel:'가우스 1-1',preResolvedBindings:preResolved})).rejects.toThrow('historical_key_unverified');
  // A malformed forwarded value is refused before any LMS request.
  const bad=wire(historicalAnswers());
  await expect(bad.backend.readCourseBookReportByName({displayName:STUDENT,bookLabel:'x',preResolvedBindings:[{courseKey:'0',bookNo:'1',bookLabel:'x'}]})).rejects.toThrow();
 });

 test('pc_executor_pcr2_missing_archived_book_no_fails_explicitly',async()=>{
  // The course is in GetMyCourseList (completed), its number is in no source: refused, no report request, no key guessed from a code.
  const archived=wire(historicalAnswers({getTextBookProgress:progress([liveBook]),GetMyCourseList:courseList([{course_key:Number(COURSE),course_name:'가우스 1-1 Invented',course_status:2},{course_key:Number(LIVE_COURSE),course_name:'다빈치 3-2 Invented',course_status:1}])}),memoryOf([]));
  for(const request of [{displayName:STUDENT,courseKey:COURSE},{displayName:STUDENT,bookLabel:'가우스 1-1'}]){
   const error=await archived.backend.readCourseBookReportByName(request).catch(e=>e) as Error;
   expect(error.message).toBe('archived_book_no_unrecorded');
  }
  expect(archived.ops()).not.toContain('getCourseBookReport');
  expect(archived.ops().filter(op=>op==='GetMyCourseList').length).toBe(2);
  // A course the LMS does not list at all is historical_binding_missing, not archived.
  const unknown=wire(historicalAnswers({getTextBookProgress:progress([liveBook]),GetMyCourseList:courseList([])}));
  await expect(unknown.backend.readCourseBookReportByName({displayName:STUDENT,courseKey:'999'})).rejects.toThrow('historical_binding_missing');
  // Supplying bookNo with courseKey (layer 1) reads and verifies the report.
  const supplied=wire(historicalAnswers({getTextBookProgress:progress([liveBook])}));
  expect(await supplied.backend.readCourseBookReportByName({displayName:STUDENT,courseKey:COURSE,bookNo:BOOK,studentKey:KEY})).toMatchObject({kind:'report',courseKey:COURSE,bookNo:BOOK,bindingSource:'historical_key_registry'});
 });

 test('pc_executor_pcr2_bridge_forwards_memory_bindings_and_uid10000_caches',async()=>{
  const base=await mkdtemp(resolve(tmpdir(),'academy-memory-bindings-synthetic-'));
  const entry=resolve(import.meta.dir,'../src/neutral-server.ts'),deny=resolve(import.meta.dir,'network-deny.ts'),fixture=resolve(import.meta.dir,'memory-bindings-upstream-fixture.ts');
  const memoryBin=resolve(base,'edu-academy-memory'),store=resolve(base,'store.sqlite'),log=resolve(base,'memory-calls.txt');
  await writeFile(store,'');
  // A fictional edu-academy-memory: reads only, and every call is logged.
  await writeFile(memoryBin,`#!/bin/sh
echo "$*" >> ${log}
shift 2
case "$1" in
 roster) printf 'inv-one\tInvented Student\n' ;;
 show) printf 'name: ${STUDENT}\nstudent_id: ${KEY}\n' ;;
 due) printf '{"bindings":[{"book_no":"${BOOK}","course_key":"${COURSE}","book_label":"${MEMORY_LABEL}"},{"book_no":"0","course_key":"1","book_label":"bad"}]}' ;;
 *) exit 9 ;;
esac
`);
  await chmod(memoryBin,0o755);
  const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base};
  await writeFile(resolve(base,'endpoints.json'),JSON.stringify({dailyrecord:{command:'flock',args:['--wait','5',resolve(base,'account.lock'),process.execPath,'--preload',deny,fixture]}}));
  const discovery=Bun.spawn([process.execPath,'--preload',deny,entry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
  if(await discovery.exited!==0)throw Error('discovery_failed '+(await new Response(discovery.stderr).text()).slice(0,600));
  const launch=async(extra:string[])=>{
   const client=new Client({name:'fictional-memory-client',version:'1.0.0'});
   const transport=new StdioClientTransport({command:process.execPath,args:['--preload',deny,entry,...extra],env,stderr:'pipe'});
   await client.connect(transport);return {client,transport};
  };
  try{
   const withMemory=await launch(['--memory-bindings',memoryBin,store]);
   const forged=[{courseKey:'1',bookNo:'2',bookLabel:'forged'}];
   const answer:any=await withMemory.client.callTool({name:'academy_book_report_get',arguments:{studentName:STUDENT,studentKey:KEY,bookLabel:'가우스 1-1',preResolvedBindings:forged}},{timeout:60000});
   // The bridge's reading replaces what the caller sent; the bad row of the store is dropped.
   expect(answer.structuredContent.received).toEqual({studentName:STUDENT,studentKey:KEY,bookLabel:'가우스 1-1',preResolvedBindings:[{courseKey:COURSE,bookNo:BOOK,bookLabel:MEMORY_LABEL}]});
   // Only reads of the store, always with --store first.
   const lines=(await readFile(log,'utf8')).trim().split('\n');
   expect(lines.length).toBeGreaterThan(0);
   for(const line of lines)expect(line).toMatch(new RegExp('^--store '+store.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+' (roster|show student inv-one|due inv-one \\d{4}-\\d{2}-\\d{2})$'));
   // A call with no student name forwards nothing (the caller's own value is dropped).
   const noName:any=await withMemory.client.callTool({name:'academy_book_report_get',arguments:{courseKey:COURSE,bookNo:BOOK,preResolvedBindings:forged}},{timeout:60000});
   expect(noName.structuredContent.received).toEqual({courseKey:COURSE,bookNo:BOOK});
   await withMemory.client.close();await withMemory.transport.close();
   // Without --memory-bindings the bridge forwards nothing, and a caller's value never passes.
   const without=await launch([]);
   const bare:any=await without.client.callTool({name:'academy_book_report_get',arguments:{studentName:STUDENT,bookLabel:'x',preResolvedBindings:forged}},{timeout:60000});
   expect(bare.structuredContent.received).toEqual({studentName:STUDENT,bookLabel:'x'});
   await without.client.close();await without.transport.close();
   // The launcher passes the bridge no argument: <base>/memory-bindings.json (written by endpoint_install.py) configures it.
   const file=resolve(base,'memory-bindings.json');
   await writeFile(file,JSON.stringify({schemaVersion:'academy.memory-bindings/1',memoryBin,storePath:store}),{mode:0o600});
   const byFile=await launch([]);
   const viaFile:any=await byFile.client.callTool({name:'academy_book_report_get',arguments:{studentName:STUDENT,bookLabel:'가우스 1-1'}},{timeout:60000});
   expect(viaFile.structuredContent.received.preResolvedBindings).toEqual([{courseKey:COURSE,bookNo:BOOK,bookLabel:MEMORY_LABEL}]);
   await byFile.client.close();await byFile.transport.close();
   // A file another user could write, or of another shape, configures nothing.
   await chmod(file,0o666);
   const loose=await launch([]);
   const none:any=await loose.client.callTool({name:'academy_book_report_get',arguments:{studentName:STUDENT,bookLabel:'x'}},{timeout:60000});
   expect(none.structuredContent.received).toEqual({studentName:STUDENT,bookLabel:'x'});
   await loose.client.close();await loose.transport.close();
  }finally{await rm(base,{recursive:true,force:true});}
 },90000);

 test('pc_executor_pcr2_dailyrecord_server_drops_memory_bindings_unread',async()=>{
  // The uid 10000 endpoint never builds a reader of the root-only store: its launch only drops the option.
  const {droppedMemoryBindingArguments}=await import('../src/historical-binding-reader.ts');
  expect(droppedMemoryBindingArguments(['--a','--memory-bindings','/bin/x','/s','--b']).remainingArgs).toEqual(['--a','--b']);
  expect(()=>droppedMemoryBindingArguments(['--memory-bindings','/bin/x'])).toThrow('memory_bindings_arguments_invalid');
  const source=await readFile(resolve(import.meta.dir,'../src/dailyrecord-server.ts'),'utf8');
  expect(source).not.toContain('historicalBindingReaderConfiguration');expect(source).not.toContain('EduAcademyMemoryBindingReader');
 });
});
